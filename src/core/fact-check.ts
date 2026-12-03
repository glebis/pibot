// Programmatic fact-check of numeric claims in a result text (bd pibot-wr9m).
// Verifies ONLY mechanical arithmetic: A×B=Z, A+B=Z, "X% of Y is Z", "X out of Y is Z%",
// and — separately — relative date words paired with an explicit calendar date.
// It never judges prose certainty; labels (source claim / verified fact / hypothesis) stay
// with the synthesis itself — this module's job is that no arithmetic lie survives untouched.

import { calendarDayNumber, findExplicitDates, type ExplicitDate } from "./deadline.js";

export interface FactCheck {
  /** number of machine-checkable claims found */
  checked: number;
  /** number that failed their own arithmetic */
  inconsistent: number;
  /** the exact claim substrings that failed (example evidence) */
  failures: string[];
}

const NUM = String.raw`[+-]?\d[\d,]*(?:\.\d+)?`;
const NUMS = String.raw`[+-]?[\d,]*\d(?:\.\d+)?`;

/** parse a numeric token ("2,000", "45%") → number */
function num(token: string): number {
  return Number(token.replace(/[,%€$]/g, "").trim());
}

/** Arithmetic must agree apart from floating-point representation noise. */
function close(actual: number, expected: number): boolean {
  const tolerance = Number.EPSILON * 8 * Math.max(1, Math.abs(actual), Math.abs(expected));
  return Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) <= tolerance;
}

/** Percentage prose may round to the precision of the stated result, not an arbitrary 1%. */
function rounded(actual: number, stated: string): boolean {
  const expected = num(stated);
  const decimals = stated.replace(/,/g, "").split(".")[1]?.length ?? 0;
  return close(actual, expected) || (Number.isFinite(actual) && Math.abs(actual - expected) < 0.5 * 10 ** -decimals);
}

function makeCheck(): FactCheck {
  return { checked: 0, inconsistent: 0, failures: [] };
}

function verdict(check: FactCheck, claim: string, ok: boolean): void {
  check.checked++;
  if (!ok) {
    check.inconsistent++;
    if (check.failures.length < 5) check.failures.push(claim);
  }
}

/** Verify every mechanical arithmetic claim in `text`. Pure and crash-bounded: any regex
 *  that parses to a checkable shape is verified; malformed fragments are ignored. */
export function scanNumericClaims(text: string): FactCheck {
  const check = makeCheck();
  if (!text) return check;

  // multiplication: "120 * 3 = 360" (also × or x between digits)
  for (const m of text.matchAll(new RegExp(`(${NUM})\\s*[×x*]\\s*(${NUM})\\s*(?:=|equals|is)\\s*(${NUMS})`, "gi"))) {
    const [claim, a, b, z] = m;
    verdict(check, claim, close(num(a) * num(b), num(z)));
  }

  // addition: "40 + 60 = 100" or "40 plus 60 is 100"
  for (const m of text.matchAll(new RegExp(`(${NUM})\\s*(?:\\+|plus)\\s*(${NUM})\\s*(?:=|equals|is)\\s*(${NUMS})`, "gi"))) {
    const [claim, a, b, z] = m;
    verdict(check, claim, close(num(a) + num(b), num(z)));
  }

  // percentage of: "15% of 2,000 is 300" / "15% of 2,000 = 300"
  for (const m of text.matchAll(new RegExp(`(${NUM})\\s*%\\s*of\\s*(${NUM})\\s*(?:=|equals|is)\\s*(${NUMS})`, "gi"))) {
    const [claim, pct, base, z] = m;
    verdict(check, claim, rounded((num(pct) / 100) * num(base), z));
  }

  // denominator share: "5 out of 8 is 62.5%"
  for (const m of text.matchAll(new RegExp(`(${NUM})\\s+out of\\s+(${NUM})\\s*(?:=|equals|is)\\s*(${NUMS})\\s*%`, "gi"))) {
    const [claim, part, whole, pct] = m;
    const wholeN = num(whole);
    verdict(check, claim, wholeN === 0 ? false : rounded((num(part) / wholeN) * 100, pct));
  }

  return check;
}

/** Relative words carry an implied calendar offset; "in N days" / "через N дней" states one outright. */
const RELATIVE_WORDS: Record<string, number> = {
  today: 0, tomorrow: 1, yesterday: -1,
  "сегодня": 0, "завтра": 1, "послезавтра": 2, "вчера": -1, "позавчера": -2,
};
// Cyrillic has no ASCII \b, so look-arounds gate the words. Longest alternative first
// so "послезавтра" is not read as "завтра", and "позавчера" not as "вчера". Fresh regexes
// per use: `replace`/`matchAll` on a shared global regex is stateful.
const relativeWordRe = () => /(?<![\p{L}])(today|tomorrow|yesterday|послезавтра|позавчера|сегодня|завтра|вчера)(?![\p{L}])/giu;
const inDaysRe = () => /(?<![\p{L}])(?:in\s+(\d{1,4})\s+days?|через\s+(\d{1,4})\s+(?:день|дня|дней))(?![\p{L}])/giu;
const agoDaysRe = () => /(?<![\p{L}])(\d{1,4})\s+(?:день|дня|дней)\s+назад(?![\p{L}])/giu;

/**
 * A relative word must be LINKED to the date, not merely share a sentence with it: only a
 * copula/apposition ("today, November 2" — comma, dash; "Tomorrow IS October 27") makes the
 * claim "the relative word = this date". Without it, "Today I checked the page for the
 * November 2 deadline." is prose, not an equation, and must not be rewritten or suppressed.
 */
const APPOSITION_WORDS = new Set(["is", "was", "are", "were", "be", "equals", "="]);

/** One relative-offset phrase found in a clause: its text, span and implied calendar offset. */
interface OffsetHit {
  phrase: string;
  start: number;
  end: number;
  offset: number;
}

function offsetHits(segment: string): OffsetHit[] {
  const hits: OffsetHit[] = [];
  const add = (re: RegExp, offsetOf: (m: RegExpExecArray) => number): void => {
    for (const m of segment.matchAll(re)) {
      const start = m.index ?? 0;
      hits.push({ phrase: m[0], start, end: start + m[0].length, offset: offsetOf(m) });
    }
  };
  add(relativeWordRe(), (m) => RELATIVE_WORDS[m[1].toLowerCase()]);
  add(inDaysRe(), (m) => Number(m[1] ?? m[2]));
  add(agoDaysRe(), (m) => -Number(m[1]));
  return hits.sort((a, b) => a.start - b.start);
}

/** True when two spans are written as an apposition (only punctuation/space or a copula between). */
function isApposition(segment: string, a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  const [left, right] = a.start <= b.start ? [a, b] : [b, a];
  if (right.start < left.end) return false;
  const words = segment
    .slice(left.end, right.start)
    .replace(/[^\p{L}\p{N}_=]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return words.length === 0 || (words.length === 1 && APPOSITION_WORDS.has(words[0].toLowerCase()));
}

/** A relative offset an explicit date is unambiguously associated with (apposition, single date). */
export interface RelativeDateAssociation {
  phrase: string;
  start: number;
  end: number;
  offset: number;
  date: ExplicitDate;
}

/**
 * The relative-word / explicit-date associations a clause actually STATES: exactly one distinct
 * relative offset paired, in apposition, with exactly one explicit date. A clause with no relative
 * word, an ambiguous mix of offsets, or several unrelated dates yields nothing — a false accusation
 * (or a false correction) is worse than a miss.
 */
export function relativeDateAssociations(
  segment: string,
  opts: { now?: number | Date; timeZone?: string } = {},
): RelativeDateAssociation[] {
  const hits = offsetHits(segment);
  if (new Set(hits.map((h) => h.offset)).size !== 1) return [];
  const dates = findExplicitDates(segment, opts);
  if (dates.length !== 1) return [];
  const date = dates[0];
  const span = { start: date.index, end: date.index + date.raw.length };
  return hits.filter((h) => isApposition(segment, h, span)).map((h) => ({ ...h, date }));
}

/** How many relative-offset phrases appear in a clause (any offset) — used to detect a blind rewrite. */
export function relativePhraseCount(segment: string): number {
  return offsetHits(segment).length;
}

/** Replace every relative phrase in a clause with the computed wording (the correction step). */
export function replaceRelativePhrases(segment: string, phrase: string): string {
  return segment.replace(relativeWordRe(), phrase).replace(inDaysRe(), phrase).replace(agoDaysRe(), phrase);
}

/**
 * Split a text into claim-sized clauses at sentence terminators, WITHOUT shredding a
 * numeric date. The review caught the original splitter cutting on EVERY dot, so
 * "сегодня, 02.11.2026" became "сегодня, 02" | "11" | "2026" and the guard never saw
 * the date. Dots strictly between digits belong to the date, so they are masked out
 * before splitting and restored afterwards; the final period of the sentence is not
 * between digits and still terminates the clause.
 */
function splitClauses(text: string): string[] {
  const MASK = "\u0000";
  const masked = text.replace(/(?<=\d)\.(?=\d)/g, MASK);
  return masked.split(/[.!?\n;]+/).map((s) => s.split(MASK).join("."));
}

/**
 * Verify relative date words against explicit calendar dates in the same claim.
 *
 * This is the mechanical half of bd pibot-wr9m: on 2026-10-26 a reminder called the
 * November 2 deadline "today". Whether "today" is right is decided by the CURRENT
 * date (timezone-aware), not by the sender's prose. The original wording was Russian,
 * so "сегодня/завтра/вчера", "через N дней" and "N дней назад" are read the same way.
 *
 * Only a relative word LINKED to the date (an apposition — "сегодня, 2 ноября",
 * "Tomorrow is October 27") is a claim: mere co-occurrence in a sentence is prose and
 * is left unjudged, so "Сегодня проверил страницу: дедлайн 2 ноября." is never a false
 * accusation. A clause mixing several offsets, or naming several unrelated dates, is
 * ambiguous and is left alone (see `relativeDateAssociations`).
 */
export function scanRelativeDateClaims(
  text: string,
  opts: { now?: number | Date; timeZone?: string } = {},
): FactCheck {
  const check = makeCheck();
  if (!text) return check;

  for (const segment of splitClauses(text)) {
    const [assoc] = relativeDateAssociations(segment, opts);
    if (!assoc) continue;
    const claim = segment.trim().slice(0, 140);
    verdict(check, `${claim} → ${assoc.date.raw}`, assoc.date.daysFromNow === assoc.offset);
  }

  return check;
}

// ─── Anchored age of dated sources (bd pibot-wr9m, the Nov 28 case) ──────────
//
// On Nov 28 the bot called its Nov 18–19 sources "three days old": the label was internally
// inconsistent with the calendar (10/9 days), while the dates themselves may have been fine.
// This is the NARROW companion to scanRelativeDateClaims for a research result that states an
// explicit as-of date, names one or more dated sources, and labels their age. It never infers
// a publication date or applies a timezone policy the text does not state.

/** "as of DATE" / "по состоянию на DATE" — the reliable anchor an age is judged against. */
const AS_OF_RE = /(?:^|[\s(\[])(?:as\s+of|по\s+состоянию\s+на|на)\s*:?\s*/giu;
/** A stated age: "N days old" / "N-day-old" / "N дней назад", digits or a small spelled number
 *  (one..twelve). The age marker (old / назад) is REQUIRED: a bare "for 3 days" is a duration,
 *  not the source's age, and must not be read as one (the reviewed false positive). */
const AGE_NUMBER = String.raw`(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)`;
const AGE_LABEL_RE = new RegExp(String.raw`(?<![\p{L}\p{N}])${AGE_NUMBER}[\s-]*(?:days?|дн(?:я|ей|я)?)(?:[\s-]+old|[\s-]+назад)(?![\p{L}\p{N}])`, "giu");
const WORD_NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
function ageNumber(token: string): number {
  const key = token.toLowerCase();
  return Number.isFinite(Number(key)) ? Number(key) : (WORD_NUMBERS[key] ?? NaN);
}

/** Only coordinating connectors/punctuation may sit between two dates that share one age label. */
const COORDINATING_GAP = new Set(["and", "or", "&", "plus", "also", "both"]);

// A date is a SOURCE date (the thing whose age an age label states) only when the words hugging
// it attribute it to a source/publication. A REVIEW, MEETING or DEADLINE date is an EVENT date
// and is never the subject of a source age, even when it is the nearest date before the label.
// This is a bounded allow/deny vocabulary, not a parser: an unrecognised date is "other" and is
// never counted, so missing/ambiguous attribution is skipped rather than guessed (the review
// requirement: a false accusation is worse than a miss).
const SOURCE_WORDS = new Set([
  "source", "sources", "paper", "papers", "article", "articles", "report", "reports",
  "study", "studies", "post", "posts", "note", "notes", "dataset", "datasets",
  "docs", "documentation", "repo", "repository", "release", "releases", "publication",
  "preprint", "issue", "thread", "entry", "entries", "listing", "listings",
  "источник", "источники", "источника", "источников", "статья", "статьи", "статью", "статей",
  "публикация", "публикации", "отчёт", "отчет", "отчёты", "отчеты", "исследование", "исследования",
]);
const PUBLICATION_VERBS = new Set([
  "published", "posted", "released", "dated", "issued", "written", "filed",
  "опубликован", "опубликовано", "опубликованы", "опубликована", "выпущен", "выпущено",
]);
const EVENT_WORDS = new Set([
  "review", "reviews", "reviewed", "meeting", "meetings", "deadline", "deadlines",
  "conference", "webinar", "event", "events", "scheduled", "rescheduled", "due",
  "workshop", "interview", "appointment", "standup", "retrospective", "checkup",
  "ревью", "встреча", "встречи", "дедлайн", "дедлайна", "конференция", "созвон", "звонок",
  "назначено", "запланирован", "запланировано", "проверка", "собеседование",
]);

function isSourceToken(word: string): boolean {
  const w = word.toLowerCase();
  return SOURCE_WORDS.has(w) || PUBLICATION_VERBS.has(w);
}

/** Words hugging a span, bounded so a nearby attribution is seen but a distant one is not. */
function windowWords(segment: string, start: number, end: number, before: number, after: number): { before: string[]; after: string[] } {
  const tokenize = (s: string): string[] => s.match(/[\p{L}\p{N}]+/gu) ?? [];
  return {
    before: tokenize(segment.slice(0, start)).slice(-before),
    after: tokenize(segment.slice(end)).slice(0, after),
  };
}

/**
 * Whether an explicit date is the SOURCE an age label describes, an unrelated EVENT date, or
 * neither. The immediately-preceding words dominate: a review/meeting/deadline word makes it an
 * EVENT even if a source word trails it ("the next review scheduled for 2026-12-01 concerns a
 * second source"). Only a date with clear source/publication attribution is "source".
 */
function dateRole(segment: string, date: ExplicitDate): "source" | "event" | "other" {
  const { before, after } = windowWords(segment, date.index, date.index + date.raw.length, 3, 2);
  if (before.some((w) => EVENT_WORDS.has(w.toLowerCase()))) return "event";
  if ([...before, ...after].some(isSourceToken)) return "source";
  return "other";
}

/** True when two dates are written as a coordinated list ("Nov 18 and Nov 19", "2026-11-18, 2026-11-19"). */
function coordinatedGap(segment: string, a: ExplicitDate, b: ExplicitDate): boolean {
  const [left, right] = a.index <= b.index ? [a, b] : [b, a];
  const between = segment.slice(left.index + left.raw.length, right.index);
  const words = between.replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/).filter(Boolean);
  return words.every((w) => COORDINATING_GAP.has(w.toLowerCase()));
}

export interface AnchoredAgeClaim {
  /** dayNumber of the as-of anchor */
  asOfDay: number;
  /** stated ages found ("3 days old" → 3) */
  statedAges: number[];
  /** calendar ages of the named source dates, in days before the anchor */
  sourceAges: number[];
}

/**
 * The anchored-age claim a clause actually STATES, or undefined when it does not state one
 * unambiguously: exactly one explicit date anchors the clause ("as of …"), at least one other
 * explicit date names a source, and at least one numeric age label is present. Anything less is
 * skipped rather than guessed — over-parsing ambiguous prose would accuse correct results.
 */
export function anchoredAgeClaim(
  segment: string,
  opts: { now?: number | Date; timeZone?: string } = {},
): AnchoredAgeClaim | undefined {
  const asOfMatches = [...segment.matchAll(AS_OF_RE)];
  if (asOfMatches.length !== 1) return undefined;
  const dates = findExplicitDates(segment, opts);
  if (dates.length < 2) return undefined;
  // The anchor is the explicit date that immediately follows the "as of" phrase.
  const asOfEnd = (asOfMatches[0].index ?? 0) + asOfMatches[0][0].length;
  const anchor = dates.find((d) => d.index >= asOfEnd && d.index - asOfEnd <= 24);
  if (!anchor) return undefined;
  const ageMatches = [...segment.matchAll(AGE_LABEL_RE)];
  const statedAges = ageMatches
    .map((m) => ageNumber(m[1]))
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= 366);
  if (!statedAges.length) return undefined;
  // A date is a SOURCE of a stated age only when the label textually belongs to it, i.e. it is the
  // date immediately before the label AND that date carries source publication attribution.
  // Position alone is not association: if the nearest preceding date is an EVENT (a review or
  // meeting date) or has no source attribution, the clause does not say which source the age
  // belongs to, so the label is skipped rather than mis-associated. A coordinated list ("Nov 18
  // and Nov 19 … are three days old") extends backward, but only across non-event dates.
  const sourceDates = new Set<ExplicitDate>();
  for (const ageMatch of ageMatches) {
    const before = dates.filter((d) => d !== anchor && d.index < (ageMatch.index ?? 0));
    if (!before.length) continue;
    const nearest = before[before.length - 1];
    if (dateRole(segment, nearest) !== "source") continue;
    let leftmost = nearest;
    sourceDates.add(nearest);
    for (let i = before.length - 2; i >= 0; i--) {
      const prev = before[i];
      if (dateRole(segment, prev) === "event") break;
      if (!coordinatedGap(segment, prev, leftmost)) break;
      sourceDates.add(prev);
      leftmost = prev;
    }
  }
  const sources = dates.filter((d) => d !== anchor
    && Math.abs(d.daysFromNow) <= 3660
    && sourceDates.has(d));
  if (!sources.length) return undefined;
  // anchor.daysFromNow is relative to `now`; derive the absolute day so source ages are
  // independent of the machine clock and depend only on the dates the text names.
  const todayDay = dayNumberOf(opts.now, opts);
  const asOfDay = todayDay + anchor.daysFromNow;
  const sourceAges = sources.map((d) => asOfDay - (todayDay + d.daysFromNow));
  return { asOfDay, statedAges, sourceAges };
}

/** dayNumber of `now` in the resolved timezone (reuses deadline.ts's tz-aware parts). */
function dayNumberOf(now: number | Date | undefined, opts: { timeZone?: string }): number {
  const ms = typeof now === "number" ? now : now instanceof Date ? now.getTime() : Date.now();
  return calendarDayNumber(ms, opts.timeZone);
}

/**
 * Verify an anchored age claim: every named source's real age must be among the stated ages.
 * A source date in the FUTURE of the anchor, or a stated age that no named source matches makes
 * the claim inconsistent. Returns the check shape shared with the other fact checks.
 */
export function scanAnchoredAgeClaims(
  text: string,
  opts: { now?: number | Date; timeZone?: string } = {},
): FactCheck {
  const check = makeCheck();
  if (!text) return check;
  for (const segment of splitClauses(text)) {
    const claim = anchoredAgeClaim(segment, opts);
    if (!claim) continue;
    const ok = claim.sourceAges.length > 0
      && claim.sourceAges.every((age) => age >= 0 && claim.statedAges.includes(age));
    verdict(check, `${segment.trim().slice(0, 140)} → sources ${claim.sourceAges.map((a) => `${a}d`).join(", ")}`, ok);
  }
  return check;
}