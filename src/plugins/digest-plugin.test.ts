import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { scheduledDigestBrief } from "../core/digest-contract.js";
import { digestPlugin } from "./digest-plugin.js";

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

describe("digest verdict plugin (bd pibot-jiqv)", () => {
  let agentDir: string;
  let tools: Map<string, Tool>;
  const NOW = Date.UTC(2026, 10, 5, 7, 7); // Nov 5 08:07 CET

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-digest-"));
    const { pi, tools: t } = captureTools();
    factoryOf(digestPlugin({ agentId: "knower", agentDir, now: () => NOW }))(pi);
    tools = t;
  });
  afterEach(() => { fs.rmSync(agentDir, { recursive: true, force: true }); });

  const call = (name: string, subjects: unknown[]) =>
    tools.get(name)!.execute("t", { subjects }) as Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>;

  it("refuses to call a still-running search a thin day, and says so in plain words", async () => {
    const r = await call("digest_verdict", [
      { subject: "agentic-coding", state: "running", note: "researcher still scraping" },
    ]);
    expect(r.details.verdict).toBe("unavailable");
    expect(r.content[0].text).toContain("NOT a thin day");
    expect(r.content[0].text).not.toContain("Thin wire");
    expect(r.content[0].text).toContain("agentic-coding: search still running — researcher still scraping");
    expect(r.content[0].text).toContain("do not call the day thin");
  });

  it("states a genuinely quiet day as thin when every search completed", async () => {
    const r = await call("digest_verdict", [
      { subject: "a", state: "completed", qualified: 0 },
      { subject: "b", state: "completed", qualified: 0 },
    ]);
    expect(r.details.verdict).toBe("thin");
    expect(r.content[0].text).toContain("Thin wire — all 2 subject(s) searched, nothing met the inclusion bar.");
  });

  it("treats an omitted qualified count on a completed search as zero, not as unproven", async () => {
    const r = await call("digest_verdict", [{ subject: "a", state: "completed" }]);
    expect(r.details.verdict).toBe("thin");
  });

  it("keeps qualified counts only for completed searches, so a running subject cannot inflate a drop", async () => {
    const r = await call("digest_verdict", [
      { subject: "a", state: "completed", qualified: 2 },
      { subject: "b", state: "running", qualified: 9 },
    ]);
    expect(r.details.verdict).toBe("partial");
    expect(r.details.covered).toEqual(["a"]);
    expect(r.content[0].text).toContain("b: search still running");
  });

  it("says nothing-to-do for an empty registry instead of reporting a quiet day", async () => {
    const r = await call("digest_verdict", []);
    expect(r.details.verdict).toBe("skipped");
    expect(r.content[0].text).toBe("No active research subjects — nothing searched.\nverdict: skipped");
  });

  it("persists the verdict under state/ with owner-only permissions", async () => {
    await call("digest_verdict", [{ subject: "a", state: "completed", qualified: 1 }]);
    const file = path.join(agentDir, "state", "digest-verdict.json");
    expect(fs.existsSync(file)).toBe(true);
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(stored).toMatchObject({ date: "2026-11-05", view: { verdict: "drop" } });
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it("upgrades an unavailable digest from the late result without searching again", async () => {
    await call("digest_verdict", [{ subject: "a", state: "running" }]);
    const r = await call("digest_late_result", [{ subject: "a", state: "completed", qualified: 2 }]);
    expect(r.details).toMatchObject({ ok: true, changed: true, resubmitted: false, verdict: "drop" });
    expect(r.content[0].text).toContain("unavailable → drop");
    expect(r.content[0].text).toContain("No subject was searched twice; the earlier report stands as sent.");
  });

  it("turns a partial digest into thin when the late search really did come back empty", async () => {
    await call("digest_verdict", [
      { subject: "a", state: "completed", qualified: 0 },
      { subject: "b", state: "running" },
    ]);
    const r = await call("digest_late_result", [
      { subject: "a", state: "completed", qualified: 0 },
      { subject: "b", state: "completed", qualified: 0 },
    ]);
    expect(r.details).toMatchObject({ changed: true, resubmitted: false, verdict: "thin" });
    expect(r.content[0].text).toContain("partial → thin");
    expect(r.content[0].text).toContain("the searches finished with nothing qualified");
  });

  it("reports no change and no resubmission when the late result matches what was already recorded", async () => {
    await call("digest_verdict", [{ subject: "a", state: "completed", qualified: 1 }]);
    const r = await call("digest_late_result", [{ subject: "a", state: "completed", qualified: 1 }]);
    expect(r.details).toMatchObject({ changed: false, resubmitted: false, verdict: "drop" });
    expect(r.content[0].text).toContain("Nothing was searched again.");
  });

  it("refuses to reconcile when no earlier verdict was recorded, instead of inventing one", async () => {
    const r = await call("digest_late_result", [{ subject: "a", state: "completed", qualified: 1 }]);
    expect(r.details).toMatchObject({ ok: false, reason: "no-previous-verdict" });
    expect(r.content[0].text).toContain("nothing to reconcile");
  });

  it("keeps the earlier verdict on disk when the late result changes nothing", async () => {
    await call("digest_verdict", [{ subject: "a", state: "completed", qualified: 1 }]);
    const file = path.join(agentDir, "state", "digest-verdict.json");
    const before = fs.readFileSync(file, "utf8");
    await call("digest_late_result", [{ subject: "a", state: "completed", qualified: 1 }]);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
});

describe("scheduled digest contract (bd pibot-sfsv)", () => {
  let agentDir: string;
  let tools: Map<string, Tool>;
  const NOW = Date.UTC(2026, 10, 15, 7, 8, 30); // Nov 15 08:08 CET, mid-failed-run
  const CUTOFF = Date.UTC(2026, 10, 15, 7, 0);   // the 8-minute task's actual deadline

  const CONTRACT = {
    workflowId: "sc_igkw5m",
    scope: ["ai-agents", "local-llms"],
    exclusions: ["crypto-noise"],
    cutoffAt: CUTOFF,
    timeZone: "Europe/Berlin",
    authorizedAt: Date.UTC(2026, 10, 14, 20, 0),
    authorization: "scheduled" as const,
  };

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-digest-contract-"));
    const { pi, tools: t } = captureTools();
    factoryOf(digestPlugin({ agentId: "knower", agentDir, now: () => NOW }))(pi);
    tools = t;
  });
  afterEach(() => { fs.rmSync(agentDir, { recursive: true, force: true }); });

  const call = (name: string, args: Record<string, unknown>) =>
    tools.get(name)!.execute("t", args) as Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>;

  it("persists the immutable contract with the verdict", async () => {
    await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "completed", qualified: 2 },
        { subject: "local-llms", state: "completed", qualified: 1 },
      ],
      contract: CONTRACT,
    });
    const stored = JSON.parse(fs.readFileSync(path.join(agentDir, "state", "digest-verdict.json"), "utf8"));
    expect(stored.contract).toMatchObject({ workflowId: "sc_igkw5m", exclusions: ["crypto-noise"] });
    expect(stored.occurrence).toBe("sc_igkw5m@2026-11-15");
    expect(stored.phase).toBe("settled");
  });

  it("reports incomplete coverage as partial, never thin, when a scoped subject was not searched", async () => {
    const r = await call("digest_verdict", {
      subjects: [{ subject: "ai-agents", state: "completed", qualified: 0 }],
      contract: CONTRACT,
    });
    expect(r.details.verdict).toBe("partial");
    expect(r.content[0].text).not.toContain("Thin wire");
    expect(r.content[0].text).toContain("local-llms: in the scheduled scope but not searched");
  });

  it("does not call a valid empty completed scope thin when exclusions were never declared", async () => {
    const { exclusions: _omitted, ...noExclusions } = CONTRACT;
    const r = await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "completed", qualified: 0 },
        { subject: "local-llms", state: "completed", qualified: 0 },
      ],
      contract: noExclusions,
    });
    expect(r.details.verdict).toBe("partial");
    expect(r.content[0].text).toContain("exclusions were never declared");
  });

  it("refuses to record a verdict for a contract that names no workflow", async () => {
    const { workflowId: _drop, ...noWorkflow } = CONTRACT;
    const r = await call("digest_verdict", { subjects: [], contract: noWorkflow });
    expect(r.details).toMatchObject({ ok: false, verdict: "unavailable" });
    expect(r.content[0].text).toContain("contract is incomplete");
    expect(fs.existsSync(path.join(agentDir, "state", "digest-verdict.json"))).toBe(false);
  });

  it("marks a run that stopped to confirm an already authorized scope as a defect, not as research", async () => {
    const r = await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "awaiting_owner", note: "asked to confirm scope" },
        { subject: "local-llms", state: "completed", qualified: 1 },
      ],
      contract: CONTRACT,
    });
    expect(r.details.phase).toBe("owner-wait");
    expect(r.details.verdict).toBe("partial");
    expect(r.content[0].text).toContain("waiting on the owner instead of searching");
    expect(r.content[0].text).toContain("already authorizes this scope");
  });

  it("reports an owner-wait with no completed search as unavailable, never as a quiet day", async () => {
    const r = await call("digest_verdict", {
      subjects: [{ subject: "ai-agents", state: "awaiting_owner" }],
      contract: CONTRACT,
    });
    expect(r.details.verdict).toBe("unavailable");
    expect(r.content[0].text).toContain("NOT a thin day");
  });

  it("rejects a late result that tries to rewrite the authorized scope", async () => {
    await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "running" },
        { subject: "local-llms", state: "running" },
      ],
      contract: CONTRACT,
    });
    const r = await call("digest_late_result", {
      subjects: [{ subject: "ai-agents", state: "completed", qualified: 2 }],
      contract: { ...CONTRACT, scope: ["ai-agents"] },
    });
    expect(r.details).toMatchObject({ ok: false, reason: "contract-mismatch" });
    expect(r.content[0].text).toContain("cannot re-scope or re-authorize");
  });

  it("keeps the recorded scope when a late reply omits a subject", async () => {
    await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "running" },
        { subject: "local-llms", state: "running" },
      ],
      contract: CONTRACT,
    });
    const r = await call("digest_late_result", {
      subjects: [{ subject: "ai-agents", state: "completed", qualified: 2 }],
      contract: CONTRACT,
    });
    expect(r.details).toMatchObject({ ok: true, changed: true, resubmitted: false, verdict: "partial" });
    const stored = JSON.parse(fs.readFileSync(path.join(agentDir, "state", "digest-verdict.json"), "utf8"));
    expect(stored.subjects.map((entry: { subject: string }) => entry.subject)).toEqual(["ai-agents", "local-llms"]);
    expect(stored.subjects[1].state).toBe("running");
  });

  it("upgrades to a real thin day only when the late result completes every scoped subject", async () => {
    await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "completed", qualified: 0 },
        { subject: "local-llms", state: "running" },
      ],
      contract: CONTRACT,
    });
    const r = await call("digest_late_result", {
      subjects: [
        { subject: "ai-agents", state: "completed", qualified: 0 },
        { subject: "local-llms", state: "completed", qualified: 0 },
      ],
      contract: CONTRACT,
    });
    expect(r.details).toMatchObject({ changed: true, resubmitted: false, verdict: "thin" });
  });

  it("tells the caller not to ask for scope confirmation the schedule already grants", async () => {
    await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "running" },
        { subject: "local-llms", state: "running" },
      ],
      contract: CONTRACT,
    });
    const r = await call("digest_scope_check", { subjects: ["ai-agents", "local-llms"], workflowId: "sc_igkw5m" });
    expect(r.details).toMatchObject({ required: false, expired: true, occurrence: "sc_igkw5m@2026-11-15" });
    expect(r.content[0].text).toContain("No scope confirmation needed");
    expect(r.content[0].text).toContain("result window has already closed");
  });

  it("still requires authorization for a subject outside the recorded scope", async () => {
    await call("digest_verdict", {
      subjects: [{ subject: "ai-agents", state: "running" }],
      contract: CONTRACT,
    });
    const r = await call("digest_scope_check", { subjects: ["ai-agents", "wild-new-topic"], workflowId: "sc_igkw5m" });
    expect(r.details).toMatchObject({ decision: "needs-authority", blocked: true, required: true });
    expect(r.content[0].text).toContain("wild-new-topic");
  });

  it("blocks an excluded subject instead of describing it as authorized", async () => {
    await call("digest_verdict", {
      subjects: [{ subject: "ai-agents", state: "running" }],
      contract: CONTRACT,
    });
    const r = await call("digest_scope_check", { subjects: ["crypto-noise"], workflowId: "sc_igkw5m" });
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["crypto-noise"] });
    expect(r.content[0].text).toContain("Scope blocked");
    expect(r.content[0].text).toContain("crypto-noise");
    expect(r.content[0].text).not.toContain("already authorizes");
    expect(r.content[0].text).not.toContain("No scope confirmation needed");
  });

  it("blocks a mixed allowed+excluded request before work even though no confirmation is appropriate", async () => {
    await call("digest_verdict", {
      subjects: [{ subject: "ai-agents", state: "running" }],
      contract: CONTRACT,
    });
    const r = await call("digest_scope_check", { subjects: ["ai-agents", "local-llms", "crypto-noise"], workflowId: "sc_igkw5m" });
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["crypto-noise"] });
    expect(r.content[0].text).not.toContain("already authorizes");
    expect(r.content[0].text).not.toContain("Scope confirmation required");
  });

  it("keeps an excluded subject out of coverage even when the agent searched it", async () => {
    const r = await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "completed", qualified: 1 },
        { subject: "local-llms", state: "completed", qualified: 1 },
        { subject: "crypto-noise", state: "completed", qualified: 9 },
      ],
      contract: CONTRACT,
    });
    expect(r.details.verdict).toBe("partial");
    expect(r.details.coverage).toMatchObject({ excludedSearched: ["crypto-noise"], complete: false });
    expect(r.details.scopeCheck).toMatchObject({ decision: "excluded", blocked: true });
    expect(r.content[0].text).toContain("crypto-noise: excluded by the owner but searched anyway");
  });

  it("keeps an explicitly stated zero from a late reply instead of inheriting the earlier count", async () => {
    await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "completed", qualified: 2 },
        { subject: "local-llms", state: "completed", qualified: 1 },
      ],
      contract: CONTRACT,
    });
    const r = await call("digest_late_result", {
      subjects: [
        { subject: "ai-agents", state: "completed", qualified: 0 },
        { subject: "local-llms", state: "completed", qualified: 0 },
      ],
      contract: CONTRACT,
    });
    expect(r.details).toMatchObject({ changed: true, resubmitted: false, verdict: "thin" });
    const stored = JSON.parse(fs.readFileSync(path.join(agentDir, "state", "digest-verdict.json"), "utf8"));
    expect(stored.subjects.map((entry: { qualified: number }) => entry.qualified)).toEqual([0, 0]);
  });

  it("records one final summary per occurrence instead of duplicating an unchanged settled verdict", async () => {
    const subjects = [
      { subject: "ai-agents", state: "completed", qualified: 2 },
      { subject: "local-llms", state: "completed", qualified: 1 },
    ];
    const first = await call("digest_verdict", { subjects, contract: CONTRACT });
    expect(first.details).toMatchObject({ duplicateSummary: false, settled: true });
    const file = path.join(agentDir, "state", "digest-verdict.json");
    const afterFirst = fs.readFileSync(file, "utf8");

    const second = await call("digest_verdict", { subjects, contract: CONTRACT });
    expect(second.details).toMatchObject({ duplicateSummary: true });
    expect(second.content[0].text).toContain("no duplicate was recorded or sent");
    expect(fs.readFileSync(file, "utf8")).toBe(afterFirst);
  });

  it("does not suppress a changed verdict for the same occurrence", async () => {
    await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "completed", qualified: 2 },
        { subject: "local-llms", state: "running" },
      ],
      contract: CONTRACT,
    });
    const r = await call("digest_verdict", {
      subjects: [
        { subject: "ai-agents", state: "completed", qualified: 2 },
        { subject: "local-llms", state: "completed", qualified: 1 },
      ],
      contract: CONTRACT,
    });
    expect(r.details).toMatchObject({ duplicateSummary: false, verdict: "drop", settled: true });
  });
});

describe("recurring occurrences keep distinct identities (review blocker 1)", () => {
  let agentDir: string;
  let tools: Map<string, Tool>;
  const NOV16 = Date.UTC(2026, 10, 16, 6, 0);
  const NOV17 = Date.UTC(2026, 10, 17, 6, 0);
  const OFFSET = 30 * 60_000;
  const contractFor = (occurrenceAt: number) => ({
    workflowId: "sc_daily",
    scope: ["ai-agents"],
    exclusions: [] as string[],
    occurrenceAt,
    cutoffAt: occurrenceAt + OFFSET,
    timeZone: "Europe/Berlin",
    authorization: "scheduled" as const,
  });

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-digest-recurring-"));
    const { pi, tools: t } = captureTools();
    factoryOf(digestPlugin({ agentId: "knower", agentDir, now: () => NOV16 + 60_000 }))(pi);
    tools = t;
  });
  afterEach(() => { fs.rmSync(agentDir, { recursive: true, force: true }); });

  const call = (name: string, args: Record<string, unknown>) =>
    tools.get(name)!.execute("t", args) as Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>;

  it("keeps the ORIGINAL fire's identity when its late result lands", async () => {
    await call("digest_verdict", {
      subjects: [{ subject: "ai-agents", state: "running" }],
      contract: contractFor(NOV16),
    });
    const r = await call("digest_late_result", {
      subjects: [{ subject: "ai-agents", state: "completed", qualified: 2 }],
      contract: contractFor(NOV16),
    });
    expect(r.details).toMatchObject({ ok: true, changed: true, verdict: "drop" });
    const stored = JSON.parse(fs.readFileSync(path.join(agentDir, "state", "digest-verdict.json"), "utf8"));
    expect(stored.occurrence).toBe("sc_daily@2026-11-16");
    expect(stored.contract.occurrenceAt).toBe(NOV16);
    expect(stored.contract.cutoffAt).toBe(NOV16 + OFFSET);
  });

  it("refuses to fold a later occurrence's result into the original fire", async () => {
    await call("digest_verdict", {
      subjects: [{ subject: "ai-agents", state: "running" }],
      contract: contractFor(NOV16),
    });
    const r = await call("digest_late_result", {
      subjects: [{ subject: "ai-agents", state: "completed", qualified: 2 }],
      contract: contractFor(NOV17),
    });
    expect(r.details).toMatchObject({ ok: false, reason: "contract-mismatch" });
    const stored = JSON.parse(fs.readFileSync(path.join(agentDir, "state", "digest-verdict.json"), "utf8"));
    expect(stored.contract.occurrenceAt).toBe(NOV16);
  });

  it("does not suppress the next occurrence's identical verdict as a duplicate summary", async () => {
    const subjects = [{ subject: "ai-agents", state: "completed", qualified: 0 }];
    const first = await call("digest_verdict", { subjects, contract: contractFor(NOV16) });
    expect(first.details).toMatchObject({ duplicateSummary: false, settled: true });
    const second = await call("digest_verdict", { subjects, contract: contractFor(NOV17) });
    expect(second.details).toMatchObject({ duplicateSummary: false, settled: true });
    const stored = JSON.parse(fs.readFileSync(path.join(agentDir, "state", "digest-verdict.json"), "utf8"));
    expect(stored.occurrence).toBe("sc_daily@2026-11-17");
  });
});

describe("known constraints survive an invalid contract (review blocker 2)", () => {
  let agentDir: string;
  let tools: Map<string, Tool>;
  const NOW = Date.UTC(2026, 10, 15, 7, 8, 30);
  const CUTOFF = Date.UTC(2026, 10, 15, 7, 0);

  const CONTRACT = {
    workflowId: "sc_igkw5m",
    scope: ["agents", "ads"],
    exclusions: ["ads"],
    cutoffAt: CUTOFF,
    timeZone: "Europe/Berlin",
    authorization: "scheduled" as const,
  };

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-digest-known-"));
    const { pi, tools: t } = captureTools();
    factoryOf(digestPlugin({ agentId: "knower", agentDir, now: () => NOW }))(pi);
    tools = t;
  });
  afterEach(() => { fs.rmSync(agentDir, { recursive: true, force: true }); });

  const call = (name: string, args: Record<string, unknown>) =>
    tools.get(name)!.execute("t", args) as Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>;

  it("blocks an excluded subject when the deadline is invalid instead of asking to authorize it", async () => {
    const r = await call("digest_scope_check", {
      subjects: ["ads"],
      contract: { ...CONTRACT, cutoffAt: Number.NaN },
    });
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["ads"], contractUsable: false });
    expect(r.details.gapCodes).toContain("no-cutoff");
    expect(r.content[0].text).toContain("Scope blocked");
    expect(r.content[0].text).not.toContain("Scope confirmation required");
  });

  it("blocks an excluded subject when the timezone is unknown", async () => {
    const r = await call("digest_scope_check", {
      subjects: ["ads"],
      contract: { ...CONTRACT, timeZone: "Mars/Olympus" },
    });
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["ads"] });
    expect(r.details.gapCodes).toContain("invalid-timezone");
    expect(r.content[0].text).toContain("Scope blocked");
  });

  it("blocks an excluded subject when the scope contradicts the exclusion", async () => {
    const r = await call("digest_scope_check", { subjects: ["ads"], contract: CONTRACT });
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false });
    expect(r.details.gapCodes).toContain("scope-exclusion-conflict");
    expect(r.content[0].text).not.toContain("already authorizes");
  });

  it("keeps a mixed allowed+excluded request blocked for an invalid contract", async () => {
    const r = await call("digest_scope_check", {
      subjects: ["agents", "ads"],
      contract: { ...CONTRACT, cutoffAt: Number.NaN },
    });
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["ads"] });
    expect(r.content[0].text).not.toContain("Scope confirmation required");
  });

  it("blocks exclusions-only input without inventing a scope", async () => {
    const { workflowId: _w, scope: _s, ...exclusionsOnly } = CONTRACT;
    const r = await call("digest_scope_check", { subjects: ["ads"], contract: exclusionsOnly });
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["ads"] });
    expect(r.details.gapCodes).toContain("no-scope");
  });

  it("still asks for an unrecorded subject when the contract is invalid", async () => {
    const r = await call("digest_scope_check", {
      subjects: ["brand-new"],
      contract: { ...CONTRACT, cutoffAt: Number.NaN },
    });
    expect(r.details).toMatchObject({ decision: "needs-authority", blocked: true, required: true });
    expect(r.content[0].text).toContain("Scope confirmation required");
  });

  it("keeps the recorded exclusion visible when a verdict is refused for an invalid deadline", async () => {
    const r = await call("digest_verdict", {
      subjects: [{ subject: "ads", state: "completed", qualified: 1 }],
      contract: { ...CONTRACT, cutoffAt: Number.NaN },
    });
    expect(r.details).toMatchObject({ ok: false, verdict: "unavailable" });
    expect(r.details.gapCodes).toContain("no-cutoff");
    expect(r.details.scopeCheck).toMatchObject({ decision: "excluded", blocked: true });
    expect(r.content[0].text).toContain("Scope blocked");
  });

  it("does not record a verdict for an invalid contract", async () => {
    await call("digest_verdict", {
      subjects: [{ subject: "ads", state: "completed", qualified: 1 }],
      contract: { ...CONTRACT, timeZone: "Mars/Olympus" },
    });
    expect(fs.existsSync(path.join(agentDir, "state", "digest-verdict.json"))).toBe(false);
  });

  it("keeps the fixed valid-contract exclusion behavior unchanged", async () => {
    // a valid contract with a non-conflicting exclusion still blocks the excluded subject
    const valid = { ...CONTRACT, scope: ["agents"] };
    const r = await call("digest_scope_check", { subjects: ["ads"], contract: valid });
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["ads"], contractUsable: true });
    expect(r.details.gapCodes).toEqual([]);
    expect(r.details.occurrence).toBe("sc_igkw5m@2026-11-15");
  });
});

// bd pibot-sfsv review: direct execute() calls bypass the registered tool schema, so they cannot
// catch a contract the fired brief emits but the tool refuses to accept. These tests validate the
// ACTUAL registered `tool.parameters` (TypeBox) before executing — the same boundary the runtime
// applies to a model tool call.
describe("registered tool schemas accept the fired brief and reject malformed contracts (review blocker 3)", () => {
  let agentDir: string;
  let tools: Map<string, Tool>;
  const NOW = Date.UTC(2026, 10, 15, 7, 8, 30);
  const CUTOFF = Date.UTC(2026, 10, 15, 7, 0);

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-digest-schema-"));
    const { pi, tools: t } = captureTools();
    factoryOf(digestPlugin({ agentId: "knower", agentDir, now: () => NOW }))(pi);
    tools = t;
  });
  afterEach(() => { fs.rmSync(agentDir, { recursive: true, force: true }); });

  const paramsOf = (name: string) => tools.get(name)!.parameters;
  const accepts = (name: string, params: unknown) => Value.Check(paramsOf(name), params);
  const execute = (name: string, params: Record<string, unknown>) =>
    tools.get(name)!.execute("t", params) as Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }>;

  it("accepts an exclusions-only contract and still blocks the excluded subject", async () => {
    const params = { subjects: ["ads"], contract: { exclusions: ["ads"] } };
    expect(accepts("digest_scope_check", params)).toBe(true);
    const r = await execute("digest_scope_check", params);
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["ads"] });
    expect(r.content[0].text).toContain("Scope blocked");
    expect(r.content[0].text).not.toContain("already authorizes");
  });

  it("accepts an incomplete brief without a deadline and fails closed while honoring exclusions", async () => {
    // Exactly the object the run in the audit could not pass: workflow, scope, exclusions,
    // occurrence and timezone are recorded but the deadline was never captured.
    const contract = {
      workflowId: "daily",
      scope: ["agents"],
      exclusions: ["ads"],
      occurrenceAt: 1_794_808_800_000,
      timeZone: "Europe/Berlin",
    };
    const params = { subjects: ["ads"], contract };
    expect(accepts("digest_scope_check", params)).toBe(true);
    const r = await execute("digest_scope_check", params);
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["ads"], contractUsable: false });
    expect(r.details.gapCodes).toContain("no-cutoff");
    expect(r.content[0].text).toContain("Scope blocked");
  });

  it("accepts a brief missing BOTH deadline and timezone and does not certify the recorded scope", async () => {
    const contract = { workflowId: "daily", scope: ["agents"], exclusions: ["ads"], occurrenceAt: 1_794_808_800_000 };
    const blocked = { subjects: ["ads"], contract };
    expect(accepts("digest_scope_check", blocked)).toBe(true);
    const r = await execute("digest_scope_check", blocked);
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true });
    expect(r.details.gapCodes).toEqual(expect.arrayContaining(["no-cutoff", "no-timezone"]));

    // An in-scope, non-excluded subject cannot be certified from an incomplete record: it fails closed.
    const inside = { subjects: ["agents"], contract };
    expect(accepts("digest_scope_check", inside)).toBe(true);
    const failClosed = await execute("digest_scope_check", inside);
    expect(failClosed.details).toMatchObject({ decision: "needs-authority", blocked: true, required: true });
    expect(failClosed.content[0].text).toContain("incomplete");
  });

  it("passes the object emitted by scheduledDigestBrief to digest_scope_check unchanged", async () => {
    // The brief is the production seam: whatever JSON it emits must be accepted verbatim. This is
    // the object the agent is told to pass, including its extra `gaps` field.
    const brief = scheduledDigestBrief({
      id: "sc_incomplete",
      dueAt: NOW,
      digest: { scope: ["agents"], exclusions: ["ads"], timeZone: "Europe/Berlin" },
    })!;
    const line = brief.split("\n").find((entry) => entry.includes('"gaps"'));
    expect(line).toBeDefined();
    const contract = JSON.parse(line!.replace("[digest-contract] ", ""));
    const params = { subjects: ["ads"], contract };
    expect(accepts("digest_scope_check", params)).toBe(true);
    const r = await execute("digest_scope_check", params);
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, excluded: ["ads"] });
  });

  it("accepts a complete allowed contract and authorizes it", async () => {
    const contract = { workflowId: "sc_ok", scope: ["agents"], exclusions: ["ads"], cutoffAt: CUTOFF, timeZone: "Europe/Berlin" };
    const params = { subjects: ["agents"], contract };
    expect(accepts("digest_scope_check", params)).toBe(true);
    const r = await execute("digest_scope_check", params);
    expect(r.details).toMatchObject({ decision: "authorized", blocked: false, required: false, contractUsable: true, gapCodes: [] });
    expect(r.content[0].text).toContain("No scope confirmation needed");
  });

  it("accepts a complete but FORBIDDEN contract and blocks the excluded subject", async () => {
    // A scope/exclusion conflict is structurally valid at the schema boundary; the normalizer is
    // what refuses it. The known prohibition still wins.
    const contract = { workflowId: "sc_bad", scope: ["agents", "ads"], exclusions: ["ads"], cutoffAt: CUTOFF, timeZone: "Europe/Berlin" };
    const params = { subjects: ["ads"], contract };
    expect(accepts("digest_scope_check", params)).toBe(true);
    const r = await execute("digest_scope_check", params);
    expect(r.details).toMatchObject({ decision: "excluded", blocked: true, required: false, contractUsable: false });
    expect(r.details.gapCodes).toContain("scope-exclusion-conflict");
    expect(r.content[0].text).not.toContain("No scope confirmation needed");
  });

  it("rejects malformed contract field types at the schema boundary", () => {
    const malformed = [
      { subjects: ["agents"], contract: { scope: "agents" } },
      { subjects: ["agents"], contract: { cutoffAt: "later" } },
      { subjects: ["agents"], contract: { exclusions: [1] } },
      { subjects: ["agents"], contract: { workflowId: 42 } },
      { subjects: ["agents"], contract: { authorization: "admin" } },
      { subjects: "agents" },
    ];
    for (const params of malformed) {
      expect(accepts("digest_scope_check", params), JSON.stringify(params)).toBe(false);
    }
  });

  it("accepts a partial contract at digest_verdict only to refuse a verdict and keep the prohibition", async () => {
    const params = {
      subjects: [{ subject: "ads", state: "completed", qualified: 1 }],
      contract: { workflowId: "daily", scope: ["agents"], exclusions: ["ads"], timeZone: "Europe/Berlin" },
    };
    expect(accepts("digest_verdict", params)).toBe(true);
    const r = await execute("digest_verdict", params);
    expect(r.details).toMatchObject({ ok: false, verdict: "unavailable" });
    expect(r.details.gapCodes).toContain("no-cutoff");
    expect(r.details.scopeCheck).toMatchObject({ decision: "excluded", blocked: true });
    expect(fs.existsSync(path.join(agentDir, "state", "digest-verdict.json"))).toBe(false);
  });

  it("accepts a complete contract at digest_verdict and digest_late_result, but refuses a partial late one", async () => {
    const contract = { workflowId: "sc_late", scope: ["agents"], exclusions: ["ads"], cutoffAt: CUTOFF, timeZone: "Europe/Berlin" };
    const verdictParams = { subjects: [{ subject: "agents", state: "running" }], contract };
    expect(accepts("digest_verdict", verdictParams)).toBe(true);
    await execute("digest_verdict", verdictParams);

    const late = { subjects: [{ subject: "agents", state: "completed", qualified: 2 }], contract };
    expect(accepts("digest_late_result", late)).toBe(true);
    const ok = await execute("digest_late_result", late);
    expect(ok.details).toMatchObject({ ok: true, changed: true, resubmitted: false, verdict: "drop" });

    // An incomplete late contract is accepted structurally so the tool can refuse it explicitly
    // rather than the schema erroring first; reconciliation still requires the complete contract.
    const partialLate = { subjects: [{ subject: "agents", state: "completed", qualified: 2 }], contract: { workflowId: "sc_late", scope: ["agents"], exclusions: ["ads"] } };
    expect(accepts("digest_late_result", partialLate)).toBe(true);
    const refused = await execute("digest_late_result", partialLate);
    expect(refused.details).toMatchObject({ ok: false, reason: "contract-mismatch" });
    expect(refused.content[0].text).toContain("cannot re-scope or re-authorize");
  });
});
