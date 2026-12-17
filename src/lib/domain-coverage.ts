import { STRONG_FROM, isContender } from "@/lib/domain-compare";
import { STRONG_FIT } from "@/lib/domain-scoring";
import type { DomainCandidateOutcome } from "@/lib/types";

/**
 * The tool's first KPI: no strong profile is left out. A run can't know whom it misjudged, but it can say whether
 * anything happened that makes a miss possible — and name the people to look at. Pure; shown after every web run and
 * written into the automation's log.
 */
export interface CoverageCheck {
  ok: boolean;
  text: string;
}

export interface Coverage {
  /** Nothing in this run makes a missed strong profile likely. */
  complete: boolean;
  checks: CoverageCheck[];
  /** Strong people who are NOT shortlisted (a strict gate or text aimed at AI): a person decides. */
  heldBack: { id: string; reason: string }[];
}

/** The share of people the run's most used model should have judged. */
export const MAIN_MODEL_SHARE = 0.8;

const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export function coverageOf(outcomes: readonly DomainCandidateOutcome[], o: { unscored: number; notResumes?: number; useGithub: boolean }): Coverage {
  const checks: CoverageCheck[] = [];
  const total = outcomes.length + o.unscored;
  checks.push(
    o.unscored
      ? { ok: false, text: `${n(o.unscored, "résumé")} of ${total} could not be read (no link, a file that isn't shared, or a busy AI model). The complete list says which: screen them again or open them by hand.` }
      : { ok: true, text: `All ${n(total, "résumé")} were read.` },
  );

  if (o.notResumes) checks.push({ ok: false, text: `${n(o.notResumes, "link opens", "links open")} a photo, a certificate or a blank file instead of a résumé. Ask these people for the right file.` });

  const contenders = outcomes.filter(isContender);
  const compared = contenders.filter((c) => c.compared);
  if (contenders.length) {
    checks.push(
      compared.length === contenders.length
        ? { ok: true, text: `${n(contenders.length, "person", "people")} were compared side by side.` }
        : { ok: false, text: `${contenders.length - compared.length} of ${n(contenders.length, "person", "people")} were not compared side by side (the AI models were busy). Run the comparison again.` },
    );
  }

  const models = new Map<string, number>();
  for (const c of compared.length ? compared : outcomes) {
    const m = (c.compared?.scoredBy ?? c.scoredBy ?? "").split(",")[0].trim();
    if (m) models.set(m, (models.get(m) ?? 0) + 1);
  }
  const judged = [...models.values()].reduce((a, b) => a + b, 0);
  const main = [...models.entries()].sort((a, b) => b[1] - a[1])[0];
  if (main) {
    const share = main[1] / judged;
    checks.push(
      share >= MAIN_MODEL_SHARE
        ? { ok: true, text: `One AI model (${main[0]}) decided the order for ${Math.round(share * 100)}% of them.` }
        : { ok: false, text: `${models.size} AI models shared the final order (${main[0]} did ${Math.round(share * 100)}%). Their scales were lined up, but check the people near the "Good" line.` },
    );
  }

  if (judged && main && !main[0].startsWith("gemini/")) {
    checks.push({ ok: false, text: "Google's free limit ran out, so a backup AI model decided most of the order. Its stricter scale was corrected, but look at the first few people under the \"Good\" line too." });
  }

  if (o.useGithub) {
    const unread = outcomes.filter((c) => c.shortlisted && c.githubStatus === "failed").length;
    const waiting = outcomes.filter((c) => c.shortlisted && c.githubStatus === "not-inspected").length;
    checks.push(
      unread + waiting
        ? { ok: false, text: `GitHub could not be read for ${n(unread + waiting, "shortlisted person", "shortlisted people")}. They got the middle GitHub points, not zero.` }
        : { ok: true, text: "Every shortlisted person's GitHub link was opened." },
    );
  }

  const heldBack = outcomes
    .filter((c) => !c.shortlisted && (c.injection ? c.domainScore >= STRONG_FIT : c.compared ? c.compared.score >= STRONG_FROM : c.domainScore >= STRONG_FIT && c.rank === 0))
    .map((c) => ({ id: c.id, reason: c.outcomeReason }));
  checks.push(
    heldBack.length
      ? { ok: false, text: `${n(heldBack.length, "strong person is", "strong people are")} not shortlisted because of a rule you set or a warning in the résumé. Decide on them by hand.` }
      : { ok: true, text: "No strong person was dropped by a rule." },
  );
  return { complete: checks.every((c) => c.ok), checks, heldBack };
}
