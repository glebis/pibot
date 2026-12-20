import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Scheduler } from "../core/scheduler.js";
import { nextDailyAt } from "../core/util.js";
import { schedulerPlugin } from "./scheduler-plugin.js";

function factoryOf(ext: InlineExtension): (pi: ExtensionAPI) => void {
  return typeof ext === "function" ? ext : ext.factory;
}

type Tool = ToolDefinition & { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }> };

function captureTools(): { pi: ExtensionAPI; tools: Map<string, Tool> } {
  const tools = new Map<string, Tool>();
  const pi = {
    registerTool: (t: ToolDefinition) => tools.set(t.name, t as Tool),
    registerCommand: vi.fn(),
    on: vi.fn(),
  } as unknown as ExtensionAPI;
  return { pi, tools };
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pibot-sched-"));
}

describe("scheduler plugin", () => {
  let dataDir: string;
  let scheduler: Scheduler;

  beforeEach(() => {
    dataDir = tmpDir();
    scheduler = new Scheduler(dataDir, () => {});
  });

  afterEach(() => {
    scheduler.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function pluginFor(agentId = "a1", chat = { transport: "test", chatId: "c1" }) {
    const tools = new Map<string, Tool>();
    const api = {
      registerTool: (t: ToolDefinition) => tools.set(t.name, t as Tool),
      registerCommand: vi.fn(),
      on: vi.fn(),
    } as unknown as ExtensionAPI;
    factoryOf(schedulerPlugin({ scheduler, agentId, chat }))(api);
    return { tools };
  }

  it("registers all scheduling tools", () => {
    const { tools } = pluginFor();
    for (const name of ["schedule_create", "schedule_list", "schedule_cancel", "schedule_resume", "snooze", "promise_make", "promise_keep"]) {
      expect(tools.has(name)).toBe(true);
    }
  });

  it("shows the last occurrence's run id and direct-delivery receipt (bd pibot-0xpf.5)", async () => {
    const { tools } = pluginFor();
    const job = scheduler.create({
      agentId: "a1", chat: { transport: "test", chatId: "c1" }, title: "daily digest",
      kind: "subject", dueAt: Date.now() + 3600_000, wake: "normal", delivery: "direct",
    });
    job.lastRunId = "scrun_test1";
    job.lastAttemptAt = Date.now() - 60_000;
    job.lastReceipt = { messageId: 987, peer: "test:c1", evidence: "ack" };
    const listed = (await tools.get("schedule_list")!.execute("l1", {})).content[0].text;
    expect(listed).toContain("last run scrun_test1");
    expect(listed).toContain("msg 987");
    expect(listed).toContain("(ack)");
  });

  // bd pibot-cida: a one-shot research scan due Wed 16 Dec 2026 10:00 Europe/Berlin was
  // reported as a Tuesday "publication slot". Synthetic fixture only — no live store.
  describe("scan-only item reporting (pibot-cida)", () => {
    const SCAN_DUE = Date.parse("2026-12-16T09:00:00.000Z"); // 10:00 CET

    function scanOnlyJob() {
      const job = scheduler.create({
        agentId: "a1", chat: { transport: "test", chatId: "c1" }, title: "Research scan",
        detail: "biweekly RESEARCH SCAN — deliver for review; publish only after the owner says «публикуй»",
        kind: "task", dueAt: Date.now() + 3600_000, wake: "normal", delivery: "agent",
        digest: { timeZone: "Europe/Berlin", authorization: "scheduled" },
      });
      job.dueAt = SCAN_DUE; // fixed absolute fixture, independent of the test clock
      return job;
    }

    it("lists the canonical absolute weekday, date, 24 h time and zone", async () => {
      const { tools } = pluginFor();
      scanOnlyJob();
      const listed = (await tools.get("schedule_list")!.execute("l1", {})).content[0].text as string;
      expect(listed).toContain("Wed 2026-12-16 10:00 Europe/Berlin");
      expect(listed).not.toMatch(/\bTue\b/);
    });

    it("reports recurrence from the stored repeat, not from prose that says biweekly", async () => {
      const { tools } = pluginFor();
      const job = scanOnlyJob();
      const listed = (await tools.get("schedule_list")!.execute("l1", {})).content[0].text as string;
      expect(job.repeat).toBeUndefined();
      expect(listed).toContain("one-shot");
      expect(listed).not.toContain("↻");
    });

    it("never presents a scan-only item as an approved publication slot", async () => {
      const { tools } = pluginFor();
      const job = scanOnlyJob();
      const listed = (await tools.get("schedule_list")!.execute("l1", {})).content[0].text as string;
      expect(listed).toContain("Schedule metadata alone");
      expect(listed).toContain("does not establish owner approval");
      expect(listed.split("\n").filter((l) => l.startsWith("- [")).join("\n")).not.toMatch(/approved|published/i);
      // listing is read-only: nothing about the stored job changed
      expect(job).toMatchObject({ status: "pending", dueAt: SCAN_DUE, kind: "task", delivery: "agent" });
      expect(job.repeat).toBeUndefined();
    });

    // Review finding: the old note categorically said "none of these is an approved publication
    // slot", which denied an approval that may exist in the canonical approval record/context.
    it("neither denies an externally recorded approval nor asserts one from schedule prose", async () => {
      const { tools } = pluginFor();
      scanOnlyJob(); // approval-required scan
      const approved = scheduler.create({
        agentId: "a1", chat: { transport: "test", chatId: "c1" }, title: "Publish approved draft",
        detail: "owner approved this draft in the review thread; publish at the slot",
        kind: "task", dueAt: Date.now() + 7200_000, wake: "normal", delivery: "agent",
        digest: { timeZone: "Europe/Berlin", authorization: "scheduled" },
      });
      const listed = (await tools.get("schedule_list")!.execute("l1", {})).content[0].text as string;
      expect(listed).toContain("Publish approved draft");
      expect(listed).toContain("Research scan");
      // no categorical denial of approval held elsewhere
      expect(listed).not.toMatch(/none of these is an approved/i);
      expect(listed).not.toMatch(/no schedule records owner approval/i);
      // one constant note for both items: points at the canonical record, adds no verdict per item
      expect(listed).toContain("check the canonical approval record or conversation context");
      expect(listed.match(/Schedule metadata alone/g)).toHaveLength(1);
      const lines = listed.split("\n").filter((l) => l.startsWith("- ["));
      const scanLine = lines.find((l) => l.includes("Research scan"))!;
      const pubLine = lines.find((l) => l.includes("Publish approved draft"))!;
      // item lines only echo stored title/detail; the host adds no approval status of its own
      expect(scanLine).not.toMatch(/approved/i);
      expect(pubLine.replace(approved.title, "").replace(approved.detail!, "")).not.toMatch(/approv/i);
      expect(approved).toMatchObject({ status: "pending", kind: "task", delivery: "agent" });
    });

    it("keeps explicit recurrence visible and unchanged", async () => {
      const { tools } = pluginFor();
      const res = await tools.get("schedule_create")!.execute("t1", { title: "standup", when: "daily at 08:00", kind: "reminder" });
      expect(res.content[0].text).toContain("repeats daily at 08:00");
      const job = scheduler.list("a1").find((j) => j.title === "standup")!;
      expect(job.repeat).toEqual({ dailyAt: "08:00" });
      expect(res.content[0].text).toMatch(/\[(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} 08:00 /);
    });
  });

  it("schedule_create accepts wake:'notify' for awareness-only task wakes", async () => {
    const { tools } = pluginFor();
    const res = await tools.get("schedule_create")!.execute("t1", {
      title: "proactive scorecard", when: "tomorrow 9am", kind: "task", delivery: "agent", wake: "notify",
    });
    expect(res.content[0].text).toContain("notify-only");
    const job = scheduler.list().find((j) => j.title === "proactive scorecard");
    expect(job?.wake).toBe("notify");
    expect(job?.delivery).toBe("agent");
  });

  it("persists a structured digest contract with the schedule", async () => {
    const { tools } = pluginFor();
    const cutoff = Date.now() + 3600_000;
    await tools.get("schedule_create")!.execute("t1", {
      title: "daily research digest", when: "in 1h", kind: "task", delivery: "agent",
      digestScope: ["ai-agents", "local-llms"],
      digestExclusions: ["crypto-noise"],
      digestCutoffAt: cutoff,
      digestTimeZone: "Europe/Berlin",
    });
    const job = scheduler.list().find((j) => j.title === "daily research digest");
    expect(job?.digest).toEqual({
      scope: ["ai-agents", "local-llms"],
      exclusions: ["crypto-noise"],
      cutoffAt: cutoff,
      timeZone: "Europe/Berlin",
    });
  });

  it("does not invent an empty exclusion list when none was captured", async () => {
    const { tools } = pluginFor();
    const cutoff = Date.now() + 3600_000;
    await tools.get("schedule_create")!.execute("t1", {
      title: "digest without exclusions", when: "in 1h", kind: "task", delivery: "agent",
      digestScope: ["ai-agents"],
      digestCutoffAt: cutoff,
      digestTimeZone: "Europe/Berlin",
    });
    const job = scheduler.list().find((j) => j.title === "digest without exclusions");
    expect(job?.digest?.exclusions).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(job?.digest ?? {}, "exclusions")).toBe(false);
  });

  it("keeps an explicitly empty exclusion list as the owner's decision", async () => {
    const { tools } = pluginFor();
    await tools.get("schedule_create")!.execute("t1", {
      title: "digest with no exclusions", when: "in 1h", kind: "task", delivery: "agent",
      digestScope: ["ai-agents"], digestExclusions: [],
      digestCutoffAt: Date.now() + 3600_000, digestTimeZone: "Europe/Berlin",
    });
    const job = scheduler.list().find((j) => j.title === "digest with no exclusions");
    expect(job?.digest?.exclusions).toEqual([]);
  });

  it("converts an absolute deadline on a RECURRING digest into a per-occurrence policy", async () => {
    const { tools } = pluginFor();
    // The absolute deadline must fall after the first occurrence it is authored against.
    const firstFire = nextDailyAt("07:00");
    await tools.get("schedule_create")!.execute("t1", {
      title: "daily digest", when: "daily at 07:00", kind: "task", delivery: "agent",
      digestScope: ["ai-agents"], digestExclusions: ["ads"],
      digestCutoffAt: firstFire + 30 * 60_000, digestTimeZone: "Europe/Berlin",
    });
    const job = scheduler.list().find((j) => j.title === "daily digest")!;
    expect(job.repeat?.dailyAt).toBe("07:00");
    expect(job.dueAt).toBe(firstFire);
    expect(job.digest?.cutoffOffsetMs).toBe(30 * 60_000);
    // the one absolute instant is never persisted on a recurring row
    expect(job.digest?.cutoffAt).toBeUndefined();
  });

  it("records no absolute deadline for a recurring digest without a derivable policy", async () => {
    const { tools } = pluginFor();
    const before = Date.now();
    await tools.get("schedule_create")!.execute("t1", {
      title: "recurring digest without policy", when: "daily at 07:00", kind: "task", delivery: "agent",
      digestScope: ["ai-agents"], digestExclusions: [],
      // already in the past relative to the next fire → no offset can be derived
      digestCutoffAt: before - 60_000, digestTimeZone: "Europe/Berlin",
    });
    const job = scheduler.list().find((j) => j.title === "recurring digest without policy")!;
    expect(job.digest?.cutoffOffsetMs).toBeUndefined();
    expect(job.digest?.cutoffAt).toBeUndefined();
    expect(job.digest?.exclusions).toEqual([]);
  });

  it("shows and resumes an automatically paused schedule", async () => {
    const { tools } = pluginFor();
    const job = scheduler.create({
      agentId: "a1", chat: { transport: "test", chatId: "c1" }, title: "daily check-in",
      kind: "reminder", dueAt: Date.now() + 3600_000, repeat: { everyMs: 15 * 60_000 },
      wake: "normal", delivery: "direct",
    });
    job.status = "paused";
    job.lastDeliveryError = "transport unavailable";

    const listed = await tools.get("schedule_list")!.execute("t1", {});
    expect(listed.content[0].text).toContain("PAUSED");
    expect(listed.content[0].text).toContain("transport unavailable");

    const resumed = await tools.get("schedule_resume")!.execute("t2", { id: job.id });
    expect(resumed.content[0].text).toContain("Resumed");
    expect(job.status).toBe("pending");
  });

  it("schedule_create parses natural language and creates a card-pending job", async () => {
    const { tools } = pluginFor();
    const res = await tools.get("schedule_create")!.execute("t1", {
      title: "stretch",
      when: "in 20m",
      kind: "reminder",
    });
    expect(res.content[0].text).toContain("Scheduled");
    const job = scheduler.list("a1")[0];
    expect(job.title).toBe("stretch");
    expect(job.dueAt).toBeGreaterThan(Date.now());
    expect(job.cardPending).toBe(true);
    expect(res.details.scheduleId).toBe(job.id);
  });

  it("schedule_create in a task session routes through agent delivery, never the synthetic chat", async () => {
    const { tools } = pluginFor("a1", { transport: "agent", chatId: "task-t1" });
    await tools.get("schedule_create")!.execute("t1", { title: "vault cleanup", when: "in 20m" });
    const job = scheduler.list("a1")[0];
    // "agent" is a session marker, not a transport: persisting it produced jobs that
    // could never route ("delivery transport unavailable: agent"). The job keeps no
    // chat and resolves through the agent's owned chats when it fires.
    expect(job.chat).toEqual({ transport: "", chatId: "" });
    expect(job.delivery).toBe("agent");
  });

  it("schedule_create reports unparseable times as ERROR", async () => {
    const { tools } = pluginFor();
    const res = await tools.get("schedule_create")!.execute("t1", { title: "x", when: "wheneverish" });
    expect(res.content[0].text).toContain("ERROR");
    expect(scheduler.list()).toHaveLength(0);
  });

  it("schedule_create refuses recurring intervals below fifteen minutes", async () => {
    const { tools } = pluginFor();
    const res = await tools.get("schedule_create")!.execute("t1", { title: "nag", when: "every 1m" });
    expect(res.content[0].text).toContain("ERROR");
    expect(res.content[0].text).toContain("15 minutes");
    expect(scheduler.list()).toHaveLength(0);
  });

  it("promise_make preflights both slots instead of creating half a promise", async () => {
    const { tools } = pluginFor();
    for (let i = 0; i < 19; i++) {
      scheduler.create({
        agentId: "a1", chat: { transport: "test", chatId: "c1" }, title: `existing ${i}`,
        kind: "reminder", dueAt: Date.now() + 3600_000 + i, wake: "normal", delivery: "direct",
      });
    }
    const res = await tools.get("promise_make")!.execute("t1", { title: "send report", deadline: "in 3d" });
    expect(res.content[0].text).toContain("ERROR");
    expect(res.content[0].text).toContain("2 free");
    expect(scheduler.list("a1")).toHaveLength(19);
  });

  it("important wake and agent delivery are recorded", async () => {
    const { tools } = pluginFor();
    await tools.get("schedule_create")!.execute("t1", { title: "meds", when: "tomorrow 9am", wake: "important", delivery: "agent" });
    const job = scheduler.list("a1")[0];
    expect(job.wake).toBe("important");
    expect(job.delivery).toBe("agent");
  });

  it("snooze tool snoozes the agent rhythm", async () => {
    const { tools } = pluginFor();
    const res = await tools.get("snooze")!.execute("t1", { duration: "2h" });
    expect(res.content[0].text).toContain("Snoozed");
    expect(scheduler.snoozeState("a1")?.until).toBeGreaterThan(Date.now() + 3600e3 - 5000);
  });

  it("snooze tool errors on unparseable duration", async () => {
    const { tools } = pluginFor();
    const res = await tools.get("snooze")!.execute("t1", { duration: "forever and ever amen" });
    expect(res.content[0].text).toContain("ERROR");
  });

  it("schedule_list lists and schedule_cancel cancels", async () => {
    const { tools } = pluginFor();
    await tools.get("schedule_create")!.execute("t1", { title: "stretch", when: "in 20m" });
    const list = await tools.get("schedule_list")!.execute("t1", {});
    expect(list.content[0].text).toContain("stretch");

    const id = scheduler.list("a1")[0].id;
    const cancelled = await tools.get("schedule_cancel")!.execute("t1", { id });
    expect(cancelled.content[0].text).toContain("Cancelled");
    expect(scheduler.list()).toHaveLength(0);
  });

  it("promise_make creates a promise + pre-check sharing a groupId", async () => {
    const { tools } = pluginFor();
    // deadline far enough out that a pre-check fits between now and it
    const res = await tools.get("promise_make")!.execute("t1", { title: "send invoice", deadline: "in 3d", detail: "to Anna" });
    const jobs = scheduler.list("a1").filter((j) => j.kind === "promise");
    expect(jobs).toHaveLength(2);
    const groupId = res.details.groupId as string;
    expect(groupId).toBeTruthy();
    expect(new Set(jobs.map((j) => j.groupId))).toEqual(new Set([groupId]));

    const promise = jobs.find((j) => j.title === "send invoice")!;
    const precheck = jobs.find((j) => j.title.startsWith("pre-check"))!;
    expect(promise.wake).toBe("important");
    expect(promise.delivery).toBe("agent");
    expect(precheck.dueAt).toBeLessThan(promise.dueAt);
    expect(promise.dueAt).toBeGreaterThan(Date.now() + 2 * 86400e3);
  });

  it("promise_keep removes the whole group", async () => {
    const { tools } = pluginFor();
    const res = await tools.get("promise_make")!.execute("t1", { title: "call mum", deadline: "in 3d" });
    const groupId = res.details.groupId as string;
    const kept = await tools.get("promise_keep")!.execute("t1", { id: res.details.promiseId as string, note: "called" });
    expect(kept.content[0].text).toContain("kept");
    expect(scheduler.list("a1").filter((j) => j.groupId === groupId)).toHaveLength(0);
  });
});
