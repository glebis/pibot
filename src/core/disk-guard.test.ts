import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorMessage } from "./util.js";
import { freeBytes, installDiskGuard, isEnospc, type DiskGuardOptions, type ExecuteFn, type ExecuteResult } from "./disk-guard.js";

function enospcErr(message = "write ENOSPC"): Error {
  return Object.assign(new Error(message), { code: "ENOSPC" });
}

function scriptResult(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    mode: "EXECUTED",
    preset: "safe",
    plan: [],
    advisories: [],
    refused: [],
    planned_bytes: 3_400_000_000,
    planned_human: "3.4 GB",
    freed_bytes: 3_400_000_000,
    freed_human: "3.4 GB",
    trash_emptied: true,
    disk_before: { total_gb: 500, avail_gb: 0.8, used_pct: 100 },
    disk_after: { total_gb: 500, avail_gb: 4.2, used_pct: 99 },
    ...over,
  });
}

interface Harness {
  calls: Array<{ cmd: string; args: string[] }>;
  guard: ReturnType<typeof installDiskGuard>;
  notifies: string[];
  exits: number[];
  dataDir: string;
}

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length) fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

/**
 * Install a guard with a fake executor and free-space probe inside a fresh temp
 * data dir. Pass `withScript: true` to also lay down a fake scripts/clean.py so
 * the guard's default skillDir resolution is bypassed.
 */
function makeHarness(over: Partial<DiskGuardOptions> & { executeResult?: ExecuteResult; execute?: ExecuteFn; withScript?: boolean } = {}): Harness {
  const dataDir = over.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "disk-guard-test-"));
  cleanupDirs.push(dataDir);
  const skillDir = over.skillDir ?? path.join(dataDir, "skill");
  if (over.withScript) {
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(skillDir, "scripts", "clean.py"), "# fake");
  }
  const calls: Harness["calls"] = [];
  const notifies: string[] = [];
  const exits: number[] = [];
  const execute: ExecuteFn = async (cmd, args, timeoutMs) => {
    calls.push({ cmd, args });
    if (over.execute) return over.execute(cmd, args, timeoutMs);
    return over.executeResult ?? { code: 0, stdout: scriptResult(), stderr: "" };
  };
  const guard = installDiskGuard({
    dataDir,
    skillDir,
    watch: false, // no timers/instances unless a test opts in
    ...over,
    execute,
    notify: (t) => {
      notifies.push(t);
    },
    exit: (c) => exits.push(c),
    statfsFree: over.statfsFree ?? (() => 500 * 1024 * 1024 * 1024),
  });
  return { calls, guard, notifies, exits, dataDir };
}

describe("isEnospc", () => {
  it("detects ENOSPC by code", () => {
    expect(isEnospc(enospcErr())).toBe(true);
  });

  it("detects by message text", () => {
    expect(isEnospc(new Error("ENOSPC: no space left on device, write"))).toBe(true);
    expect(isEnospc(new Error("no space left on device"))).toBe(true);
    expect(isEnospc("Error: ENOSPC: no space left on device, write")).toBe(true);
  });

  it("follows the cause chain", () => {
    const wrapped = new Error("agent run failed", { cause: enospcErr() });
    expect(isEnospc(wrapped)).toBe(true);
  });

  it("rejects unrelated errors and junk", () => {
    expect(isEnospc(new Error("ECONNRESET"))).toBe(false);
    expect(isEnospc(undefined)).toBe(false);
    expect(isEnospc(null)).toBe(false);
    expect(isEnospc(42)).toBe(false);
    expect(isEnospc({ code: "EACCES" })).toBe(false);
  });
});

describe("freeBytes", () => {
  it("returns a positive number on a real mount", () => {
    const n = freeBytes("/");
    expect(n).not.toBeNull();
    expect(n!).toBeGreaterThan(0);
  });
});

describe("DiskGuard response", () => {
  it("runs the safe preset with --go, --no-quit and --empty-trash by default", async () => {
    const h = makeHarness({ withScript: true });
    const outcome = await h.guard.respondToDiskPressure("uncaughtException");
    expect(outcome).toMatchObject({ ran: true, freedHuman: "3.4 GB", diskBeforeGb: 0.8, diskAfterGb: 4.2 });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].cmd).toBe("python3");
    expect(h.calls[0].args[0]).toMatch(/clean\.py$/);
    expect(h.calls[0].args[h.calls[0].args.indexOf("--preset") + 1]).toBe("safe");
    expect(h.calls[0].args).toContain("--go");
    expect(h.calls[0].args).toContain("--no-quit");
    expect(h.calls[0].args).toContain("--empty-trash");
    expect(h.calls[0].args).toContain("--json");
    expect(h.notifies[0]).toContain("Freed 3.4 GB");
    h.guard.dispose();
  });

  it("omits --empty-trash when emptyTrash is false", async () => {
    const h = makeHarness({ withScript: true, emptyTrash: false });
    await h.guard.respondToDiskPressure("test");
    expect(h.calls[0].args).not.toContain("--empty-trash");
    h.guard.dispose();
  });

  it("persists durable state and enforces the cooldown across guard instances", async () => {
    const first = makeHarness({ withScript: true });
    await first.guard.respondToDiskPressure("first");
    expect(first.calls).toHaveLength(1);
    const stateFile = path.join(first.dataDir, "disk-guard.json");
    expect(fs.existsSync(stateFile)).toBe(true);
    const persisted = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    expect(persisted.lastRunAt).toBeTruthy();
    expect(persisted.runs).toHaveLength(1);
    expect(persisted.runs[0].ok).toBe(true);
    first.guard.dispose();

    // a fresh guard (as after a daemon restart) must honor the persisted cooldown
    const second = makeHarness({ dataDir: first.dataDir, skillDir: path.join(first.dataDir, "skill"), withScript: true });
    const outcome = await second.guard.respondToDiskPressure("after-restart");
    expect(outcome).toEqual({ ran: false, skipped: "cooldown" });
    expect(second.calls).toHaveLength(0);
    second.guard.dispose();
  });

  it("escalates recurring low-water once per window instead of repeating each run", async () => {
    const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => 300 * 1024 * 1024 });
    // three cleanups inside the sustained window: this is degradation, not three incidents
    await h.guard.respondToDiskPressure("low-water");
    await h.guard.respondToDiskPressure("low-water");
    await h.guard.respondToDiskPressure("low-water");
    expect(h.calls).toHaveLength(3);
    // the first run opens the episode; the third recognises the pattern
    expect(h.notifies).toHaveLength(2);
    expect(h.notifies[1]).toContain("recurring, not a one-off");
    expect(h.notifies[1]).toContain("3 cleanup runs");
    // a fourth run inside the same window stays silent — one escalation per window
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(2);
    h.guard.dispose();
  });

  it("still reports a recovery that leaves the disk healthy during an escalation window", async () => {
    const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => 300 * 1024 * 1024 });
    for (let i = 0; i < 3; i++) await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies.at(-1)).toContain("recurring, not a one-off");
    // the watcher now sees a healthy disk: that is news, not noise, so it is still delivered
    const healthy = makeHarness({ dataDir: h.dataDir, skillDir: path.join(h.dataDir, "skill"), withScript: true, cooldownMs: 0 });
    healthy.guard.checkLowWater();
    expect(healthy.notifies).toHaveLength(1);
    expect(healthy.notifies[0]).toContain("Disk recovered");
    healthy.guard.dispose();
    h.guard.dispose();
  });

  it("keeps more than a day of runs so a recurrence stays visible after a restart", async () => {
    const h = makeHarness({ withScript: true, cooldownMs: 0 });
    for (let i = 0; i < 14; i++) await h.guard.respondToDiskPressure("low-water");
    h.guard.dispose();
    const persisted = JSON.parse(fs.readFileSync(path.join(h.dataDir, "disk-guard.json"), "utf8"));
    expect(persisted.runs.length).toBe(14);
  });

  it("reports failure when clean.py exits non-zero", async () => {
    const h = makeHarness({ withScript: true, executeResult: { code: 2, stdout: "", stderr: "boom" } });
    const outcome = await h.guard.respondToDiskPressure("test");
    expect(outcome).toMatchObject({ ran: false, skipped: "failed" });
    expect(h.notifies[0]).toContain("cleanup failed");
    h.guard.dispose();
  });

  it("warns once (not per trigger) when the skill is missing", async () => {
    const h = makeHarness({});
    const o1 = await h.guard.respondToDiskPressure("a");
    const o2 = await h.guard.respondToDiskPressure("b");
    expect(o1).toMatchObject({ ran: false, skipped: "missing-script" });
    expect(o2).toMatchObject({ ran: false, skipped: "missing-script" });
    expect(h.notifies).toHaveLength(1);
    expect(h.notifies[0]).toContain("disk-cleanup skill was not found");
    h.guard.dispose();
  });

  it("appends an escalation hint when space is still low afterwards", async () => {
    const h = makeHarness({ withScript: true, statfsFree: () => 300 * 1024 * 1024 });
    await h.guard.respondToDiskPressure("test");
    expect(h.notifies[0]).toContain("Still low on space");
    expect(h.notifies[0]).toContain("--allow-medium");
    h.guard.dispose();
  });

  it("low-water watcher triggers the same cleanup", async () => {
    const h = makeHarness({ withScript: true, statfsFree: () => 100 * 1024 * 1024 });
    h.guard.checkLowWater();
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    h.guard.dispose();
  });

  it("non-ENOSPC process errors keep the exit(1) behavior", () => {
    const h = makeHarness({});
    const g = h.guard as unknown as { onUncaught: (e: Error) => void; onRejection: (r: unknown) => void };
    g.onUncaught(new Error("boom"));
    g.onRejection(new Error("boom"));
    expect(h.exits).toEqual([1, 1]);
    h.guard.dispose();
  });

  it("ENOSPC process errors trigger cleanup instead of exit", async () => {
    const h = makeHarness({ withScript: true });
    const g = h.guard as unknown as { onUncaught: (e: Error) => void };
    g.onUncaught(enospcErr());
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    expect(h.exits).toEqual([]);
    h.guard.dispose();
  });
});

describe("pressure episodes", () => {
  const GIB = 1024 ** 3;
  const MIB = 1024 ** 2;

  it("suppresses unchanged pressure notices inside one episode", async () => {
    const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => 1.5 * GIB });
    await h.guard.respondToDiskPressure("low-water");
    await h.guard.respondToDiskPressure("low-water");
    expect(h.calls).toHaveLength(2);
    expect(h.notifies).toHaveLength(1);
    expect(h.notifies[0]).toContain("Disk pressure");
    const state = JSON.parse(fs.readFileSync(path.join(h.dataDir, "disk-guard.json"), "utf8"));
    expect(state.episode.startedAt).toBeTruthy();
    expect(state.episode.lowestFreeBytes).toBe(1.5 * GIB);
    h.guard.dispose();
  });

  it("reports critical deterioration once, then suppresses the unchanged level", async () => {
    let free = 1.5 * GIB;
    const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => free });
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(1);

    free = 300 * MIB;
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(2);
    expect(h.notifies[1]).toContain("critical");
    expect(h.notifies[1]).toContain("Still low on space");

    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(3);
    // the third run is the sustained escalation, not another critical notice
    expect(h.notifies[2]).toContain("recurring, not a one-off");

    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(3);
    h.guard.dispose();
  });

  it("treats recovery then refill inside the decision window as one episode", async () => {
    let t = Date.parse("2026-11-16T00:00:00.000Z");
    let free = 1.5 * GIB;
    const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => free, now: () => t });
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(1);

    free = 500 * GIB;
    h.guard.checkLowWater();
    expect(h.notifies).toHaveLength(2);
    expect(h.notifies[1]).toContain("Disk recovered");

    // refill inside the window is the same episode: no new incident notice
    free = 1.5 * GIB;
    t += 60_000;
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(2);

    // past the window it is a new episode and is announced again
    t += 7 * 3600e3;
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(3);
    expect(h.notifies[2]).toContain("Disk pressure");
    h.guard.dispose();
  });

  it("persists the episode across a guard restart", async () => {
    const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => 1.5 * GIB });
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(1);

    const second = makeHarness({
      dataDir: h.dataDir,
      skillDir: path.join(h.dataDir, "skill"),
      withScript: true,
      cooldownMs: 0,
      statfsFree: () => 1.5 * GIB,
    });
    await second.guard.respondToDiskPressure("low-water");
    expect(second.calls).toHaveLength(1);
    expect(second.notifies).toHaveLength(0);
    second.guard.dispose();
    h.guard.dispose();
  });

  it("closes the episode after the window while healthy, then reports new pressure", async () => {
    let t = Date.parse("2026-11-16T00:00:00.000Z");
    let free = 1.5 * GIB;
    const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => free, now: () => t });
    await h.guard.respondToDiskPressure("low-water");
    free = 500 * GIB;
    h.guard.checkLowWater();
    expect(h.notifies).toHaveLength(2);

    t += 7 * 3600e3;
    h.guard.checkLowWater(); // healthy observation closes the stale episode
    const state = JSON.parse(fs.readFileSync(path.join(h.dataDir, "disk-guard.json"), "utf8"));
    expect(state.episode).toBeUndefined();

    free = 1.5 * GIB;
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(3);
    h.guard.dispose();
  });

  it("persists bounded before/after byte probes on each run", async () => {
    let probes = 0;
    const h = makeHarness({
      withScript: true,
      cooldownMs: 0,
      statfsFree: () => (probes++ === 0 ? 1.5 * GIB : 2.5 * GIB),
    });
    await h.guard.respondToDiskPressure("low-water");
    const state = JSON.parse(fs.readFileSync(path.join(h.dataDir, "disk-guard.json"), "utf8"));
    expect(state.runs[0].freeBeforeBytes).toBe(1.5 * GIB);
    expect(state.runs[0].freeAfterBytes).toBe(2.5 * GIB);
    expect(state.runs[0]).not.toHaveProperty("consumers");
    h.guard.dispose();
  });

  it("never suppresses a failed cleanup notice", async () => {
    const h = makeHarness({
      withScript: true,
      cooldownMs: 0,
      executeResult: { code: 2, stdout: "", stderr: "boom" },
    });
    await h.guard.respondToDiskPressure("low-water");
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(2);
    expect(h.notifies.every((text) => text.includes("cleanup failed"))).toBe(true);
    h.guard.dispose();
  });

  it("reports critical deterioration during the cleanup cooldown without another run", async () => {
    let free = 1 * GIB;
    const h = makeHarness({ withScript: true, statfsFree: () => free }); // default 30 min cooldown
    await h.guard.respondToDiskPressure("low-water");
    expect(h.calls).toHaveLength(1);
    expect(h.notifies).toHaveLength(1);
    expect(h.notifies[0]).not.toContain("critical");

    free = 100 * MIB;
    const outcome = await h.guard.respondToDiskPressure("error-hook");
    expect(outcome).toEqual({ ran: false, skipped: "cooldown" });
    expect(h.calls).toHaveLength(1); // never runs extra cleanup just to emit an alert
    expect(h.notifies).toHaveLength(2);
    expect(h.notifies[1]).toContain("Disk pressure (critical)");
    expect(h.notifies[1]).toContain("observation");
    expect(h.notifies[1]).not.toContain("ran the disk-cleanup safe preset");

    // an unchanged critical level during the same cooldown is silent
    await h.guard.respondToDiskPressure("error-hook");
    expect(h.notifies).toHaveLength(2);
    h.guard.dispose();
  });

  it("keeps a failed notification from rejecting or repeating an observation", async () => {
    let free = 1 * GIB;
    const h = makeHarness({ withScript: true, statfsFree: () => free });
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(1);

    h.guard.setNotify(() => { throw new Error("push failed"); });
    free = 100 * MIB;
    await expect(h.guard.respondToDiskPressure("error-hook")).resolves.toEqual({ ran: false, skipped: "cooldown" });
    const state = JSON.parse(fs.readFileSync(path.join(h.dataDir, "disk-guard.json"), "utf8"));
    expect(state.episode.lastNoticeKind).toBe("critical");

    // the level is recorded, so the next unchanged observation does not retry the failed push
    await expect(h.guard.respondToDiskPressure("error-hook")).resolves.toEqual({ ran: false, skipped: "cooldown" });
    expect(h.calls).toHaveLength(1);
    h.guard.dispose();
  });

  it("reports a material pressure decline during cooldown exactly once", async () => {
    let free = 1.8 * GIB;
    const h = makeHarness({ withScript: true, statfsFree: () => free });
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(1);

    free = 1.0 * GIB; // still above critical, but >25 % below the announced 1.8 GiB
    await h.guard.respondToDiskPressure("error-hook");
    expect(h.notifies).toHaveLength(2);
    expect(h.notifies[1]).toContain("Disk pressure");
    expect(h.notifies[1]).not.toContain("critical");
    expect(h.notifies[1]).toContain("observation");
    expect(h.calls).toHaveLength(1);

    await h.guard.respondToDiskPressure("error-hook");
    expect(h.notifies).toHaveLength(2);
    h.guard.dispose();
  });

  it("evaluates critical deterioration while a cleanup is in flight", async () => {
    let free = 1.5 * GIB;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = makeHarness({
      withScript: true,
      cooldownMs: 0,
      statfsFree: () => free,
      execute: async () => {
        await gate;
        return { code: 0, stdout: scriptResult(), stderr: "" };
      },
    });

    const pending = h.guard.respondToDiskPressure("low-water");
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    expect(h.notifies).toHaveLength(0); // the run has not completed yet

    free = 100 * MIB;
    const observed = await h.guard.respondToDiskPressure("error-hook");
    expect(observed).toEqual({ ran: false, skipped: "in-flight" });
    expect(h.calls).toHaveLength(1); // coalesced — no second execution
    expect(h.notifies).toHaveLength(1);
    expect(h.notifies[0]).toContain("Disk pressure (critical)");
    expect(h.notifies[0]).toContain("already running");

    release();
    const outcome = await pending;
    expect(outcome).toMatchObject({ ran: true });
    expect(h.notifies).toHaveLength(1); // completing the run does not repeat the critical
    h.guard.dispose();
  });

  it("keeps a cooldown critical notice durable across a restart without repeating it", async () => {
    const t = Date.parse("2026-11-16T00:00:00.000Z");
    const first = makeHarness({ withScript: true, statfsFree: () => 1.5 * GIB, now: () => t });
    await first.guard.respondToDiskPressure("low-water");
    expect(first.notifies).toHaveLength(1);
    first.guard.dispose();

    const second = makeHarness({
      dataDir: first.dataDir,
      skillDir: path.join(first.dataDir, "skill"),
      withScript: true,
      statfsFree: () => 100 * MIB,
      now: () => t + 60_000,
    });
    const o2 = await second.guard.respondToDiskPressure("error-hook");
    expect(o2).toEqual({ ran: false, skipped: "cooldown" });
    expect(second.calls).toHaveLength(0);
    expect(second.notifies).toHaveLength(1);
    expect(second.notifies[0]).toContain("critical");
    second.guard.dispose();

    const third = makeHarness({
      dataDir: first.dataDir,
      skillDir: path.join(first.dataDir, "skill"),
      withScript: true,
      statfsFree: () => 100 * MIB,
      now: () => t + 120_000,
    });
    const o3 = await third.guard.respondToDiskPressure("error-hook");
    expect(o3).toEqual({ ran: false, skipped: "cooldown" });
    expect(third.notifies).toHaveLength(0);
    third.guard.dispose();
  });

  it("reports one recovery during cooldown and no repeat", async () => {
    let free = 1.5 * GIB;
    const h = makeHarness({ withScript: true, statfsFree: () => free });
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(1);

    free = 500 * GIB;
    await h.guard.respondToDiskPressure("error-hook");
    expect(h.notifies).toHaveLength(2);
    expect(h.notifies[1]).toContain("Disk recovered");
    expect(h.calls).toHaveLength(1);

    await h.guard.respondToDiskPressure("error-hook");
    expect(h.notifies).toHaveLength(2);
    h.guard.dispose();
  });

  // bd pibot-78qw: the 13 Dec receipt read 0.8 GB before cleanup, 11 GB after, and a
  // recovery of 5.8 GB "lowest 10 GB" — the episode minimum ignored the pre-cleanup probe.
  describe("episode minimum accounting (pibot-78qw)", () => {
    const readState = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "disk-guard.json"), "utf8"));

    it("keeps the pre-cleanup probe as the episode low and reports it on recovery", async () => {
      const t = Date.parse("2026-12-13T08:00:00.000Z");
      const samples = [0.8 * GIB, 11 * GIB];
      let free = 5.8 * GIB;
      const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => samples.shift() ?? free, now: () => t });
      await h.guard.respondToDiskPressure("low-water");
      expect(h.calls).toHaveLength(1);
      expect(readState(h.dataDir).episode.lowestFreeBytes).toBe(0.8 * GIB);
      expect(h.notifies).toHaveLength(1); // admission/notice semantics unchanged

      free = 5.8 * GIB;
      h.guard.checkLowWater();
      expect(h.notifies).toHaveLength(2);
      expect(h.notifies[1]).toContain("Disk recovered");
      expect(h.notifies[1]).toContain("lowest 819 MB");
      expect(readState(h.dataDir).episode.lowestFreeBytes).toBeLessThanOrEqual(0.8 * GIB);
      h.guard.dispose();
    });

    it("lets a recovery sample lower than every earlier sample update the episode low", async () => {
      const t = Date.parse("2026-12-13T08:00:00.000Z");
      const samples = [14 * GIB, 13.5 * GIB];
      let free = 0;
      const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => samples.shift() ?? free, now: () => t });
      // ENOSPC can be reported while the probe reads healthy; the run still opens an episode
      await h.guard.respondToDiskPressure("error-hook");
      expect(readState(h.dataDir).episode.lowestFreeBytes).toBe(13.5 * GIB);

      free = 7.2 * GIB;
      h.guard.checkLowWater();
      expect(h.notifies.at(-1)).toContain("Disk recovered");
      expect(h.notifies.at(-1)).toContain("lowest 7.2 GB");
      expect(readState(h.dataDir).episode.lowestFreeBytes).toBe(7.2 * GIB);
      h.guard.dispose();
    });

    it("folds a recovery sample into a persisted unknown (null) low", async () => {
      const t = Date.parse("2026-12-13T08:00:00.000Z");
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "disk-guard-test-"));
      cleanupDirs.push(dataDir);
      fs.writeFileSync(
        path.join(dataDir, "disk-guard.json"),
        JSON.stringify({ runs: [], episode: { startedAt: new Date(t).toISOString(), lowestFreeBytes: null, worstSeverity: "pressure" } }),
      );
      const h = makeHarness({ dataDir, withScript: true, statfsFree: () => 6 * GIB, now: () => t + 60_000 });
      h.guard.checkLowWater();
      expect(h.notifies).toHaveLength(1);
      expect(h.notifies[0]).toContain("lowest 6.0 GB");
      expect(readState(dataDir).episode.lowestFreeBytes).toBe(6 * GIB);
      h.guard.dispose();
    });

    it("folds both probes on a continuing episode and on a failed run", async () => {
      let t = Date.parse("2026-12-13T08:00:00.000Z");
      const samples = [1.6 * GIB, 13.5 * GIB, 0.9 * GIB, 12 * GIB];
      const h = makeHarness({
        withScript: true,
        cooldownMs: 0,
        statfsFree: () => samples.shift() ?? 12 * GIB,
        now: () => t,
        execute: async () => (samples.length === 2 ? { code: 0, stdout: scriptResult(), stderr: "" } : { code: 2, stdout: "", stderr: "boom" }),
      });
      await h.guard.respondToDiskPressure("low-water");
      expect(readState(h.dataDir).episode.lowestFreeBytes).toBe(1.6 * GIB);
      t += 60_000;
      const second = await h.guard.respondToDiskPressure("low-water");
      expect(second).toMatchObject({ ran: false, skipped: "failed" });
      expect(readState(h.dataDir).episode.lowestFreeBytes).toBe(0.9 * GIB);
      // failed runs are never suppressed (original behaviour)
      expect(h.notifies).toHaveLength(2);
      h.guard.dispose();
    });

    it("does not carry a stale minimum into a later episode", async () => {
      let t = Date.parse("2026-12-13T08:00:00.000Z");
      const samples = [0.8 * GIB, 11 * GIB];
      const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => samples.shift() ?? 1.5 * GIB, now: () => t });
      await h.guard.respondToDiskPressure("low-water");
      expect(readState(h.dataDir).episode.lowestFreeBytes).toBe(0.8 * GIB);

      t += 7 * 3600e3; // past the 6 h decision window
      samples.push(1.7 * GIB, 1.5 * GIB);
      await h.guard.respondToDiskPressure("low-water");
      const ep = readState(h.dataDir).episode;
      expect(ep.startedAt).toBe(new Date(t).toISOString());
      expect(ep.lowestFreeBytes).toBe(1.5 * GIB);
      h.guard.dispose();
    });

    it("leaves cooldown admission and the announced level untouched", async () => {
      const t = Date.parse("2026-12-13T08:00:00.000Z");
      const samples = [0.8 * GIB, 1.5 * GIB];
      const h = makeHarness({ withScript: true, statfsFree: () => samples.shift() ?? 1.5 * GIB, now: () => t });
      await h.guard.respondToDiskPressure("low-water");
      const ep = readState(h.dataDir).episode;
      expect(ep.lowestFreeBytes).toBe(0.8 * GIB);
      // the notice still reports the post-cleanup level; dedup compares against it
      expect(ep.lastNoticeFreeBytes).toBe(1.5 * GIB);
      expect(await h.guard.respondToDiskPressure("error-hook")).toEqual({ ran: false, skipped: "cooldown" });
      expect(h.calls).toHaveLength(1);
      expect(h.notifies).toHaveLength(1);
      h.guard.dispose();
    });
  });

  it("does not re-alert an unchanged zero-free level", async () => {
    const h = makeHarness({ withScript: true, cooldownMs: 0, statfsFree: () => 0 });
    for (let i = 0; i < 4; i++) await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies.filter((text) => text.includes("Disk pressure (critical)"))).toHaveLength(1);
    expect(h.notifies.filter((text) => text.includes("recurring, not a one-off"))).toHaveLength(1);
    h.guard.dispose();
  });

  it("suppresses an unchanged zero-free observation during cooldown", async () => {
    let t = Date.parse("2026-11-16T00:00:00.000Z");
    const h = makeHarness({ withScript: true, statfsFree: () => 0, now: () => t });
    await h.guard.respondToDiskPressure("low-water");
    expect(h.notifies).toHaveLength(1);

    t += 60_000;
    await h.guard.respondToDiskPressure("error-hook");
    t += 60_000;
    await h.guard.respondToDiskPressure("error-hook");
    expect(h.notifies).toHaveLength(1);
    expect(h.calls).toHaveLength(1);
    h.guard.dispose();
  });
});

describe("errorMessage tripwire", () => {
  it("funnels ENOSPC through the installed guard", async () => {
    const h = makeHarness({ withScript: true });
    errorMessage(enospcErr()); // sync formatter call — guard fires async
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    expect(h.exits).toEqual([]);
    h.guard.dispose();
  });

  it("is inert for unrelated errors and after dispose", () => {
    const h = makeHarness({});
    expect(errorMessage(new Error("ECONNRESET"))).toBe("ECONNRESET");
    expect(h.calls).toHaveLength(0);
    h.guard.dispose();
    // after dispose the tripwire is inert even for ENOSPC
    errorMessage(enospcErr());
    expect(h.calls).toHaveLength(0);
  });
});

describe("process hooks", () => {
  it("install adds and dispose removes process listeners", () => {
    const beforeU = process.listenerCount("uncaughtException");
    const beforeR = process.listenerCount("unhandledRejection");
    const h = makeHarness({});
    expect(process.listenerCount("uncaughtException")).toBe(beforeU + 1);
    expect(process.listenerCount("unhandledRejection")).toBe(beforeR + 1);
    h.guard.dispose();
    expect(process.listenerCount("uncaughtException")).toBe(beforeU);
    expect(process.listenerCount("unhandledRejection")).toBe(beforeR);
  });
});