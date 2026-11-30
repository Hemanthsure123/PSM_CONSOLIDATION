/**
 * READ-ONLY dry run of a 1.14.0 personal prep document (no Google Doc, no database writes, model
 * caches off): takes a prep document already built (its content in app.prep_documents), finds a
 * candidate of that job + round in the drill-down with a resume in the company sheet, writes the
 * "Your Resume for This Round" section with the model and renders the personal copy locally.
 *   npx tsx scripts/prep-personal-dryrun.ts --out <dir outside the repo> [--job <job_key>] [--tries 5]
 * Prints counts only; the files hold the candidate's resume details, so keep <out> outside the repo.
 */
import "./server-only-shim";
import * as fs from "node:fs";
import * as path from "node:path";
import { Client } from "pg";
import { phone10 } from "@/lib/mobile/preps/parse";
import { readPrepSnapshot } from "@/lib/mobile/preps/sheet";
import { type PrepDoc, scrubSources } from "@/lib/prepdocs/model";
import { firstNameOf, withPersonalSection } from "@/lib/prepdocs/personal";
import { renderDocx, renderText } from "@/lib/prepdocs/render";
import { buildPersonalSection, resumeInCompanySheets } from "@/lib/prepdocs/resume";
import { jobKeyOf, roundKeyOf } from "@/lib/prepdocs/service";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env from the environment */
}

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const out = arg("out");
  if (!out) throw new Error("usage: --out <dir> [--job <job_key>] [--tries 5]");
  const tries = Number(arg("tries") ?? 5);
  const url = process.env.DIRECT_URL || process.env.DATABASE_URL;
  // The app's own database client is switched off: caches neither read nor write.
  delete process.env.DATABASE_URL;
  const ro = async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const db = new Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
    db.on("error", () => undefined);
    await db.connect();
    try {
      await db.query("BEGIN READ ONLY");
      return (await db.query(sql, params)).rows as T[];
    } finally {
      await db.query("ROLLBACK").catch(() => undefined);
      await db.end().catch(() => undefined);
    }
  };
  const docs = await ro<{ job_key: string; round_key: string; company: string; round: string; content: PrepDoc }>(
    `select job_key, round_key, company, round, content from app.prep_documents where content is not null and kind = 'gdoc' ${arg("job") ? "and job_key = $1" : ""}
      order by updated_at desc limit 40`,
    arg("job") ? [arg("job")] : [],
  );
  const snap = await readPrepSnapshot();
  let attempts = 0;
  for (const d of docs) {
    const rows = snap.preps.filter((p) => jobKeyOf(p) === d.job_key && roundKeyOf(p.round) === d.round_key && phone10(p.phone));
    for (const p of rows) {
      if (attempts >= tries) break;
      const sheets = await ro<{ sheet_id: string; company: string }>(
        "select distinct sheet_id, company from app.crp_requirements where lower(job_id) = lower($1) and sheet_id is not null",
        [p.jobId.trim()],
      );
      const resume = (await resumeInCompanySheets(sheets, phone10(p.phone))) ?? (p.resumeUrl ? { url: p.resumeUrl, source: "drilldown" as const, where: "Drill-down sheet · Resume column" } : null);
      if (!resume) continue;
      attempts++;
      const [company, ...roleParts] = d.company.split(/\s+-\s+/);
      const req = (await ro<{ tech_stack: string; jd_url: string | null }>("select tech_stack, jd_url from app.crp_requirements where lower(job_id) = lower($1) order by row_index desc limit 1", [p.jobId.trim()]))[0];
      const started = Date.now();
      const built = await buildPersonalSection({ company, role: roleParts.join(" - "), round: d.round, doc: d.content, resumeUrl: resume.url, techStack: req?.tech_stack ?? "", jdUrl: req?.jd_url ?? null });
      console.log(`${d.company} · ${d.round} · candidate ${phone10(p.phone).slice(-3)} · resume from ${resume.source}: ${"error" in built ? `ERROR ${built.error}` : "ok"} (${Math.round((Date.now() - started) / 1000)} s)`);
      if ("error" in built) continue;
      const first = firstNameOf(p.candidate);
      const doc = scrubSources(withPersonalSection(d.content, built.section, first));
      doc.subtitle = `${roleParts.join(" - ") || "Interview"} · ${d.round} · Preparation Guide for ${first}`;
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, "personal.docx"), await renderDocx(doc, company));
      fs.writeFileSync(path.join(out, "personal.txt"), renderText(doc));
      const s = built.section;
      console.log(
        `section: ${s.topics.length} projects to lead with, ${s.practise.length} resume questions, ${s.grid?.rows.length ?? 0} gaps, ${built.dropped.length} claims dropped; model ${built.model}; written ${path.join(out, "personal.docx")}`,
      );
      return;
    }
    if (attempts >= tries) break;
  }
  console.log(`no personal copy written (${attempts} candidates tried)`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
