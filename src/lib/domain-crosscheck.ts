import { GOOD_FROM } from "@/lib/domain-compare";
import { MIN_DOMAIN_SCORE, STRONG_FIT, githubStrengthNotOnResume } from "@/lib/domain-scoring";
import { personKeys } from "@/lib/past-interviews-text";
import type { DomainCandidateOutcome } from "@/lib/types";

/**
 * Domain Shortlisting — "are we sending the best of all available applications?" (pure; tested in
 * scripts/domain-batches-selftest.ts).
 *
 *  - secondLook: candidates the run left out who deserve a human look before the list goes out —
 *    just below the cut, a high model score the evidence check lowered, a must-have the model saw but
 *    the evidence didn't name, or strong GitHub code the resume doesn't show;
 *  - crossCheck: the team's final picks (pasted phones or names) against the run's ranking — each
 *    pick's rank and concerns, and the stronger profiles that weren't picked ("consider instead").
 */

/** How close below the last shortlisted rank score still counts as "just below the cut". */
export const NEAR_CUT_POINTS = 5;
/** Compared with the pool this close under "good", or with readings this far apart: a person looks. */
export const NEAR_GOOD_POINTS = 3;
export const READINGS_APART = 15;
/** A model score at least this high that the evidence check capped is worth reading by hand. */
const CAPPED_RAW_MIN = 70;

export interface SecondLook {
  candidate: DomainCandidateOutcome;
  reason: string;
}

/** How a candidate is referred to inside reason texts: by rank, never by name or phone (CSVs can go out without names). */
const ref = (c: DomainCandidateOutcome) => (c.rank > 0 ? `rank #${c.rank}` : "a candidate the run dropped");

/** Everyone the run left out who deserves a manual look, most promising first. */
export function secondLook(candidates: DomainCandidateOutcome[]): SecondLook[] {
  const shortlisted = candidates.filter((c) => c.shortlisted);
  const cut = shortlisted.length ? Math.min(...shortlisted.map((c) => c.rankScore ?? c.domainScore)) : Infinity;
  const out: SecondLook[] = [];
  for (const c of candidates) {
    if (c.shortlisted) continue;
    const score = c.rankScore ?? c.domainScore;
    const reasons: string[] = [];
    if (c.compared) {
      if (c.compared.score < GOOD_FROM && c.compared.score >= GOOD_FROM - NEAR_GOOD_POINTS) reasons.push(`Just under the "good" line: ${Math.round(c.compared.score)}/100`);
      else if (c.compared.spread >= READINGS_APART && c.compared.score + c.compared.spread / 2 >= GOOD_FROM) reasons.push(`The readings next to the pool differ by ${Math.round(c.compared.spread)} points — read the résumé`);
    } else if (c.rank > 0 && Number.isFinite(cut) && score >= cut - NEAR_CUT_POINTS) {
      reasons.push(`Just below the cut: rank #${c.rank}, rank score ${score} vs ${cut} for the last one shortlisted`);
    }
    if (!c.compared && c.domainCapped && (c.rawDomainScore ?? 0) >= CAPPED_RAW_MIN) {
      reasons.push(`The model rated the fit ${c.rawDomainScore}, the evidence check lowered it to ${c.domainScore} (${c.domainCapped}) — read the resume`);
    }
    if (!c.compared && c.mandatoryOverruled?.length) {
      reasons.push(`The model saw every must-have, but the resume's projects / experience never name ${c.mandatoryOverruled.join(", ")} — check the wording`);
    }
    if (githubStrengthNotOnResume(c)) reasons.push(`Strong domain code on GitHub (score ${c.githubScore}) that the resume doesn't show`);
    // The KPI: no strong profile is ever left out silently. A strong fit dropped by any gate is listed here.
    if (c.rank === 0 && (c.compared ? c.compared.score >= GOOD_FROM : c.domainScore >= STRONG_FIT)) reasons.push(`Strong profile (${c.compared ? `${Math.round(c.compared.score)}/100 next to the pool` : `fit ${c.domainScore}`}) dropped only by a gate: ${c.outcomeReason} — decide by hand`);
    else if (!c.compared && c.rank === 0 && c.hasDomainExperience && c.domainScore >= MIN_DOMAIN_SCORE) {
      reasons.push(`Domain internship / job (${c.experience || "on the résumé"}) but dropped: ${c.outcomeReason}`);
    }
    if (c.injection) reasons.push("Résumé contains text aimed at AI screeners — read it yourself before deciding");
    if (!c.compared && c.recallPass && c.recallPass.second >= 0 && Math.abs(c.recallPass.second - c.recallPass.first) >= 20) {
      reasons.push(`The two readings disagree a lot (${c.recallPass.first} vs ${c.recallPass.second}) — read the résumé`);
    }
    if (reasons.length) out.push({ candidate: c, reason: reasons.join(" · ") });
  }
  return out.sort((a, b) => (b.candidate.rankScore ?? b.candidate.domainScore) - (a.candidate.rankScore ?? a.candidate.domainScore));
}

// ── Final-selection cross-check ─────────────────────────────────────────────

export interface SelectionToken {
  raw: string;
  keys: string[];
  /** Lower-case letters only, for name matching ("" when the token is a number). */
  name: string;
}

/** Pasted phones / user ids / names → tokens (one per line, comma or semicolon). */
export function parseSelection(text: string): SelectionToken[] {
  const out: SelectionToken[] = [];
  const seen = new Set<string>();
  for (const part of text.split(/[\n,;\t]+/)) {
    const raw = part.trim();
    if (!raw) continue;
    const digits = raw.replace(/\D/g, "");
    const keys = digits.length >= 10 ? personKeys(digits, "") : /^[0-9a-f-]{20,}$/i.test(raw) ? personKeys("", raw) : [];
    const nm = keys.length ? "" : raw.toLowerCase().replace(/[^a-z]+/g, " ").trim();
    const id = keys[0] ?? `n:${nm}`;
    if (!nm && !keys.length) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ raw, keys, name: nm });
  }
  return out.slice(0, 500);
}

/** The run's candidate a token names: by phone / user id, else by full name (all of the token's words). */
export function findCandidate(candidates: DomainCandidateOutcome[], t: SelectionToken): DomainCandidateOutcome | null {
  if (t.keys.length) {
    return candidates.find((c) => personKeys(c.phone, c.userId).some((k) => t.keys.includes(k))) ?? null;
  }
  const words = t.name.split(" ").filter((w) => w.length > 1);
  if (!words.length) return null;
  const hits = candidates.filter((c) => {
    const cn = ` ${c.name.toLowerCase().replace(/[^a-z]+/g, " ").trim()} `;
    return words.every((w) => cn.includes(` ${w} `));
  });
  return hits.length === 1 ? hits[0] : null;
}

export interface PickCheck {
  token: string;
  candidate: DomainCandidateOutcome | null;
  concerns: string[];
}

export interface CrossCheck {
  picks: PickCheck[];
  /** Picks that matched no screened candidate (wrong number, not in this sheet, or not scored). */
  unmatched: string[];
  /** Stronger profiles that weren't picked: shortlisted by the run, or ranked above the weakest pick. */
  considerInstead: { candidate: DomainCandidateOutcome; why: string }[];
  /** How many of the run's shortlist the team also picked. */
  overlap: number;
  shortlistSize: number;
  /**
   * Clear swaps (eval D6): a weak pick — dropped by a gate or the domain-fit bar, or fit under the bar —
   * paired with a strong candidate left out who cleared every gate with fit SWAP_STRONG_FIT+. Each
   * strong candidate is offered once, weakest pick first. A list with swaps is not "best of all".
   */
  swaps: { out: DomainCandidateOutcome; in: DomainCandidateOutcome; why: string }[];
  /** Picks ranked inside the run's top N, N = the number of matched picks (eval D4: target ≥ 70%). */
  inTopN: number;
  /** Matched picks (the denominator of inTopN). */
  matched: number;
  /** One line for the panel. */
  verdict: string;
}

/** A left-out candidate this strong (and through every gate) makes a weak pick a clear swap. */
export const SWAP_STRONG_FIT = 80;

/** A pick a gate or the bar dropped, or whose fit is under the bar: it shouldn't go out over a strong one. */
const weakPick = (c: DomainCandidateOutcome) => c.rank === 0 || c.domainScore < MIN_DOMAIN_SCORE;

function concernsOf(c: DomainCandidateOutcome): string[] {
  const out: string[] = [];
  if (!c.shortlisted) out.push(c.outcomeReason ? `Not in the run's shortlist: ${c.outcomeReason}` : "Not in the run's shortlist");
  if (!c.meetsMandatory) out.push("A mandatory skill isn't evidenced on the resume");
  if (c.githubIdentity === "mismatch") out.push(`The GitHub account looks like someone else's (${c.githubAccountName})`);
  if (c.domainCapped) out.push(`Fit lowered by the evidence check: ${c.domainCapped}`);
  if (c.presentationScore && c.presentationScore < 50) out.push(`Messy resume (presentation ${c.presentationScore})`);
  return out;
}

export function crossCheck(candidates: DomainCandidateOutcome[], tokens: SelectionToken[]): CrossCheck {
  const picks: PickCheck[] = tokens.map((t) => {
    const c = findCandidate(candidates, t);
    return { token: t.raw, candidate: c, concerns: c ? concernsOf(c) : [] };
  });
  const picked = new Set(picks.map((p) => p.candidate).filter((c): c is DomainCandidateOutcome => Boolean(c)));
  const scoreOf = (c: DomainCandidateOutcome) => (c.rank > 0 ? (c.rankScore ?? c.domainScore) : -1);
  const pickedScores = [...picked].map(scoreOf);
  const weakest = pickedScores.length ? Math.min(...pickedScores) : -1;
  const weakestPick = [...picked].find((c) => scoreOf(c) === weakest);
  const shortlist = candidates.filter((c) => c.shortlisted);
  const considerInstead = candidates
    .filter((c) => !picked.has(c) && c.rank > 0 && (c.shortlisted || scoreOf(c) > weakest))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 15)
    .map((c) => ({
      candidate: c,
      why: [
        `Rank #${c.rank}${c.shortlisted ? " (in the run's shortlist)" : ""}, fit ${c.domainScore}${typeof c.rankScore === "number" ? `, rank score ${c.rankScore}` : ""}`,
        weakestPick && scoreOf(c) > weakest ? `stronger than the weakest pick (${ref(weakestPick)}${weakest < 0 ? "" : `, rank score ${weakest}`})` : "",
        c.signals?.[0] ?? "",
      ]
        .filter(Boolean)
        .join(" · "),
    }));
  const overlap = shortlist.filter((c) => picked.has(c)).length;
  const unmatched = picks.filter((p) => !p.candidate).map((p) => p.token);
  const weakPicks = picks.filter((p) => p.candidate && !p.candidate.shortlisted).length;

  // Clear swaps: weakest pick first against the strongest left-out candidate first (both lists are
  // sorted once; pairing is a linear zip — O(n log n) overall).
  const weak = [...picked].filter(weakPick).sort((a, b) => a.domainScore - b.domainScore || (a.rankScore ?? 0) - (b.rankScore ?? 0));
  const strong = candidates.filter((c) => !picked.has(c) && c.rank > 0 && c.domainScore >= SWAP_STRONG_FIT).sort((a, b) => a.rank - b.rank);
  const swaps = weak.slice(0, strong.length).map((out, i) => {
    const inn = strong[i];
    return {
      out,
      in: inn,
      why: `Pick ${ref(out)} (${out.rank === 0 ? out.outcomeReason || "dropped by the run" : `fit ${out.domainScore}, under the ${MIN_DOMAIN_SCORE} bar`}) → rank #${inn.rank} (fit ${inn.domainScore}, every gate cleared)`,
    };
  });
  const matchedPicks = [...picked];
  const inTopN = matchedPicks.filter((c) => c.rank > 0 && c.rank <= matchedPicks.length).length;

  const verdict = !picks.length
    ? ""
    : `${overlap} of the ${picks.length} picks are in the run's shortlist of ${shortlist.length}` +
      `${weakPicks ? `; ${weakPicks} pick${weakPicks === 1 ? " isn't" : "s aren't"}` : ""}` +
      `${swaps.length ? `; ${swaps.length} clear swap${swaps.length === 1 ? "" : "s"} (a weak pick while a strong profile is left out)` : ""}` +
      `${considerInstead.length ? `; ${considerInstead.length} stronger profile${considerInstead.length === 1 ? " wasn't" : "s weren't"} picked` : "; no stronger profile was left out"}` +
      `${unmatched.length ? `; ${unmatched.length} not found in this run` : ""}.`;
  return { picks, unmatched, considerInstead, overlap, shortlistSize: shortlist.length, swaps, inTopN, matched: matchedPicks.length, verdict };
}
