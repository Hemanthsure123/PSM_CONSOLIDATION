# Personal prep documents and "Actively applying" (PSM 1.14.0)

## Prep documents never name their sources
Every prep document says where it came from in one way only: **"Prepared from past interview
experiences"**, the line under the title. The model is told never to name drill-downs, transcripts,
recordings, RSA documents, research, websites, LinkedIn, Glassdoor, Reddit and similar sources, and
the server makes sure of it (`scrubSources` in `src/lib/prepdocs/model.ts`):
- every text field is cleaned: a named source becomes "past interview experiences", and parentheses
  such as "(source: Glassdoor)" are dropped;
- "There are no public interview reports…" sentences are removed;
- source links are no longer printed. They stay in `app.prep_documents.sources` for the team.

Words that only look like sources are left alone: "RSA encryption", "Blind 75", and "research the
company" written as an action.

## Personal copy with the candidate's resume
On the prep document screen, **Use <candidate>'s resume** builds a personal copy for that one
candidate. It contains the job + round's guide plus section 1, **Your Resume for This Round**:
- the projects to lead with, and how to pitch each one (problem, what was built, tools, result);
- 5–10 questions the panel is likely to ask about this resume. These are practice questions, never
  "asked";
- what the company expects that the resume doesn't show, and how to prepare for it;
- the skills on the resume to be ready to defend.

**Which resume.** `findAppliedResume` in `src/lib/prepdocs/resume.ts` takes the first it finds:
1. the candidate's row (by phone) in the job's company sheet. A shared tab (what the company got)
   wins over an applications tab;
2. the link the hourly sync stored for an Academy candidate;
3. the drill-down row's Resume column.

A link the mentor pastes in the app replaces all three.

**Trust.** Every project, question topic and skill must be written in the resume, and every gap must
be something the company expects (`personalSection` in `personal.ts`). Anything else is dropped, and
the run's result says how many claims were dropped.

**Storage.** The personal copy is its own Google Doc (`<Company> | <Round> Preparation Guide –
<First name>`). It is stored in `app.prep_documents` with `candidate_key` (10-digit phone, else the
name) and is never adopted as the shared guide. The WhatsApp draft and "Mark prep given" use the
candidate's personal copy when there is one. The drill-down row's Prep Document cell gets its link.
Migration 024 adds the columns; before it is applied, the option answers 503 `not_ready`.

**Dry run** (read-only; no Google Doc):
`npx tsx scripts/prep-personal-dryrun.ts --out <dir outside the repo>`.

## Actively applying
The tag answers one question: did the candidate apply to at least half of this month's companies?
- **Companies:** the CRPs master's requirements with this CRP month (IST), grouped by company.
- **Applied:** the internal sheets (`app.job_applications`), the company sheets' applications tabs,
  and reviewed analyses (`app.application_reviews`).
- **Counted:** a company counts when its applications can be read and the candidate either applied or
  could have:
  - their year of passing is in the requirement's Pass Out Year (or either is blank);
  - the requirement isn't limited to particular colleges ("Company-Specified Colleges Only",
    "Tier1 College Criteria").

  An application always counts. A company whose applications can't be read is left out of both
  numbers and reported separately (`unknownCompanies`), so an unreadable sheet never makes anyone
  look inactive.
- **active:** applied ≥ 50% of the counted companies. **inactive:** below 50%. **unknown:** nothing
  could be counted.

The rule is in `src/lib/mobile/pool/applying-model.ts` (pure, `scripts/applying-selftest.ts`); the
data is loaded in `applying.ts`.
- **Pool list:** the numbers per candidate, plus how many candidates are in each state.
- **Candidate page:** the companies applied to this month, and every application ever (company,
  role, CRP month, date, where it was found).
