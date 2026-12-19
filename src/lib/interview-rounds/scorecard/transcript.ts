/**
 * The transcript side of the interview scorecard, ported from `rsa.py` (Interview RSA) so quotes and
 * speakers are checked exactly as the hand-made reports are:
 *  - transcriptOnly: Google Meet notes hold Quick notes and a summary first; the last "… - Transcript"
 *    heading starts the real transcript;
 *  - words: lower case, apostrophes dropped, the fillers "uh" / "um" ignored;
 *  - indexTranscript: every word with its time marker and speaker;
 *  - locate: a quote (pieces joined with "…") must appear word for word, in order.
 * Pure functions: no network, no secrets.
 */

const FILLERS = new Set(["uh", "um"]);

export interface IndexedWord {
  /** Lower-cased word, as compared. */
  w: string;
  /** The same word as written in the transcript (for repaired quotes). */
  orig: string;
  time: string | null;
  speaker: string | null;
}

export interface Located {
  time: string | null;
  speakers: Set<string | null>;
}

/** Keeps only the real transcript of a Meet notes document. Returns null when Quick notes exist but no transcript. */
export function transcriptOnly(text: string): string | null {
  let lines = text.split(/\r?\n/).map((l) => l.replace(/^[\ufeff\s]+|[\s]+$/g, "")).filter(Boolean);
  const starts = lines.map((l, i) => (/- Transcript$/.test(l) ? i : -1)).filter((i) => i >= 0);
  if (starts.length) lines = lines.slice(starts[starts.length - 1]);
  else if (lines.some((l) => l.includes("Quick notes"))) return null;
  return `${lines.join("\n")}\n`;
}

function tokens(s: string): { w: string; orig: string }[] {
  const plain = s.replace(/\u2019/g, "'").replace(/'/g, "");
  const out: { w: string; orig: string }[] = [];
  for (const m of plain.matchAll(/[A-Za-z0-9]+/g)) {
    const w = m[0].toLowerCase();
    if (!FILLERS.has(w)) out.push({ w, orig: m[0] });
  }
  return out;
}

export function words(s: string): string[] {
  return tokens(s).map((t) => t.w);
}

const TIME_LINE = /^(?:\d\d:)?\d\d:\d\d$/;
/** rsa.py's speaker pattern: two to four capitalised words, then ": ". */
const SPEAKER_STRICT = /^([A-Z][\w.]*(?: [A-Z][\w.]*){1,3}): /;
/** Any short "Label: " at the start of a line (a one-word or lower-case Meet name). */
const SPEAKER_ANY = /^([^:\n]{1,60}?): /;

/**
 * Speaker labels in the transcript. rsa.py's pattern, plus any other line-start label used at least
 * twice (Meet guests often join with a single or lower-case name, which rsa.py would miss).
 */
export function speakersOf(text: string): string[] {
  const counts = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const strict = line.match(SPEAKER_STRICT);
    const any = strict ?? line.match(SPEAKER_ANY);
    if (!any) continue;
    const label = any[1].trim();
    if (!label || /^\d/.test(label)) continue;
    counts.set(label, (counts.get(label) ?? 0) + (strict ? 2 : 1));
  }
  return [...counts.entries()].filter(([, n]) => n >= 2).map(([s]) => s);
}

/** Every word with its time and speaker. Times are the markers printed in the transcript. */
export function indexTranscript(text: string): IndexedWord[] {
  const known = new Set(speakersOf(text));
  const out: IndexedWord[] = [];
  let time: string | null = null;
  let speaker: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw;
    if (TIME_LINE.test(line)) {
      time = line;
      continue;
    }
    const m = line.match(SPEAKER_STRICT) ?? line.match(SPEAKER_ANY);
    if (m && (SPEAKER_STRICT.test(line) || known.has(m[1].trim()))) {
      speaker = m[1].trim();
      line = line.slice(m[0].length);
    }
    for (const part of line.split(/(\(\d+:\d\d\))/)) {
      if (/^\(\d+:\d\d\)$/.test(part)) {
        time = part.slice(1, -1);
        continue;
      }
      for (const t of tokens(part)) out.push({ ...t, time, speaker });
    }
  }
  return out;
}

/** A quote may join pieces with an ellipsis; each piece must appear word for word, in order. */
export function locate(quote: string, idx: IndexedWord[]): Located | null {
  let pos = 0;
  let first: Located | null = null;
  const plain = idx.map((x) => x.w);
  for (const piece of quote.split(/\u2026|\.\.\./)) {
    const q = words(piece);
    if (!q.length) continue;
    let hit = -1;
    for (let i = pos; i <= plain.length - q.length; i++) {
      let ok = true;
      for (let j = 0; j < q.length; j++) {
        if (plain[i + j] !== q[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        hit = i;
        break;
      }
    }
    if (hit < 0) return null;
    if (!first) first = { time: idx[hit].time, speakers: new Set() };
    for (let k = hit; k < hit + q.length; k++) first.speakers.add(idx[k].speaker);
    pos = hit + q.length;
  }
  return first;
}

/**
 * The closest exact span of the transcript to a quote that isn't found word for word (a model's
 * small slip: a dropped word, a changed tense). The window must share at least `min` of the quote's
 * words, in a span of the same length, and come only from the allowed speakers. Returns the span as
 * written in the transcript, or null.
 */
export function snapQuote(
  quote: string,
  idx: IndexedWord[],
  allowed: (speaker: string | null) => boolean,
  min = 0.8,
): string | null {
  const q = words(quote.replace(/\u2026|\.\.\./g, " "));
  if (q.length < 3) return null;
  const n = Math.min(q.length, 40);
  const want = new Map<string, number>();
  for (const w of q.slice(0, n)) want.set(w, (want.get(w) ?? 0) + 1);
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i + n <= idx.length; i++) {
    const have = new Map(want);
    let score = 0;
    let okSpeakers = true;
    for (let j = 0; j < n; j++) {
      const x = idx[i + j];
      if (!allowed(x.speaker)) {
        okSpeakers = false;
        break;
      }
      const left = have.get(x.w) ?? 0;
      if (left > 0) {
        score++;
        have.set(x.w, left - 1);
      }
    }
    if (okSpeakers && score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (best < 0 || bestScore / n < min) return null;
  return idx
    .slice(best, best + n)
    .map((x) => x.orig)
    .join(" ");
}

/** Words said by each speaker (to find the candidate when the Meet name differs from the sheet). */
export function wordsBySpeaker(idx: IndexedWord[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of idx) if (x.speaker) m.set(x.speaker, (m.get(x.speaker) ?? 0) + 1);
  return m;
}

/** The candidate's speaker label: the best name match, else the one who spoke most. */
export function guessCandidateSpeaker(idx: IndexedWord[], candidate: string, avoid: string[] = []): string | null {
  const counts = wordsBySpeaker(idx);
  const name = new Set(words(candidate));
  let best: string | null = null;
  let bestScore = 0;
  for (const s of counts.keys()) {
    const sw = words(s);
    const score = sw.filter((w) => name.has(w)).length / Math.max(1, sw.length);
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  if (best && bestScore >= 0.5) return best;
  const avoidSet = new Set(avoid.map((a) => a.toLowerCase()));
  const sorted = [...counts.entries()].filter(([s]) => !avoidSet.has(s.toLowerCase())).sort((a, b) => b[1] - a[1]);
  return sorted[0]?.[0] ?? null;
}
