/**
 * Nobody in the sheet disappears without a word: links in every usual shape are found, people without one are kept and
 * reported, and a person in two rows keeps the better résumé. Run: npx tsx scripts/no-silent-loss-selftest.ts
 */
import assert from "node:assert/strict";
import { hiddenLink, isPersonRow, linkInCell } from "@/lib/resume-link";
import { foldSamePerson } from "@/lib/automation/same-person";
import { coverageOf } from "@/lib/domain-coverage";
import type { CandidateCheckpoint } from "@/lib/automation/store";

let n = 0;
const test = (name: string, fn: () => void) => {
  fn();
  n++;
  console.log(`✓ ${name}`);
};

test("link: plain, with words around it, two in one cell", () => {
  assert.equal(linkInCell(" https://drive.google.com/file/d/abc/view "), "https://drive.google.com/file/d/abc/view");
  assert.equal(linkInCell("Resume: https://example.com/a.pdf (new)"), "https://example.com/a.pdf");
  assert.equal(linkInCell("https://example.com/a\nhttps://example.com/b"), "https://example.com/a");
  assert.equal(linkInCell("https://example.com/a, https://example.com/b"), "https://example.com/a");
});
test("link: a file name with spaces stays whole, a signed link keeps its query", () => {
  assert.equal(linkInCell("https://files.example.com/x/My Resume Final.pdf"), "https://files.example.com/x/My Resume Final.pdf");
  assert.equal(linkInCell("https://files.example.com/x/cv.pdf?sig=a.b&e=1"), "https://files.example.com/x/cv.pdf?sig=a.b&e=1");
  assert.equal(linkInCell("https://example.com/open?id=abc see my other.pdf"), "https://example.com/open?id=abc");
});
test("link: typed without https", () => {
  assert.equal(linkInCell("drive.google.com/file/d/abc/view"), "https://drive.google.com/file/d/abc/view");
  assert.equal(linkInCell("www.example.com/cv"), "https://www.example.com/cv");
});
test("link: none", () => {
  for (const s of ["", "Resume", "N/A", "12/05/2026", "asha@example.com", "Not shared yet"]) assert.equal(linkInCell(s), "", s);
});
test("hidden link: hyperlink, linked text, file chip, none", () => {
  const uri = "https://drive.google.com/file/d/abc";
  assert.equal(hiddenLink({ hyperlink: uri }), uri);
  assert.equal(hiddenLink({ textFormatRuns: [{}, { format: { link: { uri } } }] }), uri);
  assert.equal(hiddenLink({ chipRuns: [{}, { chip: { richLinkProperties: { uri } } }] }), uri);
  assert.equal(hiddenLink({ hyperlink: "mailto:asha@example.com" }), "");
  assert.equal(hiddenLink(undefined), "");
});
test("a person is kept without a link; an empty row is not a person", () => {
  assert.ok(isPersonRow({ name: "Asha Test" }) && isPersonRow({ phone: "9000000001" }));
  assert.ok(!isPersonRow({ name: " ", phone: "" }));
});

const row = (key: string, ord: number, state: CandidateCheckpoint["state"], domainScore = 0, compared = 0) =>
  ({ key, ord, state, candidate: state === "screened" ? { domainScore, ...(compared ? { compared: { score: compared } } : {}) } : null, who: "a" }) as unknown as CandidateCheckpoint & { who: string };
test("same person twice: the readable and better résumé stays", () => {
  const who = (c: { who: string }) => c.who;
  const keep = (...rows: (CandidateCheckpoint & { who: string })[]) => foldSamePerson(rows, who).map((f) => `${f.drop.key}→${f.keep.key}`);
  assert.deepEqual(keep(row("1", 0, "error"), row("2", 1, "screened", 10)), ["1→2"]);
  assert.deepEqual(keep(row("1", 0, "screened", 95, 50), row("2", 1, "screened", 70, 80)), ["1→2"], "the comparison decides");
  assert.deepEqual(keep(row("1", 0, "screened", 80), row("2", 1, "screened", 80)), ["2→1"], "equal: the first row");
  assert.deepEqual(keep(row("1", 0, "duplicate"), row("2", 1, "screened", 80)), [], "folding again changes nothing");
  assert.deepEqual(foldSamePerson([row("1", 0, "screened"), { ...row("2", 1, "screened"), who: "b" }], who), []);
});
test("coverage names wrong files and unread people", () => {
  const c = coverageOf([], { unscored: 2, notResumes: 1, useGithub: false });
  assert.ok(!c.complete && c.checks.some((x) => /instead of a résumé/.test(x.text)) && c.checks.some((x) => /no link/.test(x.text)));
});
console.log(`\n${n} passed`);
