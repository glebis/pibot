import * as fs from "node:fs";
import * as path from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dayNumber, localDateParts } from "../core/deadline.js";
import { DISPLAY_TIME_ZONE } from "../core/time-zone.js";

/**
 * Opt-in plugin: gradual delivery of the owner's weekly salience review (bd 86e1).
 *
 * A MacBook job writes a facts-only packet once a week to
 * `<PIBOT_DATA_DIR>/weekly-review/current.json`. PiBot never decides anything: on
 * a weekday morning the agent asks for ONE slice (plus at most one earlier
 * unanswered slice of the same week), presents it through the ordinary
 * `ask_user` tool, and records the owner's answer as an append-only JSON line.
 * Applying the answers to the vault happens elsewhere — this plugin only asks
 * and logs.
 *
 * Everything here is deterministic: weekday selection, the 8-day freshness
 * window and carry-over are computed from the packet and the owner timezone,
 * never from prose. A missing or malformed packet is a typed error, not a crash.
 */

/** Subdirectory of PIBOT_DATA_DIR that holds the packet and the answer logs. */
export const WEEKLY_REVIEW_DIR = "weekly-review";
export const PACKET_FILE = "current.json";
/** A packet is only useful for the week it was built for; past this it is stale. */
export const MAX_PACKET_AGE_DAYS = 8;
/** One message never carries more than this many slices. */
export const MAX_SLICES_PER_MESSAGE = 2;
/** Facts shown for a slice; the rest stay in the details payload. */
export const MAX_FACT_LINES = 8;

/** Mon-first weekday order for carry-over: earlier days have smaller ranks. */
const WEEKDAY_ORDER = ["Mon", "Tue", "Wed", "Thu", "Fri"] as const;
type Weekday = (typeof WEEKDAY_ORDER)[number];

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const WEEKDAY_ALIASES: Record<string, Weekday> = {
  mon: "Mon", monday: "Mon",
  tue: "Tue", tues: "Tue", tuesday: "Tue",
  wed: "Wed", weds: "Wed", wednesday: "Wed",
  thu: "Thu", thur: "Thu", thurs: "Thu", thursday: "Thu",
  fri: "Fri", friday: "Fri",
};

export interface WeeklyReviewSlice {
  day: string;
  title: string;
  facts: string[];
  list: string[];
  question: string;
  options: string[];
}

export interface WeeklyReviewPacket {
  week: string;
  generated: string;
  slices: WeeklyReviewSlice[];
}

export interface WeeklyReviewPluginDeps {
  /** PIBOT_DATA_DIR — packet and answer logs live under <dataDir>/weekly-review/ */
  dataDir: string;
  /** IANA zone the owner lives in; defaults to the shared display zone (Europe/Berlin) */
  timeZone?: string;
  /** wall-clock stub for tests */
  now?: () => number;
}

export type SliceTodayDetails =
  | {
      ok: true;
      week: string;
      slices: WeeklyReviewSlice[];
      /** why no slice was returned; absent when slices are present */
      reason?: "weekend" | "stale" | "already-answered" | "no-slice";
    }
  | { ok: false; reason: "packet-missing" | "packet-malformed"; detail?: string };

export type AnswerRecordDetails =
  | { ok: true; week: string; day: Weekday; at: string }
  | { ok: false; reason: "packet-missing" | "packet-malformed" | "invalid-day" | "unknown-slice" | "already-recorded" | "empty-answer"; detail?: string };

function packetPath(dataDir: string): string {
  return path.join(dataDir, WEEKLY_REVIEW_DIR, PACKET_FILE);
}

function answersPath(dataDir: string, week: string): string {
  const safeWeek = week.replace(/[^0-9A-Za-z-]/g, "");
  return path.join(dataDir, WEEKLY_REVIEW_DIR, `answers-${safeWeek}.jsonl`);
}

function canonicalDay(raw: string): Weekday | undefined {
  return WEEKDAY_ALIASES[raw.trim().toLowerCase()];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Structural validation of the packet. Returns a reason string on failure. */
function parsePacket(raw: string): { packet: WeeklyReviewPacket } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { error: `invalid JSON (${e instanceof Error ? e.message : String(e)})` };
  }
  if (!parsed || typeof parsed !== "object") return { error: "not a JSON object" };
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.week !== "string" || !obj.week.trim()) return { error: "missing week" };
  if (typeof obj.generated !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(obj.generated)) return { error: "missing or unparseable generated timestamp" };
  if (!Array.isArray(obj.slices)) return { error: "slices is not an array" };
  const slices: WeeklyReviewSlice[] = [];
  for (const [index, entry] of obj.slices.entries()) {
    if (!entry || typeof entry !== "object") return { error: `slice ${index} is not an object` };
    const s = entry as Record<string, unknown>;
    if (typeof s.day !== "string" || !canonicalDay(s.day)) return { error: `slice ${index} has an unknown day` };
    if (typeof s.title !== "string") return { error: `slice ${index} has no title` };
    if (typeof s.question !== "string") return { error: `slice ${index} has no question` };
    if (!isStringArray(s.options) || s.options.length === 0) return { error: `slice ${index} has no options` };
    if (s.facts !== undefined && !isStringArray(s.facts)) return { error: `slice ${index} facts is not a string array` };
    if (s.list !== undefined && !isStringArray(s.list)) return { error: `slice ${index} list is not a string array` };
    slices.push({
      day: canonicalDay(s.day)!,
      title: s.title,
      facts: (s.facts as string[] | undefined) ?? [],
      list: (s.list as string[] | undefined) ?? [],
      question: s.question,
      options: s.options,
    });
  }
  return { packet: { week: obj.week.trim(), generated: obj.generated, slices } };
}

function readPacket(dataDir: string): { packet: WeeklyReviewPacket } | { reason: "packet-missing" } | { reason: "packet-malformed"; detail: string } {
  const file = packetPath(dataDir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return { reason: "packet-missing" };
  }
  const parsed = parsePacket(raw);
  return "error" in parsed ? { reason: "packet-malformed", detail: parsed.error } : parsed;
}

interface AnswerLine {
  week?: string;
  day?: string;
  answer?: string;
  note?: string;
  at?: string;
}

/** Answered days for one week, ignoring unreadable lines. */
function answeredDays(dataDir: string, week: string): Set<string> {
  const days = new Set<string>();
  let raw: string;
  try {
    raw = fs.readFileSync(answersPath(dataDir, week), "utf8");
  } catch {
    return days;
  }
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as AnswerLine;
      const day = typeof entry.day === "string" ? canonicalDay(entry.day) : undefined;
      if (day) days.add(day);
    } catch {
      /* a partial or corrupt line never blocks a real answer */
    }
  }
  return days;
}

/** Weekday name in the owner's zone, plus the local calendar day number. */
function localWeekday(ms: number, timeZone: string): { name: (typeof WEEKDAY_NAMES)[number]; todayNumber: number } {
  const parts = localDateParts(ms, timeZone);
  // Weekday of a calendar date is TZ-independent once the date parts are known.
  const name = WEEKDAY_NAMES[new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay()];
  return { name, todayNumber: dayNumber(parts) };
}

function generatedDayNumber(generated: string): number | undefined {
  const match = generated.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return undefined;
  return dayNumber({ year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) });
}

function renderSlice(slice: WeeklyReviewSlice, week: string): string {
  const lines = [`${slice.day} · ${slice.title} (week ${week})`];
  for (const fact of slice.facts.slice(0, MAX_FACT_LINES)) lines.push(`- ${fact}`);
  lines.push("", slice.question);
  lines.push(`Options: ${slice.options.join(" / ")}`);
  return lines.join("\n");
}

export function weeklyReviewPlugin(deps: WeeklyReviewPluginDeps): InlineExtension {
  const timeZone = deps.timeZone ?? DISPLAY_TIME_ZONE;
  const now = deps.now ?? Date.now;

  return {
    name: "weekly-review",
    factory: (pi) => {
      pi.registerTool({
        name: "weekly_slice_today",
        label: "Weekly review slice",
        description: [
          `Return the owner's weekly-review slice for today (owner timezone), plus at most one earlier unanswered slice of the same week — at most ${MAX_SLICES_PER_MESSAGE} slices per message.`,
          `Returns "none" on weekends, when the packet is more than ${MAX_PACKET_AGE_DAYS} days old, when today's slice is already answered, or when there is no slice for today.`,
          `Present a returned slice's facts (at most ${MAX_FACT_LINES} lines) and its question, ask the question through ask_user with the slice's options plus "skip", and then record the answer with weekly_answer_record.`,
          `Never send more than one weekly-review message per day. If it says "none", stay silent.`,
          `Pass explain:true ONLY when the owner explicitly asks to diagnose the weekly review; it names the reason a normal "none" stays silent about. Never use it for the scheduled turn.`,
        ].join(" "),
        parameters: Type.Object({
          /** bd pibot-86e1: owner-facing diagnostic ONLY. When true, a "none" result carries the
           *  structured reason in model-visible text. Default (absent) keeps literal "none". */
          explain: Type.Optional(Type.Boolean({ description: "Return WHY the result is none (weekend/stale/already-answered/no-slice, or packet missing/malformed) instead of a bare \"none\". Use only when the owner explicitly asks to diagnose the weekly review; never for the scheduled turn." })),
        }),
        async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: SliceTodayDetails }> {
          const explain = params?.explain === true;
          // A plain none either stays the literal "none" (normal schedule consumption) or, for an
          // explicit diagnostic request, states the same structured reason the details already carry.
          const noneText = (reason: string): string => (explain ? `none — reason: ${reason}` : "none");
          const loaded = readPacket(deps.dataDir);
          if ("reason" in loaded) {
            if (loaded.reason === "packet-missing") {
              return {
                content: [{ type: "text", text: `ERROR: weekly-review packet not found at ${packetPath(deps.dataDir)}.` }],
                details: { ok: false, reason: "packet-missing" },
              };
            }
            return {
              content: [{ type: "text", text: `ERROR: weekly-review packet is malformed: ${loaded.detail}.` }],
              details: { ok: false, reason: "packet-malformed", detail: loaded.detail },
            };
          }
          const packet = loaded.packet;
          const { name, todayNumber } = localWeekday(now(), timeZone);

          const none = (reason: "weekend" | "stale" | "already-answered" | "no-slice"): { content: Array<{ type: "text"; text: string }>; details: SliceTodayDetails } => ({
            content: [{ type: "text", text: noneText(reason) }],
            details: { ok: true, week: packet.week, slices: [], reason },
          });

          if (!WEEKDAY_ORDER.includes(name as Weekday)) return none("weekend");

          const generatedNumber = generatedDayNumber(packet.generated);
          if (generatedNumber === undefined) {
            return {
              content: [{ type: "text", text: "ERROR: weekly-review packet is malformed: unparseable generated timestamp." }],
              details: { ok: false, reason: "packet-malformed", detail: "unparseable generated timestamp" },
            };
          }
          if (todayNumber - generatedNumber > MAX_PACKET_AGE_DAYS) return none("stale");

          const today = packet.slices.find((slice) => slice.day === name);
          if (!today) return none("no-slice");

          const answered = answeredDays(deps.dataDir, packet.week);
          if (answered.has(name)) return none("already-answered");

          const todayRank = WEEKDAY_ORDER.indexOf(name as Weekday);
          const earlier = packet.slices
            .filter((slice) => {
              const day = canonicalDay(slice.day);
              if (!day || answered.has(day)) return false;
              return WEEKDAY_ORDER.indexOf(day) < todayRank;
            })
            .sort((a, b) => WEEKDAY_ORDER.indexOf(canonicalDay(a.day) as Weekday) - WEEKDAY_ORDER.indexOf(canonicalDay(b.day) as Weekday));

          const slices = [today, ...earlier].slice(0, MAX_SLICES_PER_MESSAGE);
          return {
            content: [{ type: "text", text: slices.map((slice) => renderSlice(slice, packet.week)).join("\n\n") }],
            details: { ok: true, week: packet.week, slices },
          };
        },
      });

      pi.registerTool({
        name: "weekly_answer_record",
        label: "Record weekly answer",
        description: [
          `Append the owner's answer for one weekly-review slice to the week's answers log.`,
          `Idempotent per (week, day): a second record for the same day is refused, never duplicated.`,
          `day is the slice's weekday (Mon..Fri); answer is exactly what the owner chose or typed; note is optional context.`,
        ].join(" "),
        parameters: Type.Object({
          day: Type.String({ description: "Weekday of the slice: Mon, Tue, Wed, Thu or Fri" }),
          answer: Type.String({ description: "The owner's answer — the chosen option or their free text" }),
          note: Type.Optional(Type.String({ description: "Optional extra context to keep with the answer" })),
        }),
        async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: AnswerRecordDetails }> {
          const loaded = readPacket(deps.dataDir);
          if ("reason" in loaded) {
            if (loaded.reason === "packet-missing") {
              return {
                content: [{ type: "text", text: `ERROR: weekly-review packet not found at ${packetPath(deps.dataDir)}.` }],
                details: { ok: false, reason: "packet-missing" },
              };
            }
            return {
              content: [{ type: "text", text: `ERROR: weekly-review packet is malformed: ${loaded.detail}.` }],
              details: { ok: false, reason: "packet-malformed", detail: loaded.detail },
            };
          }
          const packet = loaded.packet;

          const day = canonicalDay(params.day);
          if (!day) {
            return {
              content: [{ type: "text", text: `ERROR: "${params.day}" is not a weekday slice (Mon..Fri).` }],
              details: { ok: false, reason: "invalid-day" },
            };
          }
          if (!packet.slices.some((slice) => slice.day === day)) {
            return {
              content: [{ type: "text", text: `ERROR: week ${packet.week} has no ${day} slice.` }],
              details: { ok: false, reason: "unknown-slice" },
            };
          }
          const answer = params.answer.trim();
          if (!answer) {
            return {
              content: [{ type: "text", text: "ERROR: an answer is required." }],
              details: { ok: false, reason: "empty-answer" },
            };
          }
          if (answeredDays(deps.dataDir, packet.week).has(day)) {
            return {
              content: [{ type: "text", text: `Already recorded for ${packet.week} ${day}; not duplicated.` }],
              details: { ok: false, reason: "already-recorded" },
            };
          }

          const at = new Date(now()).toISOString();
          const note = params.note?.trim();
          const record = {
            week: packet.week,
            day,
            answer,
            ...(note ? { note } : {}),
            at,
          };
          const file = answersPath(deps.dataDir, packet.week);
          fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
          fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
          return {
            content: [{ type: "text", text: `Recorded ${packet.week} ${day}: ${answer}` }],
            details: { ok: true, week: packet.week, day, at },
          };
        },
      });
    },
  };
}
