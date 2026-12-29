# Sheet-triggered shortlisting automation

Type `start` in a row of the coordination sheet and the app runs the whole Domain shortlisting for that row on its own:

1. It reads the candidate tabs the row names.
2. It screens every resume, matching each candidate to the internal assessments.
3. It checks GitHub and DSA as asked.
4. It validates the result.
5. It writes the shortlist to a `psm_final_shortlisted_<date>` tab.

Nobody has to open the app.

## What you add to the sheet

The coordination sheet is "Edge Team PC || PSM Task Coordination", tab **Profile Shortlisting - New**. The setup script adds these columns at the end of the header row (today AK to AR). Columns are found by their header text, so they can move:

| Column | Who fills it | What it holds |
|---|---|---|
| **Subsheets** | You | The tabs to screen in the Internal Sheets spreadsheet, separated by commas (e.g. `Edge Applied, Academy Applied`). Blank: the standard applicant tabs that exist. |
| **Screening Instructions** | You | What to screen / Focus (plain text role criteria, e.g. "Flutter developers who shipped apps; Firebase is a must") |
| **Github** | You (dropdown) | `Domain-fit candidates (with review)`, `Domain-fit candidates (no review)`, `All candidates (with review)`, `All candidates (no review)`, or `Off` |
| **DSA** | You (dropdown / text) | `Off`, `Yes`, `300+ solved`, `500+ solved`, `CF 1400 / 300 solved`, `LC 1600` (or custom cutoffs) |
| **Experience in Screening Domain** | You (dropdown) | `Not required`, `Required`, `1+ years`, `2+ years` |
| **Trigger** | You (dropdown) | `start` runs the automation for this row. `stop` halts screening and delivers whatever candidates have been screened so far (a job still queued is cancelled). |
| **Automation Status** | The app | `PENDING`, `PROCESSING`, `COMPLETED`, `AWAITING_REVIEW` or `FAILED` |
| **Automation Details** | The app | Progress, then a clickable link to the delivered `psm_final_shortlisted_<date>` tab |

The app also reads two columns that every row already has:
- **Internal Sheets**: the link to the candidates' spreadsheet.
- **No. of Profiles Required**: noted in the log. It is not a limit: everyone strong or good for the role is shortlisted.

No other column is read or changed.

**The dropdown columns always win.** A filled Subsheets, Github, DSA or Experience cell applies even when the instructions text mentions GitHub, DSA or experience in passing. Leave a cell blank to fall back to what the text says (below), then to the defaults.

**If the server can't take a request** (it answers with an error), the row stays `PENDING` and Automation Details shows the server's reason, e.g. `HTTP 503: The automation isn't configured on this server (AUTOMATION_TOKEN)`. The sheet retries every 5 minutes with the same request id, so fixing the server is enough — no need to type start again.

### Screening Instructions

Put one item per line. Labels are optional; the app recognises the items either way.

```
Subsheets: Edge Applied, Academy Applied
Focus: Flutter developers who built and shipped mobile apps with Flutter / Dart; Firebase or REST APIs a must
GitHub: (domain-fit candidates)
DSA: yes
```

| Item | How to write it | If you leave it out |
|---|---|---|
| **Subsheets** | Tab names in the Internal Sheets spreadsheet, separated by commas. Case and spaces don't matter. Quote a name that contains a comma: `'Batch 2, late'`. | The Subsheets column; if that is blank too, whichever of Edge Applied, Academy Applied, External Applied and All Applied exist |
| **Focus** | What a good candidate looks like for this company, in your own words. Write must-haves as "Must have: …" separated by `;`. Write alternatives with "or": "Node.js or Golang" is met by either. Leave out the company's product or industry (gaming, fintech …): candidates are judged on technology, not on their projects' subject. The model turns it into the domain brief and the must-have skills, keeping only must-haves that your text actually states. | Required |
| **GitHub** | `(domain-fit candidates)` inspects only candidates whose resume fits. `(all candidates)` inspects everyone with a GitHub link. `no` skips GitHub. Add `no review` to skip the code review of the top projects. | Domain-fit candidates, with code review |
| **DSA** | `yes`, `no`, or minimums such as `CF 1400 or CC 1600, 300 solved, 10 contests, DSA score 50` | Off |
| **Top** | `Top: 10` | Not used since 17 Dec 2026. The line is still read, so it never becomes part of the focus |
| **Sheet** | `Sheet: <link>`, to use another spreadsheet instead of the row's Internal Sheets | The row's Internal Sheets link |

The one-line form also works:

```
Edge Applied, Academy Applied -> MERN developers with deployed full-stack apps -> GitHub (all candidates) -> DSA: yes
```

**Internal assessments are always included.** Every candidate is matched to the eligible pool (Edge 2.0, Edge 1.0, Academy) by phone number first, then user id. Their stage, scores and verdicts come from there, and assessed candidates are ranked first. Nothing about them needs to go in the instructions. A candidate who isn't in the pool counts as external, never as having passed.

### Running it

- **To start:** type `start` in the row's Trigger cell. The status goes to `PENDING`, then `PROCESSING` with progress, then the result.
- **To run the row again later:** type `start` again. If the earlier run `FAILED` and the instructions haven't changed, it continues where it stopped, without screening everyone again.
- **While a row is running,** another `start` on it is ignored.
- **Several rows at once** work: they queue and run one after another.

### What you get

The result goes to the candidates' spreadsheet, in a tab named **`psm_final_shortlisted_<YYYY-MM-DD>`**. The date is the day the job started, in India time.

**The complete screening, best first.** Every candidate the job read is in the tab, in this order:
1. **The shortlist**: Status `Shortlisted`. Everyone strong or good for the role, however many there are. The **Group** column says which.
2. **Possible** candidates: they cleared every requirement but came out below "good" next to the rest. They have a rank and a reason.
3. Candidates left out, with the reason, such as a missing must-have or a domain fit below the bar.
4. Rows that couldn't be screened, such as a resume that isn't shared or a file that isn't a resume.

**One delivery, after the whole pool is compared.** Every resume is read, then everyone is compared side by side on one scale (`src/lib/domain-compare.ts`), then GitHub and code are checked for whoever can be shortlisted. There is no early shortlist: until the last resume is compared, a stronger person may still turn up.

**Columns.**
- Every row starts with these columns:
  - **Job ID**;
  - **Delivered At**;
  - **Mobile Number**, the candidate's key;
  - **Rank**;
  - **Name**;
  - **Status**;
  - **Not Shortlisted Because**;
  - **Review Flags**;
  - **Source Tab**.
- The rest are Domain shortlisting's columns: domain score, resume core skills, internal standing / stage / product, GitHub and DSA (when screened), Signals, and more.
- **Mentor** comes right after Internal Standing: the candidate's mentor in the Academy assessed pool, e.g. "Asha Rao · Mentor assigned · MERN Stack" ("Asha Rao · Mentor assigned" when the pool has no tech stack), matched by phone, then UID, then email. It is blank when the candidate has no mentor or isn't in the pool, and it is read fresh at each delivery.

**Safe to re-run and to share a tab.**
- Jobs on the same day add their rows below the rows already there. Existing rows are never changed or removed.
- A candidate already written for a job, matched by mobile number, is never written again. Neither a retried delivery nor the shortlist-then-rest delivery can duplicate a row.
- When a tab from an earlier version lacks one of the leading columns, or the Mentor column, that column is inserted in place (Mentor right after Internal Standing), and the old rows simply leave it blank.

The tab's name in Automation Details is a link to it.

| Final status | Meaning |
|---|---|
| `COMPLETED` | Delivered, and nothing needs a second look |
| `AWAITING_REVIEW` | Delivered, but something needs a look; Automation Details says what. Possible reasons:<br>• a shortlisted candidate has a review flag (borderline fit, score lowered for missing evidence, GitHub account not theirs, a must-have not proven in their code, high AI-commit signal);<br>• some resumes couldn't be screened;<br>• fewer candidates than requested cleared every requirement;<br>• the model couldn't draft the criteria. |
| `FAILED` | Nothing was delivered. Automation Details says why and what to change, for example a wrong tab name or a sheet that isn't shared. |

## One-time setup in the Google Sheet

Someone with edit access to the coordination sheet does this once.

1. **Share the sheets with the app.** The service account is `<the GCP_SERVICE_ACCOUNT_CLIENT_EMAIL in .env.local>`.
   - It needs **Editor** access on the coordination sheet, to write status.
   - It also needs Editor access on each company's Internal Sheets spreadsheet, to write the shortlist tab. It already has this on most of them. A sheet it can only read fails at delivery with a message saying so.
2. **Open Extensions → Apps Script and add the script as a new file.**
   - Next to **Files**, click **+** → **Script** and name it `psm-automation`.
   - Paste in the whole of [`integrations/google-sheets/psm-automation.gs`](../integrations/google-sheets/psm-automation.gs), then save (Ctrl+S).
   - Leave the project's other files as they are. Every name in this script starts with `psm`, so it can't clash with existing scripts.
   - In a brand-new project the only file is an empty `Code.gs`; you can paste into that instead.
3. **Add two script properties** under Project Settings (gear icon) → Script properties:
   - `APP_URL`: `https://psm-placements.onrender.com`
   - `AUTOMATION_TOKEN`: the value of `AUTOMATION_TOKEN` in `.env.local` (the same value is set on Render).
4. **Run `psmAutomationSetup` once.** In the toolbar's function list, pick `psmAutomationSetup` and click Run, then allow the permissions it asks for: the spreadsheet, external requests, and triggers. It does four things:
   - adds the four columns;
   - adds a `start` drop-down to Trigger;
   - installs an on-edit trigger and a 5-minute check;
   - wakes the app.
5. **Try it on one row:** fill in Screening Instructions, then type `start`.

The script never sends candidate data. It sends only the row number and a request id; the app reads the row itself. The token lives in Script properties, not in the code. People who can edit the coordination sheet can see Script properties, so treat the token like a password. To rotate it, change it on Render and in Script properties.

## How it works

```
Sheet: "start" ──onEdit──▶ Apps Script ──wake /api/health──▶ Render (may be asleep)
                              │ POST /api/automation/jobs {row, requestId}   (Bearer token)
                              ▼
                         Postgres: automation.jobs (PENDING) ◀── idempotent per requestId
                              │
              worker (in the app, one job at a time, lease + heartbeat)
   ┌──────────┬───────────┬────────────┬────────────┬───────────┐
 Planner   Screening   Evaluation   Validation    Delivery
 tabs, focus resumes →  GitHub +     rank, flags,  psm_final_shortlisted_<date>
 → criteria  domain fit code review  verdict       + status on the row
 (checkpoint: plan) (per-candidate checkpoints)    (Job ID → no duplicates)
```

**Agents.** Each step is a separate module in `src/lib/automation/`:

| Agent | Module | What it does |
|---|---|---|
| Planner | `planner.ts` | Reads the instructions without a model (`instructions.ts`), checks the tabs and their columns, and drafts the criteria with Domain shortlisting's JD autofill |
| Screening | `screening.ts` | Reads the rows once, merges duplicates, matches internal assessments, and screens each resume |
| Evaluation | `evaluation.ts` | GitHub inspection in the requested scope, paced by GitHub's hourly limit, plus the code review of the strongest candidates |
| Validation | `validation.ts`, `delivery.ts` | Ranks with the same report builder as the screen, then applies deterministic review flags and the verdict |
| Delivery | `delivery.ts` | Writes the tab by column name and updates the row |

The **orchestrator** (`orchestrator.ts`) runs the agents in order and decides retries and the final status; agents never set the status themselves. The same scoring code as the Domain shortlisting screen does the work, so a job and a manual run judge candidates the same way.

**Reliability.**
- **Durable jobs.** A job is a database row with a step checkpoint and per-candidate checkpoints. After a restart, deploy or crash, the worker takes it up again. If the same server restarted, it does so at once on start; otherwise when its 3-minute lease expires, or when someone checks on it. Finished candidates are never screened again.
- **Idempotency.**
  - The same request id always maps to the same job.
  - Each row can have only one active job.
  - Delivery checks the Job ID column before writing.
- **Retries:**
  - Passing failures are retried, from network errors, rate limits and Google / database hiccups up to a model or GitHub outage.
  - Each resume gets up to 5 tries over about 45 minutes, while the job carries on with the others.
  - A whole job gets up to 8 takes with growing pauses (1, 2, 4 … 30 minutes).
  - Problems you must fix (a wrong tab name, a sheet not shared) fail at once with the reason.
- **Time limits:**
  - 3 minutes per resume.
  - Retries stop 12 hours after the job started; whatever is still unscreened is reported.
- **Render sleeping.**
  - The Apps Script wakes the app before sending, waiting up to 4 minutes. If the app doesn't answer in time, the row stays `PENDING` and the 5-minute check sends it later.
  - While a job runs, the app keeps itself awake.
  - The 5-minute check also asks after running jobs, which restarts an interrupted one and catches up a status whose write was lost.
- **Status writes never stop a job.** The row is found by its job id, so moved rows are fine.

**Tested** on throwaway copies (a local database and two temporary sheets):
- invalid trigger values;
- repeated and concurrent triggers;
- two jobs queued;
- both GitHub scopes;
- DSA on and off;
- internal assessments;
- duplicate people across tabs;
- resumes that aren't shared;
- a server killed mid-screening, which resumed without redoing work;
- a database outage of 75 s;
- a crash after delivery, which caused no duplicate rows;
- a wrong tab name;
- re-running a failed row, which resumed.

The self-tests are `scripts/automation-selftest.ts` (instructions, columns, flags, delivery rules, status text), `scripts/screening-perf-selftest.ts` (the parallel queue, the CPU gate, one-pass PDF reading, second-opinion picks and comparison, timing summary) and `scripts/apps-script-selftest.ts` (the real `.gs` file against a simulated sheet).

### Why it's fast on the free plan

| What | Effect |
|---|---|
| **GitHub and code review where they can change the result** | Everyone who is, or could still become, "good" is inspected, with no limit on the number. GitHub adds up to 8 points; a missing link gets the middle 4. With `GitHub: (all candidates)`, everyone else's GitHub is read too. |
| **Comparison in groups** | Eight people per model call. Someone both first looks find far from the role is read once, everyone else two to four times. |
| **Waiting and CPU work are limited separately** | Up to 6 resumes are in flight at once (`AUTOMATION_CONCURRENCY`): downloads and model calls mostly wait. Opening the files, the only CPU-heavy step, goes through a gate one file at a time (`AUTOMATION_CPU_PARALLEL`, default 1). So the model calls overlap the parsing instead of queueing behind it. Before 2026-11-08 the whole resume was throttled on event-loop delay, which left the free plan's 0.1 CPU screening one resume at a time (91 resumes took 37 minutes). The width drops only under memory pressure (halved above `AUTOMATION_MEMORY_SOFT_MB` 380, at most 2 above `AUTOMATION_MEMORY_HARD_MB` 450). GitHub (4) and code reviews (3) still also slow down while the event loop lags. |
| **One queue for all stages** | TR-2, TR-1 and assessed candidates still go first, but the next stage starts in any free slot, so no slot sits idle at the end of a stage. |
| **Each PDF opened once** | The text for the model, the GitHub links and the coding-profile links come from one parse (before: three). pdf.js font warnings are switched off. |
| **Nothing done twice** | Content caches in the database (migration 008):<br>• a resume file's text and links, by the SHA-256 of its bytes (`automation.resume_cache`), so the same file in a re-run or another company's job is never parsed again;<br>• a scan's transcription, likewise;<br>• a model judgement, keyed by everything it depends on (the exact text the model read, the brief, the must-haves, the prompt and schema, the models), so a re-run reuses it (`automation.judgement_cache`). Only Gemini and OpenAI judgements are stored.<br>Unused rows are deleted after 90 days. Inspections and reviews are cached for 24 h, and a restarted job skips finished candidates. |
| **Scans fail over fast** | A scanned resume's transcription attempt is cut off after 35 s (before: 60 s), then the next vision model is tried. |

### Accuracy safeguards

| Safeguard | What it does |
|---|---|
| **Side-by-side comparison** | Everyone with a readable resume is compared with others in groups of 8, in at least two different groups unless both first looks find them far from the role. A third reading settles a disagreement, and the strongest go through a final round against their neighbours. A harsh or mild group is corrected. Nobody is dropped for one low reading. |
| **Coverage line** | The log says whether everyone was read and compared, and names any strong person a rule held back. |
| **Evidence grounding** | Core skills need a quote that really appears in the projects, experience or achievements; a high fit needs quoted evidence (capped at 35 / 50 / 79 without it); a "meets every must-have" claim is overruled when the evidence never names one (kept as `mandatoryOverruled`). |
| **Second opinion near the bar** | Only when the side-by-side comparison could not run. Up to 15 candidates per job are judged again by an independent model (OpenAI, which reads the same file), grounded the same way: the ones whose must-have claim was overruled, and fits within 8 points of the bar. A disagreement on the must-haves, on which side of the bar, or by 15+ points becomes a **Review Flag**. On a shortlisted candidate it says "Second opinion disagrees"; on one not shortlisted whom the second model would shortlist, "Possible miss". It never changes a score or the ranking. Switch off with `AUTOMATION_SECOND_OPINION=off`. |
| **Mixed models flagged** | When Gemini's daily quota runs out mid-job and some candidates were judged by another model, those shortlisted are flagged "Judged by X (most of this job by Y)": different models grade on different scales. |
| **Traceable runs** | Every job's plan carries an engine stamp (code version, models, widths, second-opinion chain), and the log ends screening with a timing line: wall time, median download / read / CPU wait / AI time, cache hits and which models judged. Per-candidate timings are in `job_candidates.metrics`. |

**"X or Y" must-haves.** A must-have such as "Node.js or Golang" or "MongoDB or MySQL" is met when any one alternative is proven. This applies to:
- the resume screening;
- GitHub (score, "Mandatory not proven" flags);
- the code review.

## Operations

| Task | How |
|---|---|
| See a job | `GET /api/automation/jobs/<id>?events=1` with `Authorization: Bearer <AUTOMATION_TOKEN>`. Returns status, step, progress, result and the event log. |
| Recent jobs | `GET /api/automation/jobs?limit=20` |
| Database | Schema `automation`: `jobs`, `job_requests`, `job_events`, `job_candidates` (with per-candidate `metrics`), `resume_cache`, `judgement_cache`. Checkpoints of jobs finished more than 30 days ago are pruned; the jobs and their events stay. Cache rows unused for 90 days are deleted. |
| Turn the worker off | Set `AUTOMATION_WORKER` to anything but `on`. Jobs wait as `PENDING` until it is on again. |
| Speed | `AUTOMATION_CONCURRENCY` (default 6, max 10) sets how many resumes are in flight at once; `AUTOMATION_CPU_PARALLEL` (default 1, max 4) how many files are opened at once. Raise the second only on an instance with a full CPU or more. The first drops automatically while memory is high, so the free plan's 512 MB is never exceeded. It also drops while the server's main thread lags (halved from 300 ms, 2 from 1 s; never below 2). PDFs are read on a low-priority worker thread (`workers/pdf-parse.mjs`, `src/lib/pdf-worker.ts`; on Linux at the lowest priority), so the app and Render's health check are answered while a resume is read (`PDF_WORKER=off` reads in-process, as before; `PDF_WORKER_MEMORY_MB`, default 160, caps the worker). Between 01:00 and 06:30 IST, while no screening runs, the resumes of recent applications and company-sheet rows are read ahead into the resume cache (`src/lib/automation/preread.ts`), so a daytime screening downloads them but doesn't read them again. The timing line at the end of screening shows where the time went. |

Server settings (Render → Environment):

| Variable | Value |
|---|---|
| `AUTOMATION_TOKEN` | A long random secret, shared with the Apps Script |
| `AUTOMATION_WORKER` | `on` |
| `AUTOMATION_SPREADSHEET_IDS` | The coordination sheet's id. Requests from any other sheet are refused. |
| `AUTOMATION_CONTROL_TABS` | Optional; defaults to `Profile Shortlisting - New` |
| `AUTOMATION_CONCURRENCY` | Optional; defaults to 6 (lowered automatically under memory pressure) |
| `AUTOMATION_CPU_PARALLEL` | Optional; defaults to 1 (files opened at once; keep 1 on the free plan) |
| `PDF_WORKER` | Optional; `off` reads PDFs on the main thread (default: the low-priority worker) |
| `PDF_WORKER_MEMORY_MB` | Optional; the PDF worker's heap limit, default 160 |
| `AUTOMATION_SECOND_OPINION` | Optional; `off` switches second opinions off (they need OpenAI keys) |

## Troubleshooting

| Automation Details says | Do this |
|---|---|
| `Tab "X" not found (did you mean "Y"?)` | Fix the name in Subsheets, then type start. |
| `The candidates' sheet can't be opened — share it with …` | Share it with the service account as Editor, then type start. |
| `Can't write to "…" — give … edit access` | Give edit access, then type start. Screening is kept: the job continues at delivery. |
| `GitHub inspection can't run: …` | Renew `GITHUB_TOKEN` on Render, or write `GitHub: no`. |
| Stays `PENDING` "Waiting for the app to wake up" | The app is starting or down. The 5-minute check retries. If it never moves, open `/api/health`, then check Render. |
| `PROCESSING` "retrying after an error" | A passing problem, such as a rate limit or a Google hiccup. It continues on its own. |

## Interview rounds (TR-1 / MR)

`INTERVIEW_ROUNDS_SHEET_ID` turns it on (the minute ticker, Render). In that sheet:

- **Candidate Tracker New** → "Assessment Result" = Cleared copies the candidate to **Assessment Cleared**.
- A row with name, email and "Interview Time" (typed, e.g. 3:30 PM; the interview is today) gets, once
  "Create Meeting" is ticked, a Calendar event on the team account (the candidate is the guest; Google sends the invite) with a
  Meet open to anyone with the link and auto recording + transcript on. A new time moves the same event.
- "Not cleared" in the tracker's Assessment Result: the approved rejection mail goes out once from the team account
  (`src/lib/interview-rounds/rejection.ts`); the "Rejection Mail" column added after the tracker's last column
  records when. `INTERVIEW_REJECTION_MAIL=off` stops it.
- Assessment Cleared: the approved "cleared, TR-1 next" mail goes out once per candidate (not once TR-1 has
  started or has a result); the "Cleared Mail" column records when (`cleared-mail.ts`, `INTERVIEW_CLEARED_MAIL=off` stops it).
- As soon as Meet attaches the call's files to the calendar event ("Notes by Gemini" with its Transcript tab,
  recordings; checked every 2 minutes, whatever the time), the transcript and recording links are written to the
  row (Meet's conference records are not used: the team token's meetings.space.created scope does not see
  spaces made by Calendar); a transcript link pasted into the row works too. The transcript becomes a
  scorecard PDF (the Interview RSA format: `src/lib/interview-rounds/scorecard`, a port of rsa.py) shared as
  anyone-with-the-link viewer, with the rating and verdict.
- "TR-1 Result" = Cleared copies the row to **TR-1 Cleared** (MR, the final round, same flow and the same
  scorecard sections); "MR Result" = Cleared to **MR Cleared**. Both round tabs have a Panel Name column (tracking only). "Meeting Status" says what is happening; the hidden columns hold the automation's state.
- Models: Gemini → OpenAI → Mistral with key rotation; a busy row retries after 2, 5, 10, then every 30 minutes.

## Résumé refinement loop

Academy assessed candidates whose profile was not shortlisted for a job get written feedback on their
résumé, and the loop closes when an updated résumé is collected and approved. Code: `src/lib/resume-loop/`;
on when `RESUME_LOOP_SHEET_ID` is set. Built to run unattended for years: the database is the memory, the
sheets are views rebuilt from it, settings live in the sheet, and every problem is reported in plain words.

**When it runs.** Once an hour at the top of the IST hour (`RESUME_LOOP_EVERY_MIN`, default 60), from the
server's one-minute ticker (`src/lib/mobile/ticker.ts`). A failed pass is tried again every 10 minutes until one
succeeds. After a restart, the time of the last good pass (`app.resume_loop_runs`) decides, so an hour is never
skipped or run twice. The free Render server is kept awake by pg_cron and the 5-minute GitHub tick
(`.github/workflows/mobile-tick.yml`); if both stop, the server sleeps and the loop pauses until it wakes.

**Scope.** Shortlisting tasks in the task list ("Task list sheet" / "Task list tab" settings) dated on or after
"Tasks from". For each task's job:
- *Company screening*: the company sheet (`app.company_shares`) shows a screening / résumé-shortlisting rejection.
- *NxtWave screening*: the candidate applied (internal sheet) but is not in the company sheet, 2 h after the
  delivery (or 2 days after the task date with no delivery time). With no company sheet, our final shortlist in
  the internal sheet is the sent list. A candidate who shows up in the company sheet later is dropped again
  (unless the feedback was already written).

**Where the data lives.** Migration 033, written only by the hourly pass (`store.ts`):

| Table | Holds |
|---|---|
| `app.resume_loop_candidates` | one row per candidate ever in the loop: document id, the owner's inputs, `in_pool` (kept after they leave) |
| `app.resume_loop_rejections` | one row per candidate and job: company, role, CTC, source, tab id, feedback state, when written. Never deleted (`dropped_at`) |
| `app.resume_loop_resumes` | updated résumés pasted by the owner: the automatic check, the approval and when |
| `app.resume_loop_runs` | one row per pass: ok or not, counts, problems (about 8,800 rows a year) |
| `app.resume_loop_alerts` | open problems: first seen, last emailed, resolved |
| `app.resume_loop_settings` | the last valid value of each setting |

**The owner's sheet** (anyone with the link can edit). Tabs, in order:
- *Candidates*: one row per Academy assessed candidate (the row count always equals the assessed pool; at most
  25 rows removed in one pass). Columns: Candidate, Phone, Mentor, Track, **Not shortlisted for** (every company,
  newest first, one line each with the date, each line linking to its tab in the document, "– written" once the
  feedback is in), Companies, Feedback written, Last not shortlisted on, **Feedback document** (one link),
  Document shared?, Updated résumé 1–5 with Résumé 1–5 check (Approved / Needs changes / Not checked), Résumés
  received, Résumés approved, Status, Project quality, ATS friendly, Links working, Notes, Last updated, UID
  (hidden). Plain look: bold headers, no colours, no symbols. The automation's columns carry a warning-only
  protection.
- *Settings*: Owner name, Alert emails, Tasks from, Task list sheet, Task list tab. Read every pass. An empty or
  invalid value never stops the loop: the last valid value (else the server's env default) is used and the
  problem shows on the tracker.
- *How it works*: plain-words instructions, kept in step with the code every pass.

**Statuses.** No companies yet, Write feedback, Share the document, Waiting for updated résumé, Check the
updated résumé, Done (an approved résumé after the latest company). A new company opens the loop again.

**Documents** (team account mockinterviews2; the Docs API is off in the service account's project): one Google
Doc per candidate in `RESUME_LOOP_DOCS_FOLDER_ID`, anyone with the link can view, found again by Drive
appProperties `rlUid`. The owner is an Editor of the folder, so every document, new ones too, inherits edit
access. A document whose link sharing failed when it was made is shared again when its next tab is added. One tab per job holding only "Company · Role · CTC"; the owner writes below it.
*Feedback written* = at least 3 real points (4+ words each) or 25 words below the first line. Only documents
whose Drive modifiedTime changed are re-read.

**Self-repair.** Every pass compares the Candidates header row with the layout. If it differs (a column moved,
renamed or deleted, or an earlier layout), the tab is rebuilt: a hidden copy "Candidates (old layout, date)" is
kept for 30 days, the owner's typed values are carried over by column name (earlier names are mapped), a value
from a lost column comes back from the database, and the pass refills the rest. A deleted row comes back with
the owner's values; a row that lost its UID is matched again by phone; a second row of one person is removed.
If the database were ever empty, the memory is imported from the newest backup tab; failing that, rejections
are found again and documents and tabs are re-linked by uid and tab title.

**Health and alerts.** The top of the tracker's Dashboard says either that everything was read, or each open
problem with since when and what to do. A problem lasting over 24 hours (a failing hourly pass: over 3 hours)
is emailed from the team account to "Alert emails" (Settings tab, else env `RESUME_LOOP_ALERT_TO`), at most
once a day per problem, until it is fixed.

| Problem shown | What to do |
|---|---|
| The internal sheet of the X task can't be opened | Share that sheet with the service account or mockinterviews2 (Viewer) |
| The X task has no internal sheet link | Add the link in the task list |
| The documents account (mockinterviews2) is disconnected | Reconnect the team Google account in the placement app |
| N candidate documents could not be updated | Usually a short Google limit that clears itself; if it lasts a day, check the server logs |
| N rows are not in the assessed pool any more | Check the assessed pool is complete; delete the rows if those people really left |
| The setting "…" is not valid | Correct it in the Settings tab |
| The tracker could not be updated | Check the tracker exists and is shared with the service account (Editor) |
| The hourly update failed: … | Tried again every 10 minutes; check the task list sheet is shared and its tab name matches Settings |

**Handing over to a new owner.** Change "Owner name" in the Settings tab (and "Alert emails" if needed), and
give the new owner edit access to the sheet and to the documents folder (Editor, on the folder itself).
Nothing else: no code change, no deploy.

**Tracker** (anyone with the link can view), rewritten every pass: Dashboard (health, summary of the current
pool, shortlisting tasks covered and why a task has no cases), Candidates, By company, Waiting over 48 hours,
By month (the whole history from the database, people who left the pool included).

**Setup / by hand.** `npx tsx scripts/resume-loop-setup.ts` (folder, sheets, sharing, layout; prints the env ids);
`npx tsx scripts/resume-loop-pass.ts [--docs]` (one pass; `--docs` needs the team account, i.e. the server; a
pass by hand records no alerts). Test: `npx tsx scripts/resume-loop-selftest.ts`.

