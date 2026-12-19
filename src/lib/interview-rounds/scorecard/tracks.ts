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

export const TRACKS: Record<string, Track> = { [SDE_MENTOR.key]: SDE_MENTOR };

export function trackOf(key: string | undefined): Track {
  return (key && TRACKS[key]) || SDE_MENTOR;
}
