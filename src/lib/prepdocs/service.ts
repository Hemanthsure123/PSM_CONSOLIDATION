import "server-only";
import { query } from "@/lib/db/client";
import { UserError } from "@/lib/mobile/http";
import { docMetaFor, driveFileId } from "@/lib/mobile/preps/links";
import { normRound, type PrepRow } from "@/lib/mobile/preps/parse";
import { type DocLinkDto, linksFor } from "@/lib/mobile/preps/service";
import { readPrepSnapshot, writePrepCells } from "@/lib/mobile/preps/sheet";
import { pushToUser } from "@/lib/mobile/push";
import type { RosterUser } from "@/lib/mobile/roster";
import { generatePrepDoc, research, researchPlan } from "@/lib/prepdocs/generate";
import { type PrepDoc, scrubSources, SECTION_IDS, SECTION_LABEL, type SectionId, selectSections } from "@/lib/prepdocs/model";
import { candidateKeyOf, firstNameOf, withPersonalSection } from "@/lib/prepdocs/personal";
import { type AppliedResume, buildPersonalSection, findAppliedResume } from "@/lib/prepdocs/resume";
import { renderDocx, renderNotionBlocks } from "@/lib/prepdocs/render";
import { readSources } from "@/lib/prepdocs/sources";
import { docTabs } from "@/lib/prepdocs/tabs";
import { roundIn, rsaDocsForRound } from "@/lib/rsa/list";
import { rsaEntries, sameDoc } from "@/lib/rsa/sheet";
import { createGoogleDocFromDocx, findPrepDoc, readGoogleDocText, replaceGoogleDocFromDocx, shareViewOnly } from "@/lib/team/drive";
import { teamStatus } from "@/lib/team/google";
import { createNotionPage, notionConfigured, readNotionText, replaceNotionPage } from "@/lib/team/notion";

/**
 * Prep documents per job (or company when a row has no job id) and round: create or update, the
 * sources they were built from, whether newer interview intelligence exists, and the background
 * runs that write them (a document takes about a minute: reading sources, research, writing).
 *
 * 1.14.0: a personal copy for one candidate ("Use <candidate>'s resume"): the same guide plus a
 * section built from the resume they applied with (personal.ts, resume.ts), as its own Google Doc so
 * the shared guide never carries anyone's resume. No document names where its content came from.
 */

export type DocKind = "gdoc" | "notion";

export interface DocSource {
  url: string;
  kind: "drilldown" | "transcript" | "rsa" | "website";
  title: string;
  modifiedAt: string | null;
}

export interface PrepDocumentDto {
  id: string;
  kind: DocKind;
  url: string;
  title: string;
  version: number;
  round: string;
  updatedAt: string;
  updatedBy: string;
  sections: string[];
  /** 1.14.0: a personal copy built with this candidate's resume (false: the job + round's shared guide). */
  personal: boolean;
  /** The candidate's first name on a personal copy. */
  candidate: string | null;
  status: "up_to_date" | "update_available";
  /** Why an update is available: "Stan TR1 drill-down changed on 8 Nov", "New transcript". */
  reasons: string[];
  lastChanges: string[];
  unverified: string[];
}

interface DocRow {
  id: string;
  job_key: string;
  company: string;
  round: string;
  round_key: string;
  kind: DocKind;
  external_id: string;
  url: string;
  title: string;
  version: number;
  sources: DocSource[];
  sections: string[];
  inputs: { website?: string | null; linkedin?: string | null };
  last_changes: string[];
  unverified: string[];
  content: PrepDoc | null;
  updated_by: string;
  updated_at: Date;
  /** '' = the shared guide; else the candidate's key (1.14.0, migration 024). */
  candidate_key: string;
  candidate: string;
  resume_url: string | null;
}

// ── Personal copies (migration 024) ─────────────────────────────────────────

const gp = globalThis as unknown as { __personalPrep?: { at: number; ready: boolean } };

/** Migration 024 is applied (checked every 30 s, so a migration takes effect without a restart). */
export async function personalReady(): Promise<boolean> {
  const hit = gp.__personalPrep;
  if (hit && Date.now() - hit.at < 30_000) return hit.ready;
  const rows = await query<{ n: number }>(
    "select count(*)::int as n from information_schema.columns where table_schema = 'app' and table_name = 'prep_documents' and column_name = 'candidate_key'",
  ).catch(() => [{ n: 0 }]);
  const ready = (rows[0]?.n ?? 0) > 0;
  gp.__personalPrep = { at: Date.now(), ready };
  return ready;
}

export const jobKeyOf = (p: Pick<PrepRow, "jobId" | "company">) => p.jobId || `company:${p.company.toLowerCase().replace(/\s+/g, " ").trim()}`;
export const roundKeyOf = (round: string) => normRound(round).toLowerCase().replace(/\s+/g, "");

async function loadPrep(key: string) {
  const snap = await readPrepSnapshot();
  const p = snap.byKey.get(key);
  if (!p) throw new UserError(404, "This prep is no longer in the drill-down sheet.", "not_found");
  const sameJob = p.jobId ? snap.preps.filter((r) => r.jobId === p.jobId) : snap.preps.filter((r) => r.company === p.company);
  return { p, sameJob };
}

const companyKey = (s: string) => s.split(/\s+-\s+|\s*\|\s*/)[0].toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * RSA documents for this company AND round (hiring intelligence from earlier candidates' calls):
 * the app's own, and the RSA sheet's rows for the company whose document names the same round.
 * Strictly company- and round-specific; their names are only used to remove them from the text.
 */
async function rsaSourcesFor(p: PrepRow): Promise<{ links: DocLinkDto[]; names: string[] }> {
  const round = normRound(p.round);
  const [mine, entries] = await Promise.all([
    rsaDocsForRound(jobKeyOf(p), roundKeyOf(p.round)),
    rsaEntries().catch((err) => {
      console.warn("[prep-docs] RSA sheet not read:", err instanceof Error ? err.message.slice(0, 160) : err);
      return [];
    }),
  ]);
  const links: DocLinkDto[] = [];
  const names = new Set<string>();
  const add = (url: string, candidate: string, updatedAt: string | null) => {
    if (links.some((l) => sameDoc(l.url, url))) return;
    links.push({ url, kind: "rsa", title: "", updatedAt, own: false, seenOn: [] });
    if (candidate) names.add(candidate);
  };
  for (const m of mine) add(m.url, m.candidate, m.updatedAt);
  const key = companyKey(p.company);
  const sameCompany = entries.filter((e) => key && companyKey(e.company) === key && !links.some((l) => sameDoc(l.url, e.url))).slice(-30);
  if (sameCompany.length) {
    // The names decide which RSA documents are for this round: wait for them (not the 3 s display budget).
    const meta = await docMetaFor(sameCompany.map((e) => e.url), 8_000);
    for (const e of sameCompany) {
      const name = meta.get(driveFileId(e.url) ?? "")?.name ?? "";
      if (round && roundIn(name).toLowerCase() === round.toLowerCase()) add(e.url, e.candidate, null);
    }
  }
  return { links: links.slice(0, 12), names: [...names] };
}

/** The drill-downs, transcripts and RSAs for the job + round, with their names and last-change times. */
async function sourcesFor(p: PrepRow, sameJob: PrepRow[]): Promise<DocLinkDto[]> {
  const rsa = await rsaSourcesFor(p).catch(() => ({ links: [] as DocLinkDto[], names: [] as string[] }));
  const links = [...linksFor(p, sameJob), ...rsa.links];
  const meta = await docMetaFor(links.map((l) => l.url));
  for (const l of links) {
    const m = meta.get(driveFileId(l.url) ?? "");
    if (m) {
      l.title = m.name;
      l.updatedAt = m.modifiedAt;
    }
  }
  // Google Docs with several tabs (often one per round): list them so the mentor picks the right ones.
  const docsLinks = links.filter((l) => /^https:\/\/docs\.google\.com\/document\//i.test(l.url) && driveFileId(l.url));
  let next = 0;
  const worker = async () => {
    while (next < docsLinks.length) {
      const l = docsLinks[next++];
      const tabs = await docTabs(driveFileId(l.url)!, l.updatedAt);
      if (tabs && tabs.length > 1) l.tabs = tabs;
      // The Docs API couldn't be used: the whole document will be read.
      if (tabs === null) l.tabsUnknown = true;
    }
  };
  await Promise.race([Promise.all(Array.from({ length: Math.min(6, docsLinks.length) }, worker)), new Promise((r) => setTimeout(r, 4_000))]);
  return links.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

function toDto(r: DocRow, available: DocLinkDto[]): PrepDocumentDto {
  const reasons: string[] = [];
  const used = new Map(r.sources.map((s) => [s.url, s]));
  for (const a of available) {
    const before = used.get(a.url);
    const name = a.title || (a.kind === "transcript" ? "A transcript" : a.kind === "rsa" ? "An RSA document" : "A drill-down");
    const what = a.kind === "transcript" ? "transcript" : a.kind === "rsa" ? "RSA" : "drill-down";
    if (!before) reasons.push(`New ${what}: ${name}`);
    else if (a.updatedAt && before.modifiedAt && a.updatedAt > before.modifiedAt) reasons.push(`${name} changed on ${a.updatedAt.slice(0, 10)}`);
  }
  return {
    id: r.id,
    kind: r.kind,
    url: r.url,
    title: r.title,
    version: r.version,
    round: r.round,
    updatedAt: r.updated_at.toISOString(),
    updatedBy: r.updated_by,
    sections: r.sections,
    personal: Boolean(r.candidate_key),
    candidate: r.candidate_key ? r.candidate || null : null,
    status: reasons.length ? "update_available" : "up_to_date",
    reasons: reasons.slice(0, 8),
    lastChanges: r.last_changes ?? [],
    unverified: r.unverified ?? [],
  };
}

/** The job + round's documents: the shared guide(s), and — with [candidateKey] — that candidate's personal copy (never other candidates'). */
export async function documentsFor(jobKey: string, roundKey: string, candidateKey = ""): Promise<DocRow[]> {
  const ready = await personalReady();
  const personal = ready ? "candidate_key, candidate, resume_url" : "'' as candidate_key, '' as candidate, null::text as resume_url";
  const rows = await query<DocRow>(
    `select id, job_key, company, round, round_key, kind, external_id, url, title, version, sources, sections, inputs, last_changes, unverified,
            content, updated_by, updated_at, ${personal} from app.prep_documents where job_key = $1 and round_key = $2 order by kind`,
    [jobKey, roundKey],
  );
  return rows.filter((r) => !r.candidate_key || (candidateKey && r.candidate_key === candidateKey)).sort((a, b) => a.kind.localeCompare(b.kind) || Number(Boolean(a.candidate_key)) - Number(Boolean(b.candidate_key)));
}

/** The resume a personal copy would use (bounded: the overview must answer quickly). */
async function resumeFor(p: PrepRow): Promise<{ available: boolean; url: string | null; source: AppliedResume["source"] | null; where: string | null }> {
  const found = await Promise.race([findAppliedResume(p).catch(() => null), new Promise<"slow">((r) => setTimeout(() => r("slow"), 12_000))]);
  if (found === "slow" || !found) return { available: false, url: null, source: null, where: found === "slow" ? "The company sheet is slow to read: try again" : null };
  return { available: true, url: found.url, source: found.source, where: found.where };
}

/** The prep document overview: existing documents (with staleness), the sources to pick from, last inputs. */
export async function prepDocsOverview(key: string) {
  const { p, sameJob } = await loadPrep(key);
  const ck = candidateKeyOf(p);
  const ready = await personalReady();
  const [available, docs, team, run, resume] = await Promise.all([
    sourcesFor(p, sameJob),
    documentsFor(jobKeyOf(p), roundKeyOf(p.round), ck),
    teamStatus().catch(() => null),
    latestRun(jobKeyOf(p), roundKeyOf(p.round), ck),
    ready && ck ? resumeFor(p) : Promise.resolve({ available: false, url: null, source: null, where: null }),
  ]);
  const inputs = docs.find((d) => d.inputs?.website || d.inputs?.linkedin)?.inputs ?? {};
  const { company, role } = splitCompany(p.company);
  return {
    company: p.company,
    round: p.round,
    documents: docs.map((d) => toDto(d, available)),
    sources: available,
    sections: SECTION_IDS.map((id) => ({ id, label: SECTION_LABEL[id] })),
    website: inputs.website ?? "",
    linkedin: inputs.linkedin ?? "",
    google: team ? { connected: team.connected, account: team.account, status: team.status } : { connected: false, account: "", status: "not_configured" },
    notion: { configured: notionConfigured() },
    run,
    /**
     * 1.14.0: "Use <candidate>'s resume" — a personal copy with a section built from the resume they
     * applied with. supported = false before migration 024 (or when the row has no phone or name).
     */
    personal: { supported: ready && Boolean(ck), candidate: firstNameOf(p.candidate), resume },
    /** What company research would search, shown for confirmation before anything is searched. */
    researchPlan: researchPlan(company, role, normRound(p.round), [inputs.website ?? "", inputs.linkedin ?? ""].filter(Boolean)),
  };
}

/** "Stan - SDE Intern" → company "Stan", role "SDE Intern". */
function splitCompany(full: string): { company: string; role: string } {
  const [companyName, ...roleParts] = full.split(/\s+-\s+/);
  return { company: companyName.trim() || full, role: roleParts.join(" - ").trim() };
}

// ── Runs ─────────────────────────────────────────────────────────────────────

export interface RunDto {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  step: string;
  error: string | null;
  mode: "create" | "update";
  kind: DocKind;
  result: { documentId: string; url: string; title: string; changes: string[]; unverified: string[]; sections: string[]; model: string; skipped: string[] } | null;
  createdAt: string;
}

/** The latest run of the day for the shared guide or this candidate's personal copy (not other candidates'). */
async function latestRun(jobKey: string, roundKey: string, candidateKey = ""): Promise<RunDto | null> {
  const rows = (await personalReady())
    ? await query<{ id: string }>(
        "select id from app.prep_doc_runs where job_key = $1 and round_key = $2 and candidate_key in ('', $3) and created_at > now() - interval '1 day' order by created_at desc limit 1",
        [jobKey, roundKey, candidateKey],
      )
    : await query<{ id: string }>(
        "select id from app.prep_doc_runs where job_key = $1 and round_key = $2 and created_at > now() - interval '1 day' order by created_at desc limit 1",
        [jobKey, roundKey],
      );
  return rows[0] ? getRun(rows[0].id) : null;
}

export async function getRun(id: string): Promise<RunDto | null> {
  const rows = await query<{ id: string; status: RunDto["status"]; step: string; error: string | null; mode: RunDto["mode"]; kind: DocKind; result: RunDto["result"]; created_at: Date; updated_at: Date }>(
    "select id, status, step, error, mode, kind, result, created_at, updated_at from app.prep_doc_runs where id = $1",
    [id],
  );
  const r = rows[0];
  if (!r) return null;
  // A run the server lost (a restart mid-run) is reported as failed, not "running" forever.
  if ((r.status === "running" || r.status === "queued") && Date.now() - r.updated_at.getTime() > 15 * 60_000) {
    await query("update app.prep_doc_runs set status = 'failed', error = 'The server restarted while writing. Start again.', updated_at = now() where id = $1", [id]);
    return { id, status: "failed", step: r.step, error: "The server restarted while writing. Start again.", mode: r.mode, kind: r.kind, result: null, createdAt: r.created_at.toISOString() };
  }
  return { id: r.id, status: r.status, step: r.step, error: r.error, mode: r.mode, kind: r.kind, result: r.result, createdAt: r.created_at.toISOString() };
}

export interface StartBody {
  kind?: unknown;
  sources?: unknown;
  website?: unknown;
  linkedin?: unknown;
  sections?: unknown;
  /** { [source url]: [tab id] } for Google Docs with several tabs. */
  tabs?: unknown;
  /** "on" = the mentor confirmed the research plan; anything else = no web research. */
  research?: unknown;
  /** 1.14.0: "on" = a personal copy built with the candidate's resume. */
  resume?: unknown;
  /** 1.14.0: a resume link the mentor pasted (replaces the one found in the company sheet). */
  resumeUrl?: unknown;
}

interface PersonalRequest {
  candidateKey: string;
  firstName: string;
  resumeUrl: string;
  resumeWhere: string;
}

interface RunRequest {
  sources: { url: string; kind: "drilldown" | "transcript" | "rsa"; tabs?: string[] }[];
  website: string | null;
  linkedin: string | null;
  sections: SectionId[];
  research: boolean;
  personal?: PersonalRequest | null;
}

const cleanUrl = (v: unknown) => {
  const s = String(v ?? "").trim();
  return /^https?:\/\/\S+$/i.test(s) ? s.slice(0, 500) : null;
};

/** Starts creating (or updating) the job + round's document of [kind]; the work runs in the background. */
export async function startDocRun(user: RosterUser, key: string, body: StartBody): Promise<RunDto> {
  const kind: DocKind = body.kind === "notion" ? "notion" : "gdoc";
  if (kind === "notion" && !notionConfigured()) throw new UserError(503, "Notion isn't set up on the server yet.", "notion_not_configured");
  if (kind === "gdoc") {
    const team = await teamStatus();
    if (!team.connected) throw new UserError(503, `Connect the team Google account (${team.account || "not set"}) first: an admin can do it in Me → Team.`, "team_not_connected");
  }
  const { p, sameJob } = await loadPrep(key);
  const available = await sourcesFor(p, sameJob);
  const picked = Array.isArray(body.sources) ? body.sources.map(String) : available.map((a) => a.url);
  const chosen = available.filter((a) => picked.includes(a.url));
  const website = cleanUrl(body.website);
  const linkedin = cleanUrl(body.linkedin);
  if (!chosen.length && !website) throw new UserError(422, "Pick at least one drill-down, transcript or the company website.", "no_sources");
  // A document with several tabs is read only from the tabs the mentor picked.
  const tabsBody = body.tabs && typeof body.tabs === "object" ? (body.tabs as Record<string, unknown>) : {};
  const tabsFor = new Map<string, string[]>();
  for (const c of chosen) {
    if (!c.tabs?.length) continue;
    const valid = new Set(c.tabs.map((t) => t.id));
    const picked = (Array.isArray(tabsBody[c.url]) ? (tabsBody[c.url] as unknown[]).map(String) : []).filter((id) => valid.has(id));
    if (!picked.length) throw new UserError(422, `Pick which tabs of "${c.title || "the drill-down"}" to read.`, "no_tabs");
    tabsFor.set(c.url, [...new Set(picked)]);
  }
  const sections = (Array.isArray(body.sections) ? body.sections.map(String) : [...SECTION_IDS]).filter((s): s is SectionId => (SECTION_IDS as readonly string[]).includes(s));
  if (!sections.includes("topics")) throw new UserError(422, "Keep the topic sections: they hold the interview questions.", "invalid_sections");
  const jobKey = jobKeyOf(p);
  const roundKey = roundKeyOf(p.round);
  // 1.14.0: a personal copy with the candidate's resume.
  let personal: PersonalRequest | null = null;
  if (body.resume === "on") {
    if (!(await personalReady())) throw new UserError(503, "Personal prep documents aren't set up on the server yet (migration 024).", "not_ready");
    const candidateKey = candidateKeyOf(p);
    if (!candidateKey) throw new UserError(422, "This drill-down row has no candidate phone or name, so a personal copy can't be made.", "no_candidate");
    const pasted = body.resumeUrl === undefined || body.resumeUrl === null || body.resumeUrl === "" ? null : cleanUrl(body.resumeUrl);
    if (body.resumeUrl && !pasted) throw new UserError(422, "The resume link isn't a web link (it must start with https://).", "invalid_resume_url");
    const resume = await findAppliedResume(p, pasted);
    if (!resume) {
      throw new UserError(422, `No resume for ${p.candidate || "this candidate"} was found in the company sheet, the applications or the drill-down row. Paste the resume link to use it.`, "no_resume");
    }
    personal = { candidateKey, firstName: firstNameOf(p.candidate), resumeUrl: resume.url, resumeWhere: resume.where };
  }
  const candidateKey = personal?.candidateKey ?? "";
  const ready = await personalReady();
  const busy = await query<{ id: string }>(
    ready
      ? "select id from app.prep_doc_runs where job_key = $1 and round_key = $2 and kind = $3 and candidate_key = $4 and status in ('queued', 'running') and updated_at > now() - interval '15 minutes'"
      : "select id from app.prep_doc_runs where job_key = $1 and round_key = $2 and kind = $3 and status in ('queued', 'running') and updated_at > now() - interval '15 minutes'",
    ready ? [jobKey, roundKey, kind, candidateKey] : [jobKey, roundKey, kind],
  );
  if (busy.length) return (await getRun(busy[0].id))!;
  const existing = (await documentsFor(jobKey, roundKey, candidateKey)).find((d) => d.kind === kind && d.candidate_key === candidateKey);
  const request: RunRequest & { prepKey: string } = {
    prepKey: key,
    sources: chosen.map((c) => ({ url: c.url, kind: c.kind, ...(tabsFor.has(c.url) ? { tabs: tabsFor.get(c.url) } : {}) })) as RunRequest["sources"],
    website,
    linkedin,
    sections,
    research: body.research === "on",
    personal,
  };
  const rows = ready
    ? await query<{ id: string }>(
        `insert into app.prep_doc_runs (document_id, job_key, round_key, kind, mode, status, step, request, requested_by, candidate_key)
         values ($1, $2, $3, $4, $5, 'queued', 'Waiting to start', $6, $7, $8) returning id`,
        [existing?.id ?? null, jobKey, roundKey, kind, existing ? "update" : "create", request, user.email, candidateKey],
      )
    : await query<{ id: string }>(
        `insert into app.prep_doc_runs (document_id, job_key, round_key, kind, mode, status, step, request, requested_by)
         values ($1, $2, $3, $4, $5, 'queued', 'Waiting to start', $6, $7) returning id`,
        [existing?.id ?? null, jobKey, roundKey, kind, existing ? "update" : "create", request, user.email],
      );
  const id = rows[0].id;
  void runDoc(id, user, p, sameJob, kind, request).catch((err) => console.error("[prep-docs] run crashed:", err instanceof Error ? err.message : err));
  return (await getRun(id))!;
}

async function step(id: string, text: string) {
  await query("update app.prep_doc_runs set status = 'running', step = $2, updated_at = now() where id = $1", [id, text]);
}

async function runDoc(
  id: string,
  user: RosterUser,
  p: PrepRow,
  sameJob: PrepRow[],
  kind: DocKind,
  request: RunRequest,
): Promise<void> {
  const personal = request.personal ?? null;
  const candidateKey = personal?.candidateKey ?? "";
  try {
    await step(id, "Reading the drill-downs, transcripts and RSAs");
    // Every person named in the material is removed before the model reads it (candidates on the
    // job's rows and the candidates of the RSA documents).
    const rsaNames = request.sources.some((s) => s.kind === "rsa") ? (await rsaSourcesFor(p).catch(() => ({ names: [] as string[] }))).names : [];
    const names = [...new Set([...sameJob.map((r) => r.candidate), ...rsaNames])];
    const sources = await readSources(request.sources, request.website, names);
    const usable = sources.filter((s) => s.text.trim());
    if (!usable.length) throw new Error(`None of the chosen sources could be read (${sources.map((s) => s.error).filter(Boolean).join("; ").slice(0, 200)}).`);

    const jobKey = jobKeyOf(p);
    const roundKey = roundKeyOf(p.round);
    const existing = (await documentsFor(jobKey, roundKey, candidateKey)).find((d) => d.kind === kind && d.candidate_key === candidateKey) ?? null;
    let existingText: string | null = null;
    let adopt: { id: string; url: string } | null = null;
    if (existing) {
      await step(id, "Reading the current document");
      existingText = kind === "gdoc" ? await readGoogleDocText(existing.external_id).catch(() => null) : await readNotionText(existing.external_id).catch(() => null);
    } else if (kind === "gdoc" && !personal) {
      // The prompt's rule: never create a duplicate — adopt a document already in the folder.
      adopt = await findPrepDoc(p.company, normRound(p.round)).catch(() => null);
      if (adopt) existingText = await readGoogleDocText(adopt.id).catch(() => null);
    }

    const { company, role } = splitCompany(p.company);
    const round = normRound(p.round);
    let notes = null;
    if (request.research) {
      await step(id, "Researching the company (confirmed plan)");
      notes = await research(researchPlan(company, role, round, [request.website ?? "", request.linkedin ?? ""].filter(Boolean)));
    }

    await step(id, "Writing the document");
    const out = await generatePrepDoc({
      company,
      role,
      round,
      process: p.process,
      websiteUrl: request.website,
      linkedinUrl: request.linkedin,
      sources,
      research: notes,
      researchRequested: request.research,
      existingText,
    });
    if ("error" in out) throw new Error(out.error);
    let doc = selectSections(out.doc, request.sections);
    let personalNote: { resume: string; model: string; dropped: number } | null = null;
    if (personal) {
      // The candidate's own section (only with the topic sections, which it joins as section 1).
      await step(id, "Reading the candidate's resume");
      const req = (
        await query<{ tech_stack: string; jd_url: string | null; deal_jd: string | null }>(
          `select r.tech_stack, r.jd_url, d.jd_url as deal_jd from app.crp_requirements r left join app.hubspot_deals d on d.deal_id = r.hubspot_deal_id
            where lower(r.job_id) = lower($1) order by r.row_index desc limit 1`,
          [p.jobId.trim()],
        ).catch(() => [])
      )[0];
      await step(id, "Personalising with the resume");
      const built = await buildPersonalSection({ company, role, round, doc, resumeUrl: personal.resumeUrl, techStack: req?.tech_stack ?? "", jdUrl: req?.jd_url ?? req?.deal_jd ?? null });
      if ("error" in built) throw new Error(built.error);
      if (request.sections.includes("topics")) doc = withPersonalSection(doc, built.section, personal.firstName);
      personalNote = { resume: personal.resumeWhere, model: built.model, dropped: built.dropped.length };
    }
    // Never where it came from: "Prepared from past interview experiences", no source named anywhere.
    doc = scrubSources(doc);
    // The title block comes from the sheet, not the model: a company name can itself contain " - "
    // ("A.P. Moller - Maersk"), which the model would misread as company + role.
    doc.title = company.toUpperCase();
    doc.subtitle = [role, round || "Interview", personal?.firstName ? `Preparation Guide for ${personal.firstName}` : "Preparation Guide"].filter(Boolean).join(" · ");
    // Links only if given (§4): the supplied website and LinkedIn join the sources line.
    if (request.website && !doc.sources.some((l) => l.url === request.website)) doc.sources.unshift({ title: "Company website", url: request.website });
    if (request.linkedin && !doc.sources.some((l) => l.url === request.linkedin)) doc.sources.push({ title: "LinkedIn", url: request.linkedin });
    // The Drive name stays "<Company - Role> | <Round> Preparation Guide" (how existing documents are
    // found); a personal copy adds " – <First name>" (never adopted as the shared guide).
    const fileName = `${p.company} | ${round || "Interview"} Preparation Guide${personal ? ` – ${personal.firstName || "Candidate"}` : ""}`;

    await step(id, kind === "gdoc" ? "Saving to Google Docs" : "Saving to Notion");
    let saved: { id: string; url: string };
    if (kind === "gdoc") {
      const target = existing?.external_id ?? adopt?.id;
      const docx = await renderDocx(doc, company);
      // An update rewrites the same file: the link stays the same.
      saved = target ? await replaceGoogleDocFromDocx(target, fileName, docx) : await createGoogleDocFromDocx(fileName, docx);
      await step(id, "Sharing (view-only link)");
      await shareViewOnly(saved.id);
    } else {
      saved = existing ? await replaceNotionPage(existing.external_id, fileName, renderNotionBlocks(doc)) : await createNotionPage(fileName, renderNotionBlocks(doc));
    }

    const used: DocSource[] = sources.filter((s) => s.text.trim()).map((s) => ({ url: s.url, kind: s.kind, title: s.title, modifiedAt: s.modifiedAt }));
    const values = [
      jobKey, p.company, normRound(p.round), roundKey, kind, saved.id, saved.url, fileName, JSON.stringify(used), request.sections,
      JSON.stringify({ website: request.website, linkedin: request.linkedin }), JSON.stringify(doc.changes), JSON.stringify(doc.unverified), JSON.stringify(doc), user.email,
    ];
    const set = `external_id = excluded.external_id, url = excluded.url, title = excluded.title,
         version = app.prep_documents.version + 1, sources = excluded.sources, sections = excluded.sections, inputs = excluded.inputs,
         last_changes = excluded.last_changes, unverified = excluded.unverified, content = excluded.content, updated_by = excluded.updated_by, updated_at = now()`;
    const rows = (await personalReady())
      ? await query<{ id: string }>(
          `insert into app.prep_documents (job_key, company, round, round_key, kind, external_id, url, title, version, sources, sections, inputs, last_changes, unverified, content, created_by, updated_by, candidate_key, candidate, resume_url)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10, $11, $12, $13, $14, $15, $15, $16, $17, $18)
           on conflict (job_key, round_key, kind, candidate_key) do update set ${set}, candidate = excluded.candidate, resume_url = excluded.resume_url
           returning id`,
          [...values, candidateKey, personal?.firstName ?? "", personal?.resumeUrl ?? null],
        )
      : await query<{ id: string }>(
          `insert into app.prep_documents (job_key, company, round, round_key, kind, external_id, url, title, version, sources, sections, inputs, last_changes, unverified, content, created_by, updated_by)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9, $10, $11, $12, $13, $14, $15, $15)
           on conflict (job_key, round_key, kind) do update set ${set}
           returning id`,
          values,
        );
    const result = {
      documentId: rows[0].id,
      url: saved.url,
      title: fileName,
      changes: doc.changes,
      unverified: doc.unverified,
      sections: request.sections,
      model: out.model,
      skipped: sources.filter((s) => !s.text.trim()).map((s) => `${s.title || s.url}: ${s.error ?? "empty"}`),
      pageBudget: out.budget,
      cuts: out.cuts,
      research: request.research ? (notes ? { sources: notes.sources.length, empty: notes.empty } : "unavailable") : "off",
      personal: personalNote,
    };
    // The drill-down row's "Prep Document" cell (the source behind EDGE): add the link, never overwrite.
    await linkInSheet(p.key, saved.url).catch((err) => console.warn("[prep-docs] sheet link not written:", err instanceof Error ? err.message.slice(0, 160) : err));
    await notifyDocReady(user.email, p, saved.url, existingText !== null || Boolean(adopt), personal?.firstName ?? null);
    await query("update app.prep_doc_runs set status = 'done', step = 'Done', result = $2, document_id = $3, updated_at = now() where id = $1", [id, JSON.stringify(result), rows[0].id]);
    await query("insert into app.audit_log (actor_email, action, target, detail) values ($1, $2, $3, $4)", [
      user.email,
      adopt || existingText ? "prep_document_updated" : "prep_document_created",
      saved.url,
      JSON.stringify({ kind, jobKey, round: p.round, sources: used.length, model: out.model, research: request.research, format: 2, personal: Boolean(personal) }),
    ]).catch(() => undefined);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn("[prep-docs] run failed:", message.slice(0, 300));
    await query("update app.prep_doc_runs set status = 'failed', error = $2, updated_at = now() where id = $1", [id, message.slice(0, 500)]).catch(() => undefined);
  }
}

async function linkInSheet(key: string, url: string): Promise<void> {
  const snap = await readPrepSnapshot();
  const p = snap.byKey.get(key);
  const col = snap.columns.prepDocument;
  if (!p || !col || p.prepDocument.includes(url)) return;
  const text = p.prepDocument.trim() ? `${p.prepDocument.trim()}\n${url}` : url;
  await writePrepCells(key, [{ col, text }], (row) => ({ ...row, prepDocument: text }));
}

async function notifyDocReady(email: string, p: PrepRow, url: string, updated: boolean, personalFor: string | null): Promise<void> {
  const what = personalFor ? `${personalFor}'s prep document` : "Prep document";
  await pushToUser({
    email,
    kind: "prep_doc_ready",
    data: { prepId: p.key, url, title: `${what} ${updated ? "updated" : "ready"}`, body: `${p.company} · ${normRound(p.round) || "Interview"}` },
  }).catch(() => undefined);
}

/** The latest document links for a prep (for WhatsApp messages and "Mark prep given"): the candidate's personal copy first. */
export async function prepDocLinks(key: string): Promise<{ kind: DocKind; url: string; title: string }[]> {
  const snap = await readPrepSnapshot();
  const p = snap.byKey.get(key);
  if (!p) return [];
  const docs = await documentsFor(jobKeyOf(p), roundKeyOf(p.round), candidateKeyOf(p));
  return [...docs].sort((a, b) => Number(Boolean(b.candidate_key)) - Number(Boolean(a.candidate_key))).map((d) => ({ kind: d.kind, url: d.url, title: d.title }));
}
