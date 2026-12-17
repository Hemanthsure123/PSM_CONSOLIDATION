import { INSPECT_FROM, gateFailure, priorityGroup } from "@/lib/domain-scoring";
import type { DsaGates } from "@/lib/dsa-scoring";
import { isAssessed } from "@/lib/pool/match";
import type { InternalStanding } from "@/lib/pool/types";
import type { DomainCandidate } from "@/lib/types";

/**
 * Who can be shortlisted, and in which order résumés are read (tested in scripts/automation-selftest.ts).
 *
 * Until 17 Dec 2026 this file also worked out who could still reach the "top N", so that GitHub was read for those
 * alone and the shortlist went out before everyone was screened. There is no top N any more: everyone strong or good
 * is shortlisted, so everyone who could be is checked, and the list goes out once the whole pool has been compared.
 */

export interface GateConfig {
  mandatoryActive: boolean;
  dsaGates: DsaGates;
}

type Cand = DomainCandidate & { internal?: InternalStanding | null };

/** Can this candidate be shortlisted at all (domain-fit bar and every strict gate)? */
export function clearsGates(c: Cand, cfg: GateConfig): boolean {
  if (priorityGroup(c) === null) return false;
  // Compared with the pool: only people GitHub could still lift into the shortlist are worth inspecting.
  if (c.compared && c.compared.score < INSPECT_FROM) return false;
  return !gateFailure(c, {
    mandatoryActive: cfg.mandatoryActive,
    requireExperience: false,
    minLeetcode: 0,
    dsaGates: cfg.dsaGates,
    minCommits: 0,
    checkPresentation: false,
    minPresentation: 0,
  });
}

/** Screening waves, best stage first: TR-2, TR-1, assessment, then everyone else. */
export const waveOf = (internal: InternalStanding | null | undefined): number => (isAssessed(internal) ? internal.tier - 1 : 3);
