import "server-only";
import { query } from "@/lib/db/client";
import { UserError } from "@/lib/mobile/http";
import { companyById } from "@/lib/mobile/pool/companies";
import { companyKey } from "@/lib/mobile/pool/companies-model";
import { release117SchemaReady } from "@/lib/mobile/pool/schema";
import { listRoster, matchMentor, type RosterUser } from "@/lib/mobile/roster";

/**
 * A company's WhatsApp group (PSM 1.17.0; the user's choice: the invite-link flow). Meta's Groups API
 * allows 8 people per group and needs an Official Business Account, so the group is made in a mentor's
 * own WhatsApp; the server keeps its name and invite link (one per company, by the company's matching
 * key, so all of its drives share it) and who was invited by whom. The app sends the link to each
 * ticked candidate through wa.me and records it here. The server never joins or messages the group.
 *
 * Candidates: everyone who applied (company sheet applications tab, internal sheets, HubSpot) —
 * pre-ticked until invited — then those shared with the company, then those suggested for it.
 */

export const INVITE_LINK_RE = /^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{10,40}$/;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface WhatsappGroupDto {
  companyId: string;
  company: string;
  name: string;
  inviteLink: string;
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}

export interface WhatsappCandidateDto {
  uid: string;
  name: string;
  phone: string;
  mentor: string | null;
  mine: boolean;
  applied: boolean;
  appliedAt: string | null;
  shared: boolean;
  stage: string | null;
  suggested: boolean;
  selected: boolean;
  invite: { state: "invited" | "joined"; by: string; at: string } | null;
}

export interface WhatsappGroupView {
  companyId: string;
  company: string;
  group: WhatsappGroupDto | null;
  suggestedName: string;
  inviteText: string;
  counts: {
    candidates: number;
    applied: number;
    invited: number;
    joined: number;
  };
  candidates: WhatsappCandidateDto[];
}

async function ready(): Promise<void> {
  if (!(await release117SchemaReady())) throw new UserError(503, "WhatsApp groups need the 1.17 database update. Try again later.", "not_ready");
}

async function load(companyId: string) {
  const c = await companyById(companyId);
  if (!c) throw new UserError(404, "This company isn't in Companies.", "not_found");
  const key = companyKey(c.company) || c.company.trim().toLowerCase();
  return { c, key: key.slice(0, 200) };
}

/** GET /pool/companies/{companyId}/whatsapp-group. */
export async function groupView(user: RosterUser, companyId: string): Promise<WhatsappGroupView> {
  await ready();
  const { c, key } = await load(companyId);
  const jobIds = [...new Set(c.requirements.map((r) => r.jobId.toLowerCase()).filter((j) => j.length >= 8))];
  const reqKeys = c.requirements.map((r) => r.key);
  const [groupRows, members, apps, hs, sugg, roster] = await Promise.all([
    query<{
      name: string;
      invite_link: string;
      created_by: string;
      updated_by: string;
      updated_at: Date;
    }>("select name, invite_link, created_by, updated_by, updated_at from app.company_groups where company_key = $1", [key]),
    query<{
      uid: string;
      state: "invited" | "joined" | "removed";
      by_email: string;
      at: Date;
    }>("select uid, state, by_email, at from app.company_group_members where company_key = $1", [key]),
    query<{ uid: string; at: Date | null }>(
      "select uid, max(applied_at) as at from app.job_applications where lower(job_id) = any($1::text[]) and removed_at is null group by uid",
      [jobIds],
    ),
    query<{ uid: string; at: Date | null }>(
      "select uid, max(applied_at) as at from app.hubspot_applications where uid is not null and lower(job_id) = any($1::text[]) group by uid",
      [jobIds],
    ),
    query<{ uid: string }>("select distinct uid from app.suggestions where requirement_key = any($1::text[]) and status in ('new', 'asked', 'applied')", [
      reqKeys,
    ]),
    listRoster(),
  ]);
  const appliedAt = new Map<string, Date | null>();
  for (const a of [...apps, ...hs]) {
    const cur = appliedAt.get(a.uid);
    if (!appliedAt.has(a.uid) || (a.at && (!cur || a.at > cur))) appliedAt.set(a.uid, a.at);
  }
  for (const x of c.candidates) if (x.kind === "applied" && !appliedAt.has(x.uid)) appliedAt.set(x.uid, x.sharedOn ? new Date(x.sharedOn) : null);
  const shared = new Map(c.candidates.filter((x) => x.kind !== "applied").map((x) => [x.uid, x]));
  const suggested = new Set(sugg.map((s) => s.uid));
  const uids = [...new Set([...appliedAt.keys(), ...shared.keys(), ...suggested])];
  const people = uids.length
    ? await query<{
        uid: string;
        name: string;
        phone: string | null;
        mentor_name: string | null;
      }>("select uid, name, phone, mentor_name from app.pool_candidates where uid = any($1::text[]) and removed_at is null", [uids])
    : [];
  const byMember = new Map(members.map((m) => [m.uid, m]));
  const names = new Map(roster.map((u) => [u.email, u.name]));
  const stageOf = new Map(c.candidates.map((x) => [x.uid, x.stage || x.status]));
  const candidates: WhatsappCandidateDto[] = people
    .map((p) => {
      const m = byMember.get(p.uid);
      const mentor = p.mentor_name ? matchMentor(p.mentor_name, roster) : null;
      const applied = appliedAt.has(p.uid);
      const invite =
        m && m.state !== "removed"
          ? {
              state: m.state,
              by: names.get(m.by_email) ?? m.by_email,
              at: m.at.toISOString(),
            }
          : null;
      const phone = (p.phone ?? "").replace(/\D/g, "").slice(-10);
      return {
        uid: p.uid,
        name: p.name,
        phone: phone.length === 10 ? phone : "",
        mentor: mentor?.name ?? (p.mentor_name || null),
        mine: mentor?.email === user.email,
        applied,
        appliedAt: appliedAt.get(p.uid)?.toISOString() ?? null,
        shared: shared.has(p.uid),
        stage: stageOf.get(p.uid) ?? null,
        suggested: suggested.has(p.uid),
        selected: applied && !invite && m?.state !== "removed" && phone.length === 10,
        invite,
      };
    })
    .filter((x) => byMember.get(x.uid)?.state !== "removed" || x.applied)
    .sort(
      (a, b) =>
        Number(b.applied) - Number(a.applied) ||
        (b.appliedAt ?? "").localeCompare(a.appliedAt ?? "") ||
        Number(b.shared) - Number(a.shared) ||
        Number(b.suggested) - Number(a.suggested) ||
        a.name.localeCompare(b.name),
    );
  const g = groupRows[0];
  return {
    companyId,
    company: c.company,
    group: g
      ? {
          companyId,
          company: c.company,
          name: g.name,
          inviteLink: g.invite_link,
          createdBy: names.get(g.created_by) ?? g.created_by,
          updatedBy: names.get(g.updated_by) ?? g.updated_by,
          updatedAt: g.updated_at.toISOString(),
        }
      : null,
    suggestedName: clip(`${c.company} · Academy applicants`, 100),
    inviteText: `Hi {name}, this is your NxtWave placement mentor. Join the ${clip(c.company, 60)} group on WhatsApp for updates about your application: {link}`,
    counts: {
      candidates: candidates.length,
      applied: candidates.filter((x) => x.applied).length,
      invited: candidates.filter((x) => x.invite?.state === "invited").length,
      joined: candidates.filter((x) => x.invite?.state === "joined").length,
    },
    candidates,
  };
}

/** PUT /pool/companies/{companyId}/whatsapp-group { name, inviteLink }. */
export async function saveGroup(user: RosterUser, companyId: string, body: { name?: unknown; inviteLink?: unknown }): Promise<WhatsappGroupView> {
  await ready();
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
  const link = typeof body.inviteLink === "string" ? body.inviteLink.trim().replace(/\?.*$/, "") : "";
  if (!name) throw new UserError(400, "Give the group a name.", "invalid_body");
  if (!INVITE_LINK_RE.test(link)) throw new UserError(400, "Paste the group's invite link (https://chat.whatsapp.com/…).", "invalid_link");
  const { c, key } = await load(companyId);
  await query(
    `insert into app.company_groups (company_key, company, name, invite_link, created_by, updated_by) values ($1, $2, $3, $4, $5, $5)
     on conflict (company_key) do update set company = excluded.company, name = excluded.name, invite_link = excluded.invite_link, updated_by = excluded.updated_by, updated_at = now()`,
    [key, c.company.slice(0, 200), name, link, user.email],
  );
  await audit(user.email, "whatsapp_group_saved", key, {
    company: c.company,
    name,
  });
  return groupView(user, companyId);
}

/** POST /pool/companies/{companyId}/whatsapp-group/invites { uids, state }. */
export async function recordInvites(user: RosterUser, companyId: string, body: { uids?: unknown; state?: unknown }): Promise<WhatsappGroupView> {
  await ready();
  const state = body.state === "invited" || body.state === "joined" || body.state === "removed" ? body.state : null;
  if (!state) throw new UserError(400, 'state must be "invited", "joined" or "removed".', "invalid_body");
  const uids = Array.isArray(body.uids)
    ? [...new Set(body.uids.filter((u): u is string => typeof u === "string" && /^[0-9a-f-]{36}$/i.test(u)))].slice(0, 300)
    : [];
  if (!uids.length) throw new UserError(400, "Pick at least one candidate.", "invalid_body");
  const { key } = await load(companyId);
  if (!(await query("select 1 from app.company_groups where company_key = $1", [key])).length) {
    throw new UserError(409, "Save the group's invite link first.", "no_group");
  }
  await query(
    `insert into app.company_group_members (company_key, uid, state, by_email)
     select $1, u, $3, $4 from unnest($2::text[]) as u where exists (select 1 from app.pool_candidates p where p.uid = u)
     on conflict (company_key, uid) do update set state = excluded.state, by_email = excluded.by_email, at = now()`,
    [key, uids, state, user.email],
  );
  return groupView(user, companyId);
}

async function audit(actor: string, action: string, target: string, detail: Record<string, unknown>): Promise<void> {
  await query("insert into app.audit_log (actor_email, action, target, detail) values ($1, $2, $3, $4)", [actor, action, target, JSON.stringify(detail)]).catch(
    () => undefined,
  );
}
