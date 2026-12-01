import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { CAPABILITY_REGISTRY, resolveCapabilities, type CapabilityContext } from "../core/capabilities.js";
import { MAX_PACKET_AGE_DAYS, MAX_SLICES_PER_MESSAGE, WEEKLY_REVIEW_DIR, weeklyReviewPlugin } from "./weekly-review-plugin.js";

type Tool = ToolDefinition & { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }> };

function factoryOf(ext: InlineExtension): (pi: ExtensionAPI) => void {
  return typeof ext === "function" ? ext : ext.factory;
}

function captureTools(): { pi: ExtensionAPI; tools: Map<string, Tool> } {
  const tools = new Map<string, Tool>();
  const pi = {
    registerTool: (t: ToolDefinition) => tools.set(t.name, t as Tool),
    registerCommand: vi.fn(),
    on: vi.fn(),
  } as unknown as ExtensionAPI;
  return { pi, tools };
}

/** Fixed packet mirroring the brief's shape (Mon–Fri). */
function packet(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    week: "2026-W48",
    generated: "2026-11-29T21:14",
    slices: [
      { day: "Mon", title: "Saves of the week", facts: ["f1", "f2"], list: ["a", "b"], question: "Keep which?", options: ["Keep", "Drop"] },
      { day: "Tue", title: "Trails", facts: ["t1"], list: [], question: "Move trail?", options: ["Move", "Stay"] },
      { day: "Wed", title: "Focus", facts: ["c1"], list: [], question: "Focus on?", options: ["A", "B"] },
      { day: "Thu", title: "Agents", facts: ["a1"], list: [], question: "Which agent?", options: ["X", "Y"] },
      { day: "Fri", title: "Health", facts: ["h1"], list: [], question: "Health ok?", options: ["Yes", "No"] },
    ],
    saves: {}, trails: [], focus: {}, agents: {}, health: {},
    ...overrides,
  };
}

/** Build an epoch ms for a wall-clock Monday-first weekday in Europe/Berlin. */
function berlin(text: string): number {
  // text like "2026-11-30T09:30:00+01:00" — Date.parse honours the offset
  return Date.parse(text);
}

describe("weekly-review plugin", () => {
  let dataDir: string;
  let tools: Map<string, Tool>;
  let nowMs: number;

  const writePacket = (value: unknown) => {
    const dir = path.join(dataDir, WEEKLY_REVIEW_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "current.json"), typeof value === "string" ? value : JSON.stringify(value));
  };
  const answersFile = () => path.join(dataDir, WEEKLY_REVIEW_DIR, "answers-2026-W48.jsonl");
  const readAnswers = () =>
    fs.existsSync(answersFile()) ? fs.readFileSync(answersFile(), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-weekly-"));
    nowMs = berlin("2026-11-30T09:30:00+01:00"); // Monday 2026-11-30 09:30 Berlin
    const { pi, tools: t } = captureTools();
    factoryOf(weeklyReviewPlugin({ dataDir, now: () => nowMs }))(pi);
    tools = t;
  });
  afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

  const call = (name: string, params: Record<string, unknown> = {}) =>
    tools.get(name)!.execute("t", params) as Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>;

  it("registers both tools with the expected parameter shapes", () => {
    expect(tools.has("weekly_slice_today")).toBe(true);
    expect(tools.has("weekly_answer_record")).toBe(true);
    expect(Value.Check(tools.get("weekly_answer_record")!.parameters, { day: "Mon", answer: "Keep" })).toBe(true);
    expect(Value.Check(tools.get("weekly_answer_record")!.parameters, { answer: "Keep" })).toBe(false);
    // bd pibot-86e1: the diagnostic argument is optional and boolean
    expect(Value.Check(tools.get("weekly_slice_today")!.parameters, {})).toBe(true);
    expect(Value.Check(tools.get("weekly_slice_today")!.parameters, { explain: true })).toBe(true);
    expect(Value.Check(tools.get("weekly_slice_today")!.parameters, { explain: "yes" })).toBe(false);
  });

  // bd pibot-86e1: an explicit diagnostic request names the reason; the default stays literal "none".
  describe("explicit diagnostic (#86e1)", () => {
    it("keeps the default 'none' literal for every none branch (unchanged contract)", async () => {
      writePacket(packet());
      nowMs = berlin("2026-12-05T09:30:00+01:00"); // Saturday
      expect((await call("weekly_slice_today")).content[0].text).toBe("none");
      expect((await call("weekly_slice_today", { explain: false })).content[0].text).toBe("none");
    });

    it("names weekend, stale, already-answered and no-slice reasons when asked to explain", async () => {
      writePacket(packet());
      nowMs = berlin("2026-12-05T09:30:00+01:00"); // Saturday
      expect((await call("weekly_slice_today", { explain: true })).content[0].text).toBe("none — reason: weekend");

      nowMs = berlin("2026-11-30T09:30:00+01:00");
      writePacket(packet({ generated: "2026-11-20T21:14" }));
      expect((await call("weekly_slice_today", { explain: true })).content[0].text).toBe("none — reason: stale");

      writePacket(packet());
      await call("weekly_answer_record", { day: "Mon", answer: "Keep" });
      expect((await call("weekly_slice_today", { explain: true })).content[0].text).toBe("none — reason: already-answered");

      writePacket(packet({ slices: [{ day: "Mon", title: "Only", facts: [], list: [], question: "q?", options: ["a", "b"] }] }));
      nowMs = berlin("2026-12-01T09:30:00+01:00"); // Tuesday, no Tue slice
      expect((await call("weekly_slice_today", { explain: true })).content[0].text).toBe("none — reason: no-slice");
    });

    it("keeps the missing/malformed distinction identical with or without explain", async () => {
      const missing = await call("weekly_slice_today", { explain: true });
      expect(missing.details).toMatchObject({ ok: false, reason: "packet-missing" });
      expect(missing.content[0].text).toContain("not found");
      writePacket("{ not json");
      const malformed = await call("weekly_slice_today", { explain: true });
      expect(malformed.details).toMatchObject({ ok: false, reason: "packet-malformed" });
      expect(malformed.content[0].text).toContain("malformed");
    });

    it("does not mutate the answer log while diagnosing", async () => {
      writePacket(packet());
      await call("weekly_answer_record", { day: "Mon", answer: "Keep" });
      const before = fs.readFileSync(answersFile(), "utf8");
      await call("weekly_slice_today", { explain: true });
      expect(fs.readFileSync(answersFile(), "utf8")).toBe(before);
    });

    it("slices are unaffected by explain — a returned slice is identical text", async () => {
      writePacket(packet());
      const plain = await call("weekly_slice_today");
      const explained = await call("weekly_slice_today", { explain: true });
      expect(explained.content[0].text).toBe(plain.content[0].text);
      expect(explained.details.slices).toEqual(plain.details.slices);
    });
  });

  it("returns Monday's slice on a Monday morning in the owner timezone", async () => {
    writePacket(packet());
    const r = await call("weekly_slice_today");
    expect(r.details).toMatchObject({ ok: true, week: "2026-W48" });
    const slices = r.details.slices as Array<{ day: string }>;
    expect(slices.map((s) => s.day)).toEqual(["Mon"]);
    expect(r.content[0].text).toContain("Saves of the week");
    expect(r.content[0].text).toContain("Keep which?");
  });

  it("selects the weekday in Berlin, not UTC (late Sunday UTC is Monday in Berlin)", async () => {
    writePacket(packet());
    nowMs = Date.parse("2026-11-30T00:30:00+01:00"); // Mon 00:30 Berlin, still Sun 23:30 UTC
    const r = await call("weekly_slice_today");
    const slices = r.details.slices as Array<{ day: string }>;
    expect(slices.map((s) => s.day)).toEqual(["Mon"]);
  });

  it("returns 'none' on weekends", async () => {
    writePacket(packet());
    nowMs = berlin("2026-12-05T09:30:00+01:00"); // Saturday
    const r = await call("weekly_slice_today");
    expect(r.content[0].text).toBe("none");
    expect(r.details).toMatchObject({ ok: true, reason: "weekend", slices: [] });
  });

  it("returns 'none' when the packet is older than eight days", async () => {
    writePacket(packet({ generated: "2026-11-20T21:14" }));
    const r = await call("weekly_slice_today");
    expect(r.content[0].text).toBe("none");
    expect(r.details).toMatchObject({ reason: "stale" });
  });

  it("still serves the packet on the eighth day and refuses the ninth", async () => {
    writePacket(packet({ generated: "2026-11-29T21:14" }));
    nowMs = berlin("2026-11-30T09:30:00+01:00"); // day 1
    expect((await call("weekly_slice_today")).details.ok).toBe(true);

    writePacket(packet({ generated: "2026-11-22T21:14" }));
    nowMs = berlin("2026-11-30T09:30:00+01:00"); // 8 days later
    expect((await call("weekly_slice_today")).details.slices).toHaveLength(1);
    nowMs = berlin("2026-12-01T09:30:00+01:00"); // 9 days later
    expect((await call("weekly_slice_today")).details.reason).toBe("stale");
    expect(MAX_PACKET_AGE_DAYS).toBe(8);
  });

  it("returns 'none' when today's slice is already answered", async () => {
    writePacket(packet());
    await call("weekly_answer_record", { day: "Mon", answer: "Keep" });
    const r = await call("weekly_slice_today");
    expect(r.content[0].text).toBe("none");
    expect(r.details).toMatchObject({ reason: "already-answered" });
  });

  it("carries over earlier unanswered slices, capped at two per message", async () => {
    writePacket(packet());
    nowMs = berlin("2026-12-03T09:30:00+01:00"); // Thursday
    const r = await call("weekly_slice_today");
    const slices = r.details.slices as Array<{ day: string }>;
    // Thursday's own slice first, then the earliest unanswered earlier slice only.
    expect(slices.map((s) => s.day)).toEqual(["Thu", "Mon"]);
    expect(slices.length).toBe(MAX_SLICES_PER_MESSAGE);
  });

  it("skips answered earlier slices when carrying over", async () => {
    writePacket(packet());
    await call("weekly_answer_record", { day: "Mon", answer: "Keep" });
    nowMs = berlin("2026-12-03T09:30:00+01:00"); // Thursday
    const r = await call("weekly_slice_today");
    const slices = r.details.slices as Array<{ day: string }>;
    expect(slices.map((s) => s.day)).toEqual(["Thu", "Tue"]);
  });

  it("returns 'none' when today has no slice in the packet", async () => {
    writePacket(packet({ slices: [{ day: "Mon", title: "Only", facts: [], list: [], question: "q?", options: ["a", "b"] }] }));
    nowMs = berlin("2026-12-01T09:30:00+01:00"); // Tuesday, no Tue slice
    const r = await call("weekly_slice_today");
    expect(r.content[0].text).toBe("none");
    expect(r.details.reason).toBe("no-slice");
  });

  it("truncates facts to eight lines", async () => {
    writePacket(packet({
      slices: [{ day: "Mon", title: "Many", facts: Array.from({ length: 20 }, (_, i) => `fact ${i}`), list: [], question: "q?", options: ["a", "b"] }],
    }));
    const r = await call("weekly_slice_today");
    expect(r.content[0].text).toContain("fact 7");
    expect(r.content[0].text).not.toContain("fact 8");
  });

  it("reports a missing packet as a typed error without throwing", async () => {
    const r = await call("weekly_slice_today");
    expect(r.details).toMatchObject({ ok: false, reason: "packet-missing" });
    expect(r.content[0].text).toContain("not found");
  });

  it("reports a malformed packet as a typed error without throwing", async () => {
    writePacket("{ not json");
    const r = await call("weekly_slice_today");
    expect(r.details).toMatchObject({ ok: false, reason: "packet-malformed" });
    expect(r.content[0].text).toContain("malformed");
  });

  it("rejects a structurally invalid packet (bad slice) instead of serving it", async () => {
    writePacket(packet({ slices: [{ day: "Funday", title: "x", facts: [], list: [], question: "q?", options: ["a", "b"] }] }));
    const r = await call("weekly_slice_today");
    expect(r.details).toMatchObject({ ok: false, reason: "packet-malformed" });
  });

  it("records an answer as one JSON line with the required fields", async () => {
    writePacket(packet());
    const r = await call("weekly_answer_record", { day: "Mon", answer: "Keep", note: "fits" });
    expect(r.details).toMatchObject({ ok: true, week: "2026-W48", day: "Mon" });
    const lines = readAnswers();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ week: "2026-W48", day: "Mon", answer: "Keep", note: "fits" });
    expect(typeof lines[0].at).toBe("string");
    expect(Number.isNaN(Date.parse(lines[0].at))).toBe(false);
  });

  it("accepts free-text answers and trims them", async () => {
    writePacket(packet());
    const r = await call("weekly_answer_record", { day: "Mon", answer: "  keep the second one  " });
    expect(r.details.ok).toBe(true);
    expect(readAnswers()[0].answer).toBe("keep the second one");
  });

  it("is idempotent per (week, day): a second record is refused, not duplicated", async () => {
    writePacket(packet());
    await call("weekly_answer_record", { day: "Mon", answer: "Keep" });
    const second = await call("weekly_answer_record", { day: "Mon", answer: "Drop" });
    expect(second.details).toMatchObject({ ok: false, reason: "already-recorded" });
    expect(readAnswers()).toHaveLength(1);
    expect(readAnswers()[0].answer).toBe("Keep");
  });

  it("normalises the day spelling when recording", async () => {
    writePacket(packet());
    await call("weekly_answer_record", { day: "monday", answer: "Keep" });
    expect(readAnswers()[0].day).toBe("Mon");
    expect((await call("weekly_slice_today")).details.reason).toBe("already-answered");
  });

  it("refuses an invalid day, an unknown slice, and an empty answer", async () => {
    writePacket(packet());
    expect((await call("weekly_answer_record", { day: "Sat", answer: "x" })).details.reason).toBe("invalid-day");
    expect((await call("weekly_answer_record", { day: "Fri", answer: "" })).details.reason).toBe("empty-answer");
    writePacket({ ...packet(), slices: [packet().slices[0]] }); // only Mon now
    expect((await call("weekly_answer_record", { day: "Tue", answer: "x" })).details.reason).toBe("unknown-slice");
  });

  it("writes answers with owner-only permissions", async () => {
    writePacket(packet());
    await call("weekly_answer_record", { day: "Mon", answer: "Keep" });
    expect(fs.statSync(answersFile()).mode & 0o777).toBe(0o600);
  });

  it("refuses to record without a packet", async () => {
    const r = await call("weekly_answer_record", { day: "Mon", answer: "Keep" });
    expect(r.details).toMatchObject({ ok: false, reason: "packet-missing" });
  });
});

describe("weekly-review capability registration", () => {
  const baseContext = {
    agent: { id: "assistant", dir: "/tmp/assistant", manifest: { name: "assistant" } },
    workspace: "/tmp/assistant",
    vaultDir: "/tmp/vault",
    scheduler: {},
    chat: { transport: "telegram", chatId: "1" },
  } as unknown as CapabilityContext;

  it("is opt-in, exposes both tools and a prompt that enforces one message per day", () => {
    const definition = CAPABILITY_REGISTRY.find((entry) => entry.id === "weekly-review")!;
    expect(definition).toMatchObject({ defaultEnabled: false, tools: ["weekly_slice_today", "weekly_answer_record"] });
    expect(definition.prompt).toContain("ask_user");
    expect(definition.prompt).toContain("at most one weekly-review message per day");
    expect(definition.prompt).toContain("never applies a decision");
    expect(definition.prompt).toMatch(/Never apply decisions/);
    expect(resolveCapabilities(baseContext, CAPABILITY_REGISTRY).ids).not.toContain("weekly-review");
  });

  it("is absent when the packet file does not exist", () => {
    const definition = CAPABILITY_REGISTRY.find((entry) => entry.id === "weekly-review")!;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-weekly-caps-"));
    try {
      const ctx = { ...baseContext, weeklyReview: { dataDir } } as CapabilityContext;
      const resolved = resolveCapabilities(ctx, CAPABILITY_REGISTRY, ["weekly-review"]);
      expect(resolved.ids).toEqual([]);
      expect(resolved.unavailable).toContain("weekly-review");
      expect(resolved.tools).not.toContain("weekly_slice_today");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("becomes available once current.json exists", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-weekly-caps-"));
    try {
      fs.mkdirSync(path.join(dataDir, WEEKLY_REVIEW_DIR), { recursive: true });
      fs.writeFileSync(path.join(dataDir, WEEKLY_REVIEW_DIR, "current.json"), "{}");
      const ctx = { ...baseContext, weeklyReview: { dataDir } } as CapabilityContext;
      const resolved = resolveCapabilities(ctx, CAPABILITY_REGISTRY, ["weekly-review"]);
      expect(resolved.ids).toEqual(["weekly-review"]);
      expect(resolved.tools).toEqual(["weekly_slice_today", "weekly_answer_record"]);
      expect(resolved.prompt).toContain("weekly_slice_today");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
