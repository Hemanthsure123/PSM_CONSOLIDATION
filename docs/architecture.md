# System architecture, database design and deployment

This document covers how the app is put together, where each kind of data lives, the database
behind the **Eligible pool**, and what a deployment needs. The README covers features and local
setup. Each feature's own rules are in the other files under `docs/`.

## 1. Shape of the system

```mermaid
flowchart LR
  subgraph Browser
    UI["Screens (React)<br/>app-shell · home · eligible pool · tools"]
    Q["Parallel job queue<br/>one candidate per request"]
    BS[("IndexedDB / localStorage<br/>saved runs")]
  end
  subgraph Server["Next.js server (Node, long-running)"]
    RH["Route handlers /api/*"]
    SA["Server actions"]
    LIB["Server libraries<br/>resume · LLM router · GitHub · DSA · reports"]
    POOL["Eligible pool + assessment marks<br/>lib/pool: parse · standing · sync · queries · scores/"]
    FC[("Disk cache<br/>.cache/github-inspect · 24 h")]
  end
  PG[("Supabase Postgres<br/>schema placement")]
  GS["Google Sheets · Drive · BigQuery"]
  AI["Gemini → OpenAI → Mistral"]
  GH["GitHub"]
  CP["LeetCode · Codeforces · CodeChef"]

  UI --> Q --> RH
  UI --> SA
  UI <--> BS
  RH --> LIB
  SA --> LIB
  RH --> POOL
  POOL --> PG
  POOL --> GS
  LIB --> GS
  LIB --> AI
  LIB --> GH
  LIB --> CP
  LIB --> FC
```

- **The browser drives long runs.** It sends one candidate per request, a few at a time, and retries
  passing failures. Results are saved in the browser as they arrive. A server restart therefore loses
  only the requests in flight.
- **The server holds no session state.** Each request is self-contained. The only state kept on the
  server is the database (the eligible pool) and a best-effort disk cache.
- **The model reads, the code decides.** Model output is checked before it counts: quotes must be in the
  resume, files must exist in the repo, and mandatory skills must be named in the evidence. Ranking and
  gates are plain code with self-tests.

## 2. Where data lives

| Store | What | Lifetime | Source of truth? |
|---|---|---|---|
| **Postgres (Supabase), schema `placement`** | The eligible pool: internal assessment records for Edge 2.0, Edge 1.0 and Academy, plus the sync log; the final score of every Academy exam and interview (with verdict, date and recording) for everyone assessed, their year of graduation / college, and the job-eligibility tag ([`assessment-scores.md`](./assessment-scores.md)) | Permanent | Yes for the app; the Google Sheets and their CSV exports stay the upstream source and both can be rebuilt from them |
| Browser IndexedDB / localStorage | Saved runs of every tool | Until the user clears site data | Yes, per browser profile |
| Google Drive | PDF reports | Permanent | Yes |
| `.cache/github-inspect/` (disk) | GitHub inspections, project reviews, DSA profiles, trust reviews | 24 h | No; it only saves quota |

Only the data the placement team named is stored in Postgres. Resumes, screening results and model
output are not.

## 3. Database design (Supabase Postgres 17)

### 3.1 Entities

```mermaid
erDiagram
  candidates ||--o| edge2_records : "has"
  candidates ||--o| edge1_records : "has"
  candidates ||--o| academy_records : "has"
  edge2_records ||--o{ edge2_tr2_verdicts : "per track"
  academy_records ||--o{ academy_rounds : "per bucket + round"
  academy_records ||--o{ academy_competency : "per subject"
  candidates {
    bigint id PK
    text phone UK "10 digits"
    text user_id UK
    text name
  }
  edge2_records {
    bigint candidate_id PK
    text candidate_stage
    numeric offline_overall_score
    numeric tr1_overall_technical
    verdict tr2_best_verdict
    smallint tier
    text stage_label
    smallint internal_score
    bool eligible
    text row_hash
  }
  edge1_records {
    bigint candidate_id PK
    text assessment_status
    text tr1_status
    text tr2_status
    smallint tier
  }
  academy_records {
    bigint candidate_id PK
    text uid
    academy_bucket old_bucket
    bool dsa_offline_cleared
    smallint tier
  }
  edge2_tr2_verdicts {
    bigint candidate_id PK
    tr2_track track PK
    verdict verdict
  }
  academy_rounds {
    bigint candidate_id PK
    academy_bucket bucket PK
    smallint round PK
    bool cleared
  }
  academy_competency {
    bigint candidate_id PK
    competency_subject subject PK
    smallint level "0-5"
    bool cleared
  }
  sync_runs {
    bigint id PK
    product product
    sync_mode mode
    sync_status status
    int inserted
    int updated
    jsonb issues
  }
```

| Table | One row per | Holds |
|---|---|---|
| `candidates` | person | Identity: phone (10 digits, unique), user id (unique), name |
| `edge2_records` | person in the Edge 2.0 pool | Candidate stage (resolved) and the sheet's own stage cell, the drive's currentStage, the five assessment scores, the DSA interview (status, attempt, scores), the TR-1 AI interview (result, seven ratings), the interview path, the combined interview (state, verdict), TR-2 tracks booked but not taken, the journey (status, reason), the best TR-2 verdict, derived standing, reference resume link |
| `edge2_tr2_verdicts` | person × TR-2 track | Strong / medium / low hire / rejected per track (data analytics, DS/ML, GenAI, Java FS, MERN FS, product, Python FS) |
| `edge1_records` | person in Edge 1.0 | Assessment, TR-1 and TR-2 status, derived standing, reference resume link |
| `academy_records` | person in the Academy pool | UID, YOG, old DSA offline bucket, DSA competency offline result, previous placement, preference, active pool, derived standing |
| `academy_rounds` | person × bucket × round | Bucket A/B/C TR-1 and TR-2 score, status and cleared flag (Bucket C has no TR-2, enforced by a check) |
| `academy_competency` | person × subject | Frontend / DSA / Software / Backend: score, verdict band, clearance, level L1–L5 (0 = below L1) |
| `sync_runs` | sync | Product, sheet or CSV, status, counts (read / new / updated / unchanged / skipped), the first 200 row issues, error, who triggered it |
| `assessments` | assessment | The marks catalogue: label, product, usual maximum (migration 004) |
| `assessment_scores` | person × export × attempt | ONE final score per assessment attempt: score, maximum, date, the sheet's verdict, passed, recording link (migration 005); an export (`source_key`, e.g. `dsa_offline@2026-10-25`) is replaced as a whole on re-import |
| `candidate_profiles` | person | Year of graduation, college, degree, department, and the rank of the source that wrote them |
| `score_imports` | marks import | Export, sheet or CSV, status, counts (read / new / updated / unchanged / removed / skipped / people added), row issues, error |
| `assessed_people` (view) | person the assessments know | Job eligibility (`eligible`, `job_eligibility`: Eligible = in the eligible pool with an eligible standing), pool standing, Academy pool, year / college, score counts (migration 005) |
| `schema_migrations` | applied migration | Version, checksum, time |
| `candidate_standing` (materialized view) | person | Best standing across products, plus every product's standing as JSON |
| `automation.jobs` / `job_requests` / `job_events` / `job_candidates` | sheet-automation run / trigger / event / candidate | Durable jobs with a lease and a step checkpoint, idempotent triggers, the event log, per-candidate checkpoints (migration 003; [`automation.md`](./automation.md)) |
| `automation.screening_runs` | Domain shortlisting run (web or automation) | The screening history (migration 027): company, role, batch, requirement, domain / must-haves / remarks / company learning, settings (incl. the ranking policy), who ran it, counts, tokens and cost split input / output, time, code version, inputs hash; one row per `run_key` (re-recording updates it) |
| `automation.screening_results` | run × candidate | Phone / user id only (never names or resumes): status, rank, rank score, domain fit (and before any cap), GitHub, must-haves, shortlisted, reason, model, tokens / cost / time; written only when something changed |
| `automation.screening_outcomes` | screened candidate | Was it sent, did it pass the company's first filter, the company's decision and furthest stage, from the earlier batches' tabs or the company sheets; never downgraded to "shared" |
| `automation.screening_evaluation` (view) | result | Results joined to runs and outcomes for the accuracy metrics (`src/lib/screening-evals.ts`) |

**Derived standing** is computed by the tested rules in `src/lib/pool/standing.ts` when a record is
written. It has four columns: `tier` (1 = TR-2 cleared or top level, 2 = TR-1 cleared, 3 = assessment
cleared, 4 = assessed but not eligible), `stage_label`, `internal_score` (a 0–100 tie-break inside a tier)
and `eligible`. Storing it means every reader agrees on it. `RULES_VERSION` is part of each row's hash,
so changing a rule re-derives every standing on the next sync.

### 3.2 Identity: phone first, then user id

- People are found by **phone number** (normalised to 10 digits) first, then by **user id**. Both columns
  are `UNIQUE`, and every lookup uses one of them.
- The primary key is a **surrogate `bigint` id**, not the phone. Three reasons:
  - 150 Edge 1.0 rows have no phone.
  - A corrected phone number shouldn't cascade through every child table.
  - The other tables reference a small fixed-width key.
- The sync matches a sheet row by phone, then by user id. It fills a missing phone or user id on an
  existing person. If a row's phone and user id belong to two different people, the row is matched by
  phone and the conflict is logged in `sync_runs.issues`.
- Inside one sheet, two rows for the same person are merged, and the stronger standing is kept.

### 3.3 Indexes: only where reads need them

| Index | Serves |
|---|---|
| `candidates(phone)` unique, `candidates(user_id)` unique | Identity resolution during sync (`= any($1)`) |
| `candidate_standing(candidate_id)` unique | Required by `REFRESH … CONCURRENTLY` |
| `candidate_standing(phone)`, `candidate_standing(user_id)`, both partial `where … is not null` | Domain shortlisting's batch lookup. The planner combines them with a BitmapOr |
| `sync_runs(product, started_at desc)` | The latest run per product, and the sync history |
| Primary keys of the record and child tables | Upserts and joins by `candidate_id` |
| `assessment_scores (candidate_id, source_key, attempt)` primary key | The lookup's marks by candidate id (the leading column) and the import's upsert |

Nothing else is indexed. The marks tables follow the same rule: an import reads its own export's rows
and the college / year filter scans `candidate_profiles` — a few thousand rows each, about a millisecond
as a sequential scan. The product tables hold thousands of rows and are read whole for the dashboard
aggregates, so more indexes would only slow the writes. Phone columns are `text` with a
`CHECK (phone ~ '^[0-9]{10}$')` (migration 002) so that `phone = any($1::text[])` uses the index without
a cast.

### 3.4 Optimisations

- **Change detection.** Each record carries a SHA-1 `row_hash` of its source fields and the rules
  version. An upsert writes only when the hash changed (`ON CONFLICT … DO UPDATE … WHERE row_hash IS
  DISTINCT FROM excluded.row_hash`). Re-syncing an unchanged sheet writes nothing except a "last seen"
  time.
- **Bulk statements.** Identity resolution, inserts, upserts and child-table rewrites each run as one
  statement over arrays (`unnest($1::text[], …)`). That is a handful of round trips per product, not one
  per row. `xmax = 0` in `RETURNING` separates inserts from updates.
- **One transaction per product sync**, under a transaction-scoped advisory lock, so two syncs never
  interleave. Child rows are replaced only for records that changed.
- **Materialized view** for "best standing per person". It is refreshed `CONCURRENTLY` after each sync,
  so reads never block. Lookups for a whole sheet are one indexed query.
- **Dashboard reads** are about ten small aggregate queries run in parallel.
- **Connection model.** The app uses Supabase's transaction pooler (port 6543) with a small pool (5 per
  server process). Statements are unnamed (no prepared-statement state). `statement_timeout` is 60 s.
  Migrations and admin work use the session pooler (`DIRECT_URL`, port 5432).
- **Missing rows are kept.** A row missing from a later sheet or CSV is not deleted, so a CSV holding only
  new rows is safe. `last_seen_at` shows when each record was last present (to the day: an unchanged
  record's stamp is refreshed at most once a day).

### 3.5 Security

- The tables live in their own schema, `placement`. Supabase's Data API only exposes `public`, so the
  anon / authenticated keys can't reach them. Schema usage is also revoked from `anon`, `authenticated`
  and `public`.
- **Row Level Security** is enabled on every table with no policies (deny by default), in case the
  schema is ever exposed.
- Only the server connects, as the database owner, over TLS. Credentials live in environment variables,
  never in code. The browser reaches the pool only through `/api/pool/*`.
- Phone numbers and names are personal data. Before deploying, the whole app must sit behind sign-in
  (section 7.2).

### 3.6 Migrations

Versioned SQL lives in `db/migrations/NNN_name.sql`. `npm run db:migrate` applies the pending files in
order, each in its own transaction under an advisory lock, and records a checksum.
`npm run db:status` lists applied and pending files. An applied file must never change; the tool
refuses to run if one does. Every change is a new numbered file.

| Migration | Does |
|---|---|
| `001_eligible_pool.sql` | Schema, enums, tables, view, indexes, RLS |
| `002_phone_text_and_rls.sql` | Phone columns `char(10)` → `text` (index-friendly lookups); RLS on `schema_migrations` |
| `003_automation.sql` | Schema `automation`: durable jobs for the sheet automation ([`automation.md`](./automation.md)) |
| `004_assessment_scores.sql` | Assessment marks and profiles: `assessments`, `assessment_scores`, `candidate_profiles`, `score_imports` (RLS on all four) |
| `005_recordings_and_eligibility.sql` | `assessment_scores.recording_url` (http/https, ≤ 500 chars); the view `assessed_people` with the job-eligibility tag (`security_invoker`) |

### 3.7 Performance (server and mobile API)

- **No query per item.** Request paths and jobs read and write sets: `= any($1::text[])`, `unnest(…)`
  and `jsonb_to_recordset(…)` instead of a statement per row. Examples: the tentative-start import
  (one read of the requirements and the stored dates, one upsert, one audit insert for up to 5,000
  rows), the roster save, a candidate's history lines, push clean-up of dead devices, recording
  reminders, meeting artifact checks, applied-alert claims and the automation's "not inspected" notes.
  Calls to rate-limited outside services (FCM, Google, GitHub, Gemini) stay one per item; their
  database writes are batched where that is simple.
- **Indexes only where the planner uses them** (EXPLAIN in a read-only transaction, row counts from
  `pg_stat_user_tables`, calls from `pg_stat_statements`). `029_performance_indexes.sql` adds the
  inbox index `notifications (user_email, id desc) where title is not null` and lists what was checked
  and left out, with why.
- **Small in-memory caches** (`src/lib/ttl-cache.ts`: per name on `globalThis`, at most `max` keys,
  every entry expires, one load shared by callers asking at the same time, failures not kept, cleared
  at once by this server's own writes). Each process has its own; a change made elsewhere (SQL by
  hand, a CLI script) shows within the TTL.

  | Data | TTL | Dropped at once by |
  |---|---|---|
  | Roster (`app.users`), also the per-request sign-in check | 60 s | roster save, bootstrap admin |
  | CRP requirements (`app.crp_requirements`) | 60 s | the hourly master sync |
  | Eligible-pool dashboard counts (`poolSummary`) | 60 s | a pool sync's start and end |
  | Companies, pool people, user settings / admin copies | as before | their own writes |

  Never cached in memory: per-person answers, candidates' data, and the latest app release (published
  by a separate script, so a stale copy could contradict the update push).
- **HTTP revalidation** (`src/lib/mobile/http-cache.ts`, `docs/mobile-api.yaml` "Caching"). Every
  mobile answer has Cache-Control, `private, no-store` by default (set by `withUser` / `publicRoute`).
  The busy GET endpoints add a strong ETag and answer 304 to a matching If-None-Match, after the access
  check: `private, no-cache` for team data, `private, no-store` where candidates are named.
- **Images.** The web UI has none (no `<img>`, `next/image`, CSS `url(…)` or files in `public/`); the
  Next.js image optimizer stays off (`images.unoptimized`).
- `npm test -- perf` covers the cache, the ETag / 304 rules, the no-store default, the access check
  before a 304 and the batched start-import plan.

## 4. Keeping the pool current

```mermaid
sequenceDiagram
  participant U as Dashboard / Eligible pool
  participant API as /api/pool/sync · /api/pool/upload
  participant S as lib/pool/sync.ts
  participant GS as Google Sheets
  participant DB as Postgres
  U->>API: Refetch (one product at a time) or upload a CSV
  API->>S: syncPool(product, sheet | csv)
  S->>DB: insert sync_runs (running)
  S->>GS: read the tab (and Edge 2.0's PII tab for reference resume links)
  S->>S: parse by column name → records → standing + row_hash
  S->>DB: BEGIN · advisory lock · resolve people · bulk upsert changed rows · COMMIT
  S->>DB: REFRESH MATERIALIZED VIEW CONCURRENTLY candidate_standing
  S->>DB: update sync_runs (counts, issues) — or failed + error
  API-->>U: new · updated · unchanged · skipped · row issues
```

- **Sources**, overridable with `POOL_<PRODUCT>_SHEET` and `POOL_<PRODUCT>_TAB`:

  | Product | Sheet tab | Notes |
  |---|---|---|
  | Edge 2.0 | "Assessment Cleared- 2027 Pool" | Reference resume links from "All Assessment Cleared PII DATA - 2027" |
  | Edge 1.0 | "Sheet2" | |
  | Academy | "> 8LPA Assessed Pool" | The phone column may be "Number" or "StudentNumber" |

- **Columns are found by header name**, so column order and extra columns don't matter. A missing
  required column fails the sync with its name.
- **CSV upload:**
  - The product is detected from the headers. A file that names another product's columns is refused.
  - The same parser and upsert as a refetch are used.
- **Ways to refresh:**
  - "Refetch eligible pool" on the dashboard or the Eligible pool screen.
  - CSV upload on the Eligible pool screen.
  - `npm run pool:sync` (all products, or one with `--csv=file`) for a scheduler.
- **Reference resume links stay reference only.** Domain shortlisting always screens the resume in the
  sheet being shortlisted.
- **Assessment marks** are imported separately — CSV exports on the Eligible pool screen (or
  `npm run scores:import`), and the readable tabs by refetch. Each export replaces only its own scores.
  Everyone assessed keeps their marks; who is eligible for job opportunities follows the pool (the
  view `assessed_people`); see [`assessment-scores.md`](./assessment-scores.md).

### 4.1 Application facts come from HubSpot (1.20.0)

Every application fact the mobile app shows comes from HubSpot, read with GET only
(`src/lib/hubspot/client.ts` holds the key and allows only three read paths):

- **The hourly run** (`src/lib/hubspot/applications.ts`, plan in `applications-plan.ts`). Single-flight,
  in the background, paced at 4 requests a second and stopped after 9 minutes.
  - **Listing.** It lists the "User Job Application Deal" associations of each CRPs requirement's Jobs
    Pipeline deal into `app.hubspot_applications`, and records each listing in `app.hubspot_job_scans`.
  - **Schedule.** This CRP month's deals and open deals are listed every hour, last month's daily, and
    older deals once (the candidate's history).
  - **Reading.** It reads each new application deal once, this and last month's first. Only the user id,
    job id, stage and date are kept; the phone and email are used to match the Academy pool and are
    never stored.
  - **Stage refresh.** The pool's applications on this and last month's deals are read again daily, so
    their stage stays current.
  - **Writes.** They are batched: one statement per 10 deals listed and per 50 deals read.
- **Readers:**
  - Actively applying: `pool/applying.ts` and the pure rule in `applying-model.ts`. A company counts
    only when its deal was listed without an error and has at least one application. Some jobs'
    applications aren't tracked in HubSpot (11 of 77 listed deals had none on 2026-12-10).
  - A candidate's applications: `applicationsOf`, one per job deal, with HubSpot's stage.
  - The funnel's Applied stage (`funnel.ts` and `funnel-service.ts`). Academy assessed = the pool's
    applicants; everyone else counts as External.
  - The pool card's "Applied to N" (`service.ts` `shareSummary`, via `appliedCompaniesByUid`): the
    companies applied to in HubSpot and not shared with.
  - Companies (`companies-model.ts` `buildCompanies`, fed by `poolApplications`): a HubSpot
    application on the drive's job deal is an "applied" candidate (`counts.applied`), unless the
    company sheet has a row with a round for them. An applications-tab row with no round is no longer
    read as an application anywhere.
  - Also: suggestions, WhatsApp groups, feedback documents, and the `pool_applied` alerts. These alerts
    are the only "applied" push: the shares sync no longer sends `pool_shared` for a new
    applications-tab row (round changes there still send `pool_status`).
- **The internal sheets** (`applications-sync.ts`) are still read, only for the resume each candidate
  applied with (`job_applications.resume_url`). HubSpot doesn't have it.

## 5. Standing rules and the shortlist order

| Stage (tier) | Edge 2.0 | Edge 1.0 | Academy (everyone eligible) |
|---|---|---|---|
| 1 · TR-2 cleared / top level | TR-2 Strong or Medium hire in any track, or in the combined interview (Low hire = not cleared) | TR-2 shortlisted | Bucket A TR-2 cleared, or L3–L5 in any competency interview |
| 2 · TR-1 cleared | DSA interview "Shortlisted", or a TR-2 taken / booked while TR-1 isn't on record as not cleared | TR-1 Strong / Medium hire | TR-1 cleared in Bucket A, B or C (or Bucket B TR-2) |
| 3 · Assessment cleared | DSA offline assessment cleared (everyone in the pool) | Assessment selected | Old DSA offline bucket, or a competency exam |
| 4 · not eligible | — | Assessment not selected | — |

**Edge 2.0 stage (rules v2, 2026-11-20).** The stage is the higher of the sheet's stage column and what
the interview results prove. The stage column is found by name ("Candidate Stage", "FINAL STAGE",
"Stage") or, when its header is blank, by its values ("TR2 CLEARED" / "TR1 CLEARED" / "ASSESSMENT
CLEARED"). A tab without one (the newer exports) is staged from the results alone. The drive's
`currentStage` (dsa_interview, resume_based_interview, combined_interview) says where the candidate
is, not what they cleared, so it is kept apart (`drive_stage`) and never read as the stage. The DSA
interview's "Not Shortlisted" counts as *not cleared* only once the candidate interviewed (an attempt,
scores, or a TR-1 AI interview result); before that it reads *TR-1 not taken yet*. On the 2027 pool
this reproduces the sheet's own stage column on every row (251 TR-2, 225 TR-1, 1,951 assessment).

**Internal Standing** (Domain shortlisting CSVs, Standing lookup): the best standing on the first
line, then every assessment result behind it, one `•` line each — assessment scores with their
maxima, TR-1 (DSA interview + AI interview scores), every TR-2 track (cleared, not cleared, booked),
the combined interview, a closed journey — then the person's other products the same way
(`src/lib/pool/details.ts`, built from the stored records by `/api/pool/lookup`).

Domain shortlisting looks up every row of the sheet first: by the phone column, then the user id column.
It then reads every resume, compares the people side by side (`lib/domain-compare.ts`: groups of 8, two or more
readings each, one scale, a final round for the strongest) and puts each in a group: strong (75+), good (62+),
possible, or not for the role (under 45). Everyone strong or good is shortlisted; there is no top N since 17 Dec
2026. `lib/domain-coverage.ts` says after each run whether anything could hide a strong person. Within a group the
order follows one of two policies (the Domain panel's "Put internally assessed candidates first"):

- **Best résumé first** (web default since 2026-12-06): one bar (domain fit 55) and one order for
  everyone, by the rank score; internal standing is shown and only breaks exact ties. In the 6 Dec
  2026 review of 47 jobs, internal standing did not predict which profiles companies advanced; a
  relevant internship, relevant projects and must-haves shown in work did.
- **Assessed first** (toggle; the sheet automation uses it):
  1. **Assessed**: domain fit 55+, ordered by stage, then score.
  2. **External**: domain fit 55+, ordered by score.

  The **evidence floor** (2026-12-06, fix 3) retired "assessed + average resume (40–54)": companies
  passed those sends at chance, so assessed people need fit 55 like everyone and internal-first only
  orders (`ASSESSED_MIN_DOMAIN_SCORE = MIN_DOMAIN_SCORE`).

**One model per run** (web, fix 7): after the main pass, candidates a fallback model scored with fit 45+
are re-scored with the run's main model (at most 40; `lib/domain-model-pin.ts`), and identical inputs
reuse the stored judgement, so a re-run gives the same scores. Web and automation both do
this only when the side-by-side comparison could not run.

**Final-list check** (`lib/domain-crosscheck.ts`): the team's picks against the run — clear swaps (a pick
dropped by a gate or under the bar while a left-out candidate with fit 80+ cleared every gate) and the
share of picks among the run's first N, N = the number of picks (target ≥ 70%).

Either way it applies the gates the run sets (mandatory skills, experience, DSA, commits, presentation)
to everyone, and treats a person who can't be found, or is tier 4, as external. The rank score adds a
**work-evidence bonus**: +6 for a relevant internship / job with a quoted proof from it, +3 for two or
more quoted project proofs (`evidenceBonus` in `lib/domain-scoring.ts`).

Every run is recorded in the screening history (`lib/screening-ledger.ts`, best effort, ≤ 10 s). The
company's decisions come in from the earlier batches' tabs (when a next batch is screened with
"Earlier batches" on) and from the hourly company-sheet sync; the Domain page's "Screening accuracy"
shows pass rate, ranking AUC, agreement with what was sent, calibration, fallback share and cost.

If the database can't be reached, the run goes on with everyone treated as external, and the results say
so.

**Domain fit is judged only from projects, experience, certifications and achievements:**

- `lib/resume-sections.ts` takes out the Skills list, the profile summary / objective, coursework,
  interests and languages before the model reads the resume (when the headings can be trusted).
- The same evidence-only text is what core skills, mandatory skills and claimed technologies are checked
  against.
- A fit that rests only on the Skills or Summary sections is capped at 35.
- A must-have counts only when it is used in a project, internship or job: the model is told so, and
  `workText()` checks it again (a must-have found only outside those sections overrules "meets").

**Deep project review** (`lib/domain-project-review.ts`, `/api/domain/review`):

- Who: the strongest candidates who can still be shortlisted (at most 60).
- What: their top one or two domain repositories are downloaded, and a dossier is built (file tree,
  manifests, README, then source in architectural order, 60k characters).
- The model judges relevance, completeness and depth, and lists the features and requirements the code
  proves.
- Every feature must cite files that exist in the repo, or it is dropped.
- The review weighs 60% of the GitHub score in the rank. Reviews are cached for 24 h per repository and
  requirements.

## 6. API surface (server)

| Route | Method | Does |
|---|---|---|
| `/api/pool/summary` | GET | Counts per product and stage, tracks, buckets, levels, sources, recent syncs |
| `/api/pool/sync` | POST `{product}` | Refetch one product from its sheet |
| `/api/pool/upload` | POST multipart `file`, `product` | Upsert a CSV export (`auto` detects the product) |
| `/api/pool/lookup` | POST `{people:[{phone,userId}], include?}` | Standings for up to 20,000 people (phone first, then user id); always returns the people with marks outside the pool (`assessed`); `include` adds products' records per candidate id (`"edge2"`, `"edge1"`, `"academy"`), final marks with verdict / date / recording (`"scores"`) and year / college (`"profile"`) (Standing lookup) |
| `/api/pool/find` | POST `{colleges?, yogs?, assessment?, minScore?, eligibility?}` | Everyone assessed by college (contains, any), year of graduation, minimum marks and job eligibility — the lookup's Find mode |
| `/api/pool/scores` | GET | Marks, eligible people and recordings per assessment, people with marks (eligible / not), colleges and years, readable tabs, recent imports |
| `/api/pool/scores/upload` | POST multipart `file`, `examDate?`, `allowShrink?` | Import one assessment CSV (kind read from its headers); 409 when it would remove many stored scores |
| `/api/pool/scores/sync` | POST `{sheet, allowShrink?}` | Refetch one readable assessment tab |
| `/api/automation/jobs` | POST / GET | Sheet automation: queue a control row's run (Bearer `AUTOMATION_TOKEN`), list recent jobs |
| `/api/automation/jobs/<id>` | GET | One job: status, step, progress, result, `?events=1` for its log |
| `/api/health` | GET | Liveness, the only route open without sign-in; `?db=1` adds a `select 1` shared for 30 s |
| `/api/status` | GET | Readiness behind sign-in: database, pool refetch times, configured integrations (counts / yes-no), `?pdf=1` test render |
| `/api/domain/review` | POST | Deep review of one candidate's top domain repos |
| `/api/domain/batches/outcomes` | POST `{company, people[]}` | The company's decisions on earlier batches → the screening history (matched by user id, then phone; no names) |
| `/api/evals/screening` | GET `?days=90` | Screening accuracy from the screening history (aggregates only); `{ready:false}` until migration 027 |

The other routes are listed in the README; the Android app's routes (`/api/mobile/v1`) are specified
in [`mobile-api.yaml`](./mobile-api.yaml).

**Company funnel** (`GET /api/mobile/v1/pool/companies/{companyId}/funnel`, migration 028). The hourly
shares sync counts every row of each company sheet's candidate tabs and each internal sheet's
applicants, by source (Academy assessed / non-assessed, Edge 2.0 / 1.0, External) and round, and
replaces the sheet's rows in `app.drive_funnels` and `app.job_applicant_counts`. Only counts are
stored, never names, phones or emails. The rules are in `src/lib/mobile/pool/funnel.ts` (pure,
`scripts/company-funnel-selftest.ts`); storage in `funnel-store.ts`, which does nothing until
migration 028 is applied; the endpoint answers 503 `not_ready` until then.

## 7. Deployment

### 7.1 Where to run it

**Today:** a Docker web service on Render (free plan, Singapore), built from `main` with the repository's
`Dockerfile`. The operating guide is [`deployment.md`](./deployment.md).

The app needs a **long-running Node.js server**:

- Puppeteer starts Chromium for PDF reports.
- Single requests can take minutes (assignment review, project review).
- A disk is used for the cache.

Suitable hosts are a container platform (Render, Railway, Fly.io, Google Cloud Run with a long request
timeout and min instances 1, AWS App Runner / ECS) or a VM. Vercel-style serverless functions don't fit
the PDF and long-request work.

```
npm ci
npm run build
npm run db:migrate        # release step; uses DIRECT_URL
npm start                 # PORT from the host
```

The Supabase project should be in or near the host's region (it is `ap-northeast-2` today). Choose a
host region close to it; each pool query is a round trip.

### 7.2 Sign-in is required before exposure

The app has no user accounts of its own. It holds candidate PII and can write to the database, so
**never expose it without sign-in**. Options, strongest first:

1. A sign-in in front of the host: Cloudflare Access, Google IAP, Vercel / Render protection, or an SSO
   proxy limited to the NxtWave Google Workspace.
2. The built-in HTTP Basic sign-in. Set `APP_BASIC_AUTH=user:long-random-password` and every page and
   API route asks for it (`src/middleware.ts`). It only works over HTTPS.

### 7.3 Environment

Everything in `.env.local.example` is set as host environment variables (never commit `.env.local`).
These matter for deployment:

| Variable | Why |
|---|---|
| `DATABASE_URL` | Transaction pooler (6543) for the app |
| `DIRECT_URL` | Session pooler (5432) for migrations |
| `APP_BASIC_AUTH` | Built-in sign-in, if no host-level sign-in is used |
| `AUTOMATION_TOKEN`, `AUTOMATION_WORKER=on`, `AUTOMATION_SPREADSHEET_IDS` | The sheet automation's API secret, its background worker, and the sheets allowed to start jobs |
| `POOL_EDGE2_SHEET` / `_TAB` (and `EDGE1`, `ACADEMY`), `SCORES_INTERVIEWS_SHEET`, `SCORES_OLD_OFFLINE_SHEET` | Only if a pool or assessment sheet moves |
| `GITHUB_CACHE_DIR` | A persistent volume path if the host's disk is ephemeral (otherwise the cache just starts empty after a deploy) |
| Google service account, model keys, `GITHUB_TOKEN` | As for local runs |

### 7.4 Operations

- **Backups.** Supabase takes daily backups (point-in-time recovery on paid plans). The sheets remain the
  upstream source, so the pool can always be rebuilt with a refetch.
- **Scheduled refresh** (optional). A daily `npm run pool:sync` from the host's scheduler, or the
  dashboard button.
- **Audit.** Every sync is a row in `placement.sync_runs`, with its counts and the first 200 row issues.
- **Rule change.** Edit `lib/pool/standing.ts`, bump `RULES_VERSION`, update `scripts/pool-selftest.ts`,
  then refetch: every record's standing is re-derived.
- **Schema change.** Add `db/migrations/00N_*.sql` and run `npm run db:migrate`. Never edit an applied
  file.
- **Password rotation.** Change it in Supabase, update both URLs in the host's environment, and redeploy.
  Repeated failed logins can briefly lock the pooler, so update the URLs before retrying.
- **Scale.**
  - Today the pool is about 4.7k people and a full refetch takes seconds.
  - At 100k+ people the design still holds: indexed lookups, and the view refresh is linear in rows.
  - Revisit the `max: 5` pool size when running several server instances.
  - Supabase's pooler caps total connections per plan.

### 7.5 Self-tests and CI

`npm test` runs every `scripts/*-selftest.ts` (each in its own process, a few at a time, 180 s limit each) and
fails when any fails. They test pure logic on made-up data: no secret, database or network is needed. CI
(`.github/workflows/ci.yml`) runs `npm ci`, the typecheck, `npm test` and the production build on every push
and pull request to `main`, on the Docker image's Node version. Run one test alone with `npm test -- pool`.

```
npm test                                      # all of them (38, about 45 s)
npx tsx scripts/pool-selftest.ts              # sheets → records, standing rules, CSV detection, matching, priority, gates, review grounding
npx tsx scripts/screening-ledger-selftest.ts  # screening history rows / totals, company decisions, accuracy metrics, evidence bonus, ranking policy
npx tsx scripts/golden-eval-selftest.ts       # eval statistics (AUC vs brute force), the regression gate, the production ranking
```

### 7.6 Screening regression gate (golden set)

Any change to the screening prompt, the model or the ranking is run against a frozen, labelled set
before it ships: `npm run eval:golden -- --label "what changed"`.

- **The set** (golden-v1, 2026-12-07): 198 résumés from 20 November jobs, 6 sent and 4 not sent per job.
  - Labels: the company's decision (58 advanced, 62 not) and a reference read (fit 1–5; every must-have shown in work).
  - It holds real résumés, so it lives outside this public repo, in `Downloads/psm-evals/golden`.
  - The builder is `psm-evals/scripts/10_golden.py`, and `--check` verifies every file's checksum.
- **The run** calls the production pipeline: `screenDomainCandidate`, then `rankCandidates`
  (`src/lib/domain-ranking.ts`, the same function `buildDomainReport` uses).
  - Every résumé is scored by one pinned model: the judge chain's first, or `--chain`.
  - It is hermetic: the database URLs are dropped, so nothing is cached, recorded or metered.
  - `--resume <run>` finishes a run that hit a model's rate limit, without paying twice.
- **The gate** is `src/lib/evals/golden-metrics.ts`, with thresholds in `evals/golden-thresholds.json`. Metrics:
  - AUC vs reference fit ≥ 4 and vs company advance, both within job;
  - Spearman ρ;
  - κ of "meets mandatory";
  - shortlist precision and recall, and the share of weak picks;
  - failure rate, fallback share, cost and time per résumé;
  - calibration, which must be monotonic.

  A metric fails in either case:
  - it breaks its absolute limit;
  - it is worse than the accepted baseline by more than its tolerance, and the paired bootstrap's 90% interval (seeded, so it is reproducible) puts the whole change on the bad side.

  A run that passes can become the baseline (`--accept`, or `--accept-stored <run>` after review).
- **Baseline** (2026-12-07, gemini-2.5-flash, 198/198): AUC vs fit ≥ 4 0.82, AUC vs company 0.71, ρ 0.68,
  κ mandatory 0.33, precision 0.72, recall 0.55, weak picks 4%, $0.001 and 1.6 s per résumé, calibration
  2.3 → 3.0 → 3.7 → 4.0 mean fit across the 0–54 / 55–69 / 70–84 / 85–100 bands.
- **Noise:** an unchanged re-run passes the gate. Scores agree closely: test-retest ρ 0.94, mean change 4 points.
  - But between two identical runs, 15% of shortlist verdicts and 21% of "meets mandatory" verdicts flip.
  - The cause: the judge ran at temperature 0.15.
- **Fix: temperature 0 and a fixed seed for the domain judge** (DOMAIN_SEED, part of the judgement cache key). It went through the gate:
  - Two identical runs now agree completely: ρ 1.0 and 0 flips over 189 résumés.
  - The complete run (198/198) passes against the baseline. Against the old settings:
    - AUC vs fit ≥ 4: 0.83 (was 0.82);
    - ρ: 0.71 (was 0.68);
    - κ mandatory: 0.38 (was 0.33);
    - precision: 0.77 (was 0.72);
    - recall: 0.59 (was 0.55).
  - AUC vs company is 0.67 (was 0.71): within tolerance and not significant with 120 decisions, but watch it as live decisions come in.
  - This run is the accepted baseline.
- `--compare <a> <b>` also prints stability: score ρ, mean change, and the shortlist / mandatory flip counts.

## 8. Known limits

- **Rows aren't deleted.** A person dropped from a sheet stays in the pool. `last_seen_at` shows it, and
  deletions are a manual SQL step.
- **Combined-interview clears.** Edge 2.0 TR-2 clears from a combined interview (101 on 2026-11-20)
  have no track. They rank as TR-2 cleared, labelled "Combined interview Strong / Medium hire".
- **Untrusted section layouts.** When a resume's headings can't be trusted (side-by-side columns read row
  by row), only labelled "Skills:" lines are removed. The model's rule still applies.
- **HubSpot application matching.** An application is matched to the Academy pool when it is first
  read. Someone who joins the pool later isn't matched to their earlier applications, because nothing
  about non-pool applicants is kept. Applications that leave a job deal's association list are not
  removed.
- **Project review cost.** It needs one model call per reviewed repository, and the free model tiers
  have small daily quotas. That is why it is capped to the strongest candidates and cached.
