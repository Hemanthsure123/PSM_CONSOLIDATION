/**
 * Tracks: the sections of a scorecard and their weights, the same for everyone on a track (as in
 * Interview RSA's tracks.json). Weights add up to 100. `about` tells the evaluator what belongs in
 * each section; it never appears in the report.
 */

export interface TrackSection {
  name: string;
  weight: number;
  about: string;
}

export interface Track {
  key: string;
  /** What kind of interview the scorecard is for (default: a technical interview). */
  kind?: string;
  company: string;
  role: string;
  sections: TrackSection[];
}

/** The SDE Mentor drive: built from the panel's own TR-1 remarks headings. */
export const SDE_MENTOR: Track = {
  key: "nxtwave-sde-mentor",
  company: "NxtWave",
  role: "SDE Mentor",
  sections: [
    {
      name: "Programming and Problem Solving",
      weight: 30,
      about: "Coding questions, data structures and algorithms, logic puzzles, dry runs, finding and fixing bugs, time and space complexity.",
    },
    {
      name: "Tech Stack Knowledge",
      weight: 20,
      about: "Questions on languages and frameworks (JavaScript, React, Node.js, Java, Spring Boot, Python, Django …), OOP, web and API basics.",
    },
    {
      name: "SQL",
      weight: 15,
      about: "SQL queries, joins, grouping, keys and indexes, database design.",
    },
    {
      name: "Project Explanation",
      weight: 15,
      about: "The candidate's own projects and internships: what was built, how it works, the candidate's part in it, the choices made.",
    },
    {
      name: "Communication and Explaining",
      weight: 20,
      about:
        "How clearly the candidate explains, step by step, as a mentor would to a student; listening to the question and answering it. Usually judged across the whole call.",
    },
  ],
};

/** The SDE Mentor final round (MR): built from the panel's own HOD Round sheet headings. */
export const SDE_MENTOR_MR: Track = {
  key: "nxtwave-sde-mentor-mr",
  kind: "final-round (MR) interview",
  company: "NxtWave",
  role: "SDE Mentor",
  sections: [
    {
      name: "Communication",
      weight: 25,
      about: "How clearly and simply the candidate speaks and explains; listening to the question and answering it. Usually judged across the whole call.",
    },
    {
      name: "Alignment with the Role",
      weight: 25,
      about:
        "Understanding of the SDE Mentor role (guiding students until they land development jobs, plus some internal development and automation work) and fit with its terms: work timings, working days, location, relocation, joining.",
    },
    {
      name: "Intent",
      weight: 20,
      about: "Why the candidate wants this role, career goals, commitment to staying and growing in it.",
    },
    {
      name: "Approach in Helping Students",
      weight: 30,
      about:
        "How the candidate would teach, guide and support students: explaining a concept to a beginner, handling doubts or a struggling student, patience, keeping students on track to placement.",
    },
  ],
};

export const TRACKS: Record<string, Track> = { [SDE_MENTOR.key]: SDE_MENTOR, [SDE_MENTOR_MR.key]: SDE_MENTOR_MR };

export function trackOf(key: string | undefined): Track {
  return (key && TRACKS[key]) || SDE_MENTOR;
}
