/**
 * Self-test for 1.14.0 prep documents: never naming the sources, and the personal copy built from
 * the candidate's resume (pure parts; no model, no network). Made-up people only.
 *   npx tsx scripts/prep-personal-selftest.ts
 */
import "./server-only-shim";
import assert from "node:assert/strict";
import { type PrepDoc, scrubSources, scrubSourceText, SOURCE_LINE } from "@/lib/prepdocs/model";
import { candidateKeyOf, expectationsOf, firstNameOf, inResume, personalSection, RESUME_SECTION_TITLE, shiftSectionNumbers, withPersonalSection } from "@/lib/prepdocs/personal";
import { renderText } from "@/lib/prepdocs/render";
import { assertPublicUrl, isPrivateAddress } from "@/lib/safe-fetch";

let passed = 0;
const tests: [string, () => void][] = [];
const test = (name: string, fn: () => void) => tests.push([name, fn]);

const doc = (): PrepDoc => ({
  title: "ACME",
  subtitle: "SDE Intern · TR1 · Preparation Guide",
  sourceLine: "Built from a previously appeared candidate's round, interviewer feedback and company research",
  overview: [{ label: "What this round is", value: "A 45-minute technical round, per the drill-down." }],
  startHere: [
    "This guide is built from two drill-downs and an interview transcript (source: our team's notes).",
    "There are no public interview reports for Acme yet. So this guide is built from the RSA documents instead. Practise out loud.",
  ],
  aboutCompany: ["Acme builds payroll software (source: Glassdoor)."],
  sections: [
    {
      title: "DSA",
      tag: "HIGHEST PRIORITY",
      intro: "The transcripts show arrays and hashing every time.",
      topics: [{ name: "Hashing", revise: "Revise RSA encryption basics only if asked; the drill-down says hashing matters." }],
      asked: ["Find the first non-repeating character."],
      practise: ["Practise the Blind 75 list.", "Research the company's products before the round."],
      grid: null,
      box: { label: "WHAT TO KEEP IN MIND", body: ["Interviewer feedback says candidates who explained trade-offs did well."] },
    },
    { title: "SQL", tag: "MOST IMPORTANT", intro: "Joins come up.", topics: [{ name: "Joins", revise: "Inner vs left join" }], asked: [], practise: ["Write a left join."], grid: null, box: null },
    { title: "Projects", tag: "ASKED IN DEPTH", intro: "Your projects matter.", topics: [{ name: "Architecture", revise: "Explain the design" }], asked: [], practise: [], grid: null, box: null },
  ],
  checklist: { beforeHeading: "Before the interview", before: ["Re-read the Glassdoor reviews."], duringHeading: "In the interview", during: ["Think aloud."] },
  inShort: "According to Reddit and our call recordings, clarity decides the round.",
  sources: [{ title: "Company website", url: "https://acme.example.com" }],
  changes: [],
  unverified: [],
  noInterviewReports: true,
});

test("no source is named: the fixed line, every field scrubbed, no 'no public reports' sentence", () => {
  const d = scrubSources(doc());
  const all = renderText(d);
  assert.equal(d.sourceLine, SOURCE_LINE);
  assert.equal(d.noInterviewReports, false);
  for (const bad of [/drill[- ]?down/i, /transcript/i, /glassdoor/i, /reddit/i, /\bRSA documents?\b/i, /source:/i, /public interview reports/i, /recordings/i, /interviewer feedback/i, /Sources:/]) {
    assert.ok(!bad.test(all), `${bad} still in: ${all}`);
  }
  assert.ok(all.includes("past interview experiences"), all);
  // Words that only look like sources are left alone.
  assert.ok(all.includes("RSA encryption"), "RSA encryption is a topic, not a source");
  assert.ok(all.includes("Blind 75"), "Blind 75 is a list, not a source");
  assert.ok(all.includes("Research the company's products"), "an action stays");
  assert.equal(d.aboutCompany[0], "Acme builds payroll software.");
  assert.equal(d.startHere.length, 2);
  assert.ok(!/no public/i.test(d.startHere[1]) && d.startHere[1].includes("Practise out loud"), d.startHere[1]);
  assert.equal(d.sources.length, 1, "kept for the team (database), never rendered");
});

test("scrubbing reads naturally: no 'the past …', no doubles, sentence case", () => {
  assert.equal(scrubSourceText("The drill-down and the transcript show hashing."), "Past interview experiences show hashing.");
  assert.equal(scrubSourceText("Asked in 3 transcripts, so prepare it."), "Asked in 3 past interview experiences, so prepare it.");
  assert.equal(scrubSourceText("From company research, the round is 45 minutes."), "From past interview experiences, the round is 45 minutes.");
  assert.equal(scrubSourceText("Plain text stays."), "Plain text stays.");
});

const RESUME = [
  "Asha Rao",
  "PROJECTS",
  "Expense Tracker — React, Node.js and MongoDB app; 200 users; JWT auth and REST APIs.",
  "Chat Assistant — a RAG chatbot in Python with LangChain and FAISS.",
  "EXPERIENCE",
  "Web Developer Intern, Example Labs (May–Jul 2026): built dashboards in React.",
  "SKILLS",
  "Java, Python, SQL, React, Node.js, Docker",
].join("\n");

test("the personal section: only what the resume shows, gaps only from what the company expects", () => {
  const exp = expectationsOf(doc(), { techStack: "Java, Spring Boot, SQL", jd: "Build REST APIs with Spring Boot and SQL databases." });
  const raw = {
    leadWith: [
      { item: "Expense Tracker", why: "It has REST APIs, which this round tests.", pitch: "I built an expense tracker in React and Node.js with JWT auth; 200 people use it." },
      { item: "Payments Gateway", why: "Made up.", pitch: "Not in the resume." },
    ],
    questions: [
      { question: "How did you secure the APIs in your Expense Tracker", about: "JWT auth" },
      { question: "Why FAISS for the chatbot's search?", about: "FAISS" },
      { question: "Explain your Kubernetes setup.", about: "Kubernetes" },
      { question: "What did you build at Example Labs?", about: "Example Labs" },
    ],
    gaps: [
      { expectation: "Spring Boot", advice: "Build one small REST API in Spring Boot before the round; say honestly you learned it recently." },
      { expectation: "Machine learning research", advice: "Not asked by this company." },
    ],
    defend: ["Docker", "Kubernetes", "SQL"],
  };
  const { section, dropped } = personalSection(raw, RESUME, exp);
  assert.ok(section);
  assert.equal(section!.title, RESUME_SECTION_TITLE);
  assert.equal(section!.tag, "RESUME-SPECIFIC");
  assert.deepEqual(section!.topics.map((t) => t.name), ["Expense Tracker"]);
  assert.deepEqual(section!.practise, ["How did you secure the APIs in your Expense Tracker?", "Why FAISS for the chatbot's search?", "What did you build at Example Labs?"]);
  assert.deepEqual(section!.grid?.rows.map((r) => r[0]), ["Spring Boot"]);
  assert.ok(section!.box!.body[0].includes("Docker, SQL") && !section!.box!.body[0].includes("Kubernetes"));
  assert.equal(section!.asked.length, 0, "never presented as asked");
  assert.equal(dropped.length, 3, dropped.join(" | "));
  // Too little survives: no section.
  assert.equal(personalSection({ leadWith: [], questions: [{ question: "Explain Kubernetes.", about: "Kubernetes" }], gaps: [], defend: [] }, RESUME, exp).section, null);
});

test("the personal section goes first, tags stay at most 3, START HERE points to it", () => {
  const base = scrubSources(doc());
  const { section } = personalSection(
    { leadWith: [{ item: "Chat Assistant", why: "It uses Python.", pitch: "A RAG chatbot." }], questions: [], gaps: [], defend: [] },
    RESUME,
    expectationsOf(base, {}),
  );
  const d = withPersonalSection(base, section!, "Asha");
  assert.equal(d.sections[0].title, RESUME_SECTION_TITLE);
  assert.equal(d.sections.filter((s) => s.tag).length, 3);
  assert.ok(d.startHere.at(-1)!.startsWith("Section 1 is built from your own resume, Asha"));
  // Applying it twice doesn't duplicate.
  const again = withPersonalSection(d, section!, "Asha");
  assert.equal(again.sections.filter((s) => s.title === RESUME_SECTION_TITLE).length, 1);
  assert.equal(again.startHere.filter((p) => p.startsWith("Section 1 is built")).length, 1);
});

test("section numbers move up by one when the personal section becomes section 1", () => {
  assert.equal(shiftSectionNumbers("If short on time, start with Section 1 and Sections 2 and 3."), "If short on time, start with Section 2 and Sections 3 and 4.");
  assert.equal(shiftSectionNumbers("See sections 4, 5 & 6."), "See sections 5, 6 & 7.");
  assert.equal(shiftSectionNumbers("No numbers here."), "No numbers here.");
  const base = scrubSources(doc());
  base.startHere = ["Prioritise Section 1 (DSA)."];
  const { section } = personalSection({ leadWith: [{ item: "Chat Assistant", why: "Python.", pitch: "A RAG chatbot." }], questions: [], gaps: [], defend: [] }, RESUME, expectationsOf(base, {}));
  const once = withPersonalSection(base, section!, "Asha");
  assert.equal(once.startHere[0], "Prioritise Section 2 (DSA).");
  assert.equal(withPersonalSection(once, section!, "Asha").startHere[0], "Prioritise Section 2 (DSA).", "not shifted twice");
});

test("keys and names", () => {
  assert.equal(candidateKeyOf({ phone: "+91 90000 00001", candidate: "Asha Rao" }), "9000000001");
  assert.equal(candidateKeyOf({ phone: "", candidate: "  Asha   Rao " }), "name:asha rao");
  assert.equal(candidateKeyOf({ phone: "", candidate: "" }), "");
  assert.equal(firstNameOf("ASHA rao"), "Asha");
  assert.equal(inResume("Node.js", RESUME), true);
  assert.equal(inResume("react, node.js and mongodb app", RESUME), true);
  assert.equal(inResume("Kubernetes", RESUME), false);
});

test("pasted links: public web addresses only", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.9", "169.254.169.254", "0.0.0.0", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "142.250.183.14", "2607:f8b0:4004:c07::64"]) assert.equal(isPrivateAddress(ip), false, ip);
});

const asyncTests: [string, () => Promise<void>][] = [
  [
    "pasted links: blocked before any request",
    async () => {
      for (const u of ["http://169.254.169.254/latest/meta-data", "http://localhost:3000/api", "http://[::1]/", "ftp://example.com/x", "https://user:pw@example.com/a.pdf", "http://metadata.google.internal/"]) {
        await assert.rejects(assertPublicUrl(u), /public address|only http|user name|not a link/, u);
      }
      await assert.doesNotReject(assertPublicUrl("https://8.8.8.8/resume.pdf"));
    },
  ],
];

for (const [name, fn] of tests) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`✗ ${name}\n  ${(e as Error).stack ?? (e as Error).message}`);
    process.exitCode = 1;
  }
}
void (async () => {
  for (const [name, fn] of asyncTests) {
    try {
      await fn();
      passed++;
    } catch (e) {
      console.error(`✗ ${name}
  ${(e as Error).stack ?? (e as Error).message}`);
      process.exitCode = 1;
    }
  }
  console.log(`${passed} of ${tests.length + asyncTests.length} personal prep document tests passed`);
})();
