import { describe, expect, it } from "vitest";
import {
  ScheduledOutcomeRegistry,
  parseScheduledOutcome,
  scheduledDeliveryDecision,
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
});
