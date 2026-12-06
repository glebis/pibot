import { describe, expect, it } from "vitest";
import {
  ScheduledOutcomeRegistry,
  parseScheduledOutcome,
  scheduledDeliveryDecision,
  scheduledTurnNeedsReceipt,
} from "./scheduled-outcome.js";

describe("scheduled outcome declaration parsing (bd pibot-lv77)", () => {
  it("accepts every structured outcome and a bounded note", () => {
    for (const outcome of ["unchanged", "changed", "blocked", "failed", "decision"]) {
      const parsed = parseScheduledOutcome({ outcome, note: "  a one-line reason  " });
      expect(parsed.ok).toBe(true);
      expect(parsed.declaration).toEqual({ outcome, note: "a one-line reason" });
    }
  });

  it("is case/whitespace tolerant and omits a blank note", () => {
    expect(parseScheduledOutcome({ outcome: "  UNCHANGED  " }).declaration).toEqual({ outcome: "unchanged" });
    expect(parseScheduledOutcome({ outcome: "changed", note: "   " }).declaration).toEqual({ outcome: "changed" });
  });

  it("refuses an unknown or missing outcome (a typo must never be read as unchanged)", () => {
    expect(parseScheduledOutcome({ outcome: "nochange" }).ok).toBe(false);
    expect(parseScheduledOutcome({}).ok).toBe(false);
    expect(parseScheduledOutcome({ outcome: "unchanged", note: "x".repeat(1001) }).ok).toBe(false);
  });
});

describe("scheduled delivery decision (bd pibot-lv77)", () => {
  it("keeps a declared no-op internal, with or without composed text", () => {
    for (const hasText of [true, false]) {
      const decision = scheduledDeliveryDecision({ declaration: { outcome: "unchanged" }, hasText });
      expect(decision).toMatchObject({ suppressFinal: true, skipReceipt: true });
    }
  });

  it("delivers a declared change once, using the composed text when present", () => {
    expect(scheduledDeliveryDecision({ declaration: { outcome: "changed" }, hasText: true }))
      .toMatchObject({ suppressFinal: false, skipReceipt: true });
    expect(scheduledDeliveryDecision({ declaration: { outcome: "changed" }, hasText: true }).hostText).toBeUndefined();
  });

  it("surfaces the declared note when a changed/blocked/failed run wrote no text", () => {
    for (const outcome of ["changed", "blocked", "failed", "decision"] as const) {
      const decision = scheduledDeliveryDecision({ declaration: { outcome, note: "needs you" }, hasText: false });
      expect(decision).toMatchObject({ suppressFinal: false, skipReceipt: true, hostText: "needs you" });
    }
  });

  it("declares something actionable with neither text nor note: the wedge receipt still fires", () => {
    const decision = scheduledDeliveryDecision({ declaration: { outcome: "failed" }, hasText: false });
    expect(decision).toMatchObject({ suppressFinal: false, skipReceipt: false });
  });

  it("treats no declaration as the pre-existing behaviour (never a blanket suppression)", () => {
    const decision = scheduledDeliveryDecision({ hasText: true });
    expect(decision).toMatchObject({ suppressFinal: false, skipReceipt: false });
  });
});

describe("scheduled outcome registry scoping (bd pibot-lv77)", () => {
  it("declares only inside a live scheduled turn", () => {
    const registry = new ScheduledOutcomeRegistry();
    expect(registry.declare("assistant", "telegram:42", { outcome: "unchanged" })).toMatchObject({ ok: false });
    const token = registry.begin("assistant", "telegram:42", { id: "sc1", kind: "task" });
    expect(registry.declare("assistant", "telegram:42", { outcome: "changed", note: "x" })).toMatchObject({ ok: true });
    expect(registry.activeFor("assistant", "telegram:42")?.declaration).toEqual({ outcome: "changed", note: "x" });
    registry.end("assistant", "telegram:42", token);
    expect(registry.activeFor("assistant", "telegram:42")).toBeUndefined();
  });

  it("keys the scope by agent AND chat", () => {
    const registry = new ScheduledOutcomeRegistry();
    registry.begin("assistant", "telegram:42", { id: "sc1", kind: "task" });
    expect(registry.activeFor("assistant", "telegram:99")).toBeUndefined();
    expect(registry.activeFor("other", "telegram:42")).toBeUndefined();
  });

  it("a stale end cannot erase a newer turn's declaration", () => {
    const registry = new ScheduledOutcomeRegistry();
    const first = registry.begin("assistant", "telegram:42", { id: "sc1", kind: "task" });
    const second = registry.begin("assistant", "telegram:42", { id: "sc2", kind: "task" });
    registry.declare("assistant", "telegram:42", { outcome: "changed" });
    registry.end("assistant", "telegram:42", first); // stale token
    expect(registry.activeFor("assistant", "telegram:42")?.jobId).toBe("sc2");
    expect(registry.activeFor("assistant", "telegram:42")?.declaration).toEqual({ outcome: "changed" });
    registry.end("assistant", "telegram:42", second);
    expect(registry.activeFor("assistant", "telegram:42")).toBeUndefined();
  });

  // pibot-93y3 round 3: a reminder/notify wake keeps a per-occurrence receipt, but owns no
  // quiet-outcome contract. An observation-only scope records the terminal message yet
  // REFUSES “unchanged” — the wake must never be allowed to mute itself.
  it("an observation-only scope records the occurrence but refuses a quiet declaration", () => {
    const registry = new ScheduledOutcomeRegistry();
    const token = registry.begin("assistant", "telegram:42", { id: "sc1", kind: "reminder" }, { declarable: false });
    expect(registry.declare("assistant", "telegram:42", { outcome: "unchanged" })).toMatchObject({ ok: false });
    registry.noteTerminal("assistant", "telegram:42", { hasReadableText: false, hasMedia: false });
    expect(registry.snapshot("assistant", "telegram:42")).toEqual({ hasReadableText: false, hasMedia: false });
    registry.end("assistant", "telegram:42", token);
    expect(registry.activeFor("assistant", "telegram:42")).toBeUndefined();
  });
});

// pibot-93y3 finding 1 / finding 2: attempt isolation and observation from THIS occurrence only.
describe("scheduled outcome attempt isolation (pibot-93y3 finding 1)", () => {
  it("a failed attempt's declaration does not mute the successful retry", () => {
    const registry = new ScheduledOutcomeRegistry();
    registry.begin("assistant", "telegram:42", { id: "sc1", kind: "task" });
    registry.declare("assistant", "telegram:42", { outcome: "unchanged" }); // failed attempt declared a no-op
    registry.beginAttempt("assistant", "telegram:42"); // cascade retry
    expect(registry.activeFor("assistant", "telegram:42")?.declaration).toBeUndefined();
    registry.declare("assistant", "telegram:42", { outcome: "failed", note: "retry failed too" });
    expect(registry.activeFor("assistant", "telegram:42")?.declaration).toEqual({ outcome: "failed", note: "retry failed too" });
  });

  it("clears the previous attempt's terminal observation on a retry", () => {
    const registry = new ScheduledOutcomeRegistry();
    registry.begin("assistant", "telegram:42", { id: "sc1", kind: "task" });
    registry.declare("assistant", "telegram:42", { outcome: "unchanged" });
    registry.noteTerminal("assistant", "telegram:42", { hasReadableText: true, hasMedia: false });
    registry.beginAttempt("assistant", "telegram:42");
    expect(registry.snapshot("assistant", "telegram:42")).toBeUndefined();
  });

  it("a declaration from a stale attempt is not attributed to the live attempt", () => {
    const registry = new ScheduledOutcomeRegistry();
    registry.begin("assistant", "telegram:42", { id: "sc1", kind: "task" });
    registry.declare("assistant", "telegram:42", { outcome: "unchanged" });
    registry.beginAttempt("assistant", "telegram:42"); // the previous declaration belongs to attempt 0
    expect(registry.activeFor("assistant", "telegram:42")?.declaration).toBeUndefined();
  });
});

describe("scheduled receipt decision from THIS occurrence (pibot-93y3 finding 2)", () => {
  const unchanged = { outcome: "unchanged" } as const;
  const failed = { outcome: "failed", note: "503" } as const;

  it("suppresses the receipt for a declared no-op", () => {
    const decision = scheduledDeliveryDecision({ declaration: unchanged, hasText: false });
    expect(scheduledTurnNeedsReceipt({ declaration: unchanged, decision, hasReadableText: false, hasMedia: false })).toBe(false);
  });

  it("suppresses the receipt for a declared failure delivered from its note", () => {
    const decision = scheduledDeliveryDecision({ declaration: failed, hasText: false });
    expect(scheduledTurnNeedsReceipt({ declaration: failed, decision, hasReadableText: false, hasMedia: false })).toBe(false);
  });

  it("reports a declared failure with no note and no text (does not silently swallow it)", () => {
    const declaration = { outcome: "failed" } as const;
    const decision = scheduledDeliveryDecision({ declaration, hasText: false });
    expect(scheduledTurnNeedsReceipt({ declaration, decision, hasReadableText: false, hasMedia: false })).toBe(true);
  });

  it("reports a declared failure whose only output is a media marker (not a usable payload)", () => {
    // a media marker was stripped before this point, so hasReadableText is false and no note exists
    const declaration = { outcome: "blocked" } as const;
    const decision = scheduledDeliveryDecision({ declaration, hasText: false });
    expect(scheduledTurnNeedsReceipt({ declaration, decision, hasReadableText: false, hasMedia: true })).toBe(true);
  });

  it("does not report a turn that produced usable current output", () => {
    const decision = scheduledDeliveryDecision({ hasText: true });
    expect(scheduledTurnNeedsReceipt({ decision, hasReadableText: true, hasMedia: false })).toBe(false);
  });

  it("does not invent a wedge for an undeclared media-only turn", () => {
    expect(scheduledTurnNeedsReceipt({ hasReadableText: false, hasMedia: true })).toBe(false);
  });

  it("reports when no terminal observation was recorded at all", () => {
    expect(scheduledTurnNeedsReceipt(undefined)).toBe(true);
  });
});
