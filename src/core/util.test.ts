import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { enforceOwnerOnlyRuntimeState, fmtAbsolute, fmtRecurrence, fmtWhen, hardenRuntimeDataDir, inQuietHours, nextRepeatAt, parseDuration, parseWhen, writeJsonAtomic } from "./util.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-util-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function permissions(file: string): number {
  return fs.lstatSync(file).mode & 0o777;
}

describe("runtime data permissions", () => {
  it("writes JSON atomically with owner-only permissions by default", () => {
    const file = path.join(tempDir(), "state.json");

    writeJsonAtomic(file, { private: true });

    expect(permissions(file)).toBe(0o600);
  });

  it("hardens existing runtime trees without following symlinks", () => {
    const root = tempDir();
    const nested = path.join(root, "nested");
    const state = path.join(nested, "state.json");
    const outside = path.join(tempDir(), "outside.txt");
    const link = path.join(root, "outside-link");
    fs.mkdirSync(nested);
    fs.writeFileSync(state, "private");
    fs.writeFileSync(outside, "external");
    fs.symlinkSync(outside, link);
    fs.chmodSync(root, 0o755);
    fs.chmodSync(nested, 0o755);
    fs.chmodSync(state, 0o644);
    fs.chmodSync(outside, 0o644);

    hardenRuntimeDataDir(root);

    expect(permissions(root)).toBe(0o700);
    expect(permissions(nested)).toBe(0o700);
    expect(permissions(state)).toBe(0o600);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(permissions(outside)).toBe(0o644);
  });
});

// fixed reference: a Thursday, 2026-08-27 18:20 local
const NOW = new Date(2026, 7, 27, 18, 20, 0).getTime();

describe("parseDuration", () => {
  it("parses single and compound units", () => {
    expect(parseDuration("45m")).toBe(45 * 60e3);
    expect(parseDuration("2h30m")).toBe(2.5 * 3600e3);
    expect(parseDuration("1.5h")).toBe(1.5 * 3600e3);
    expect(parseDuration("90s")).toBe(90e3);
    expect(parseDuration("1d")).toBe(86400e3);
    expect(parseDuration("2 days")).toBe(2 * 86400e3);
  });

  it("rejects garbage", () => {
    expect(parseDuration("")).toBeNull();
    expect(parseDuration("soon")).toBeNull();
    expect(parseDuration("tomorrow")).toBeNull();
  });
});

describe("parseWhen", () => {
  it("parses relative durations", () => {
    expect(parseWhen("in 20m", NOW)?.dueAt).toBe(NOW + 20 * 60e3);
    expect(parseWhen("2h30m", NOW)?.dueAt).toBe(NOW + 2.5 * 3600e3);
    expect(parseWhen("in 1.5h", NOW)?.repeat).toBeUndefined();
  });

  it("parses clock times into the future", () => {
    // 18:20 now → 19:00 today
    expect(parseWhen("19:00", NOW)?.dueAt).toBe(new Date(2026, 7, 27, 19, 0).getTime());
    // 09:00 already past → tomorrow
    expect(parseWhen("9am", NOW)?.dueAt).toBe(new Date(2026, 7, 28, 9, 0).getTime());
    expect(parseWhen("at 23:30", NOW)?.dueAt).toBe(new Date(2026, 7, 27, 23, 30).getTime());
  });

  it("parses tomorrow with default or explicit time", () => {
    expect(parseWhen("tomorrow", NOW)?.dueAt).toBe(new Date(2026, 7, 28, 9, 0).getTime());
    expect(parseWhen("tomorrow 9am", NOW)?.dueAt).toBe(new Date(2026, 7, 28, 9, 0).getTime());
    expect(parseWhen("tomorrow 18:00", NOW)?.dueAt).toBe(new Date(2026, 7, 28, 18, 0).getTime());
  });

  it("parses daily recurrence", () => {
    const r = parseWhen("daily at 08:00", NOW);
    expect(r?.dueAt).toBe(new Date(2026, 7, 28, 8, 0).getTime());
    expect(r?.repeat).toEqual({ dailyAt: "08:00" });

    expect(parseWhen("every day at 9am", NOW)?.repeat).toEqual({ dailyAt: "09:00" });
    expect(parseWhen("daily", NOW)?.repeat).toEqual({ dailyAt: "09:00" });
  });

  it("parses interval recurrence", () => {
    expect(parseWhen("every 2h", NOW)).toEqual({ dueAt: NOW + 7200e3, repeat: { everyMs: 7200e3 } });
    expect(parseWhen("every 30m", NOW)?.repeat).toEqual({ everyMs: 1800e3 });
    expect(parseWhen("hourly", NOW)?.repeat).toEqual({ everyMs: 3600e3 });
    expect(parseWhen("weekly", NOW)?.repeat).toEqual({ everyMs: 604800e3 });
  });

  it("parses weekday recurrence", () => {
    // Thursday 2026-08-27 → friday 18:00 = tomorrow
    const fri = parseWhen("friday 18:00", NOW);
    expect(fri?.dueAt).toBe(new Date(2026, 7, 28, 18, 0).getTime());
    expect(fri?.repeat).toEqual({ weekdays: [5], dailyAt: "18:00" });

    // mondays 10am = next monday 2026-08-31
    expect(parseWhen("mondays 10am", NOW)?.dueAt).toBe(new Date(2026, 7, 31, 10, 0).getTime());
    expect(parseWhen("every monday 10:00", NOW)?.dueAt).toBe(new Date(2026, 7, 31, 10, 0).getTime());
  });

  it("falls back to ISO timestamps and rejects garbage", () => {
    const future = new Date(NOW + 3600e3).toISOString();
    expect(parseWhen(future, NOW)?.dueAt).toBe(Date.parse(future));
    expect(parseWhen("snooze nothing garbage", NOW)).toBeNull();
    expect(parseWhen("hourly nonsense", NOW)).toBeNull();
  });
});

describe("nextRepeatAt", () => {
  it("advances everyMs from fire time", () => {
    expect(nextRepeatAt({ everyMs: 3600e3 }, NOW)).toBe(NOW + 3600e3);
  });

  it("computes next dailyAt occurrence", () => {
    expect(nextRepeatAt({ dailyAt: "09:00" }, NOW)).toBe(new Date(2026, 7, 28, 9, 0).getTime());
  });

  it("computes next matching weekday (nearest of several)", () => {
    // from Thursday → mon (31st) and sat (29th): nearest is saturday
    expect(nextRepeatAt({ weekdays: [1, 6], dailyAt: "10:00" }, NOW)).toBe(new Date(2026, 7, 29, 10, 0).getTime());
  });

  it("returns null without repeat info", () => {
    expect(nextRepeatAt({}, NOW)).toBeNull();
  });
});

describe("fmtWhen", () => {
  it("formats relative times", () => {
    expect(fmtWhen(NOW, NOW)).toBe("now");
    expect(fmtWhen(NOW + 40e3, NOW)).toBe("in 40s");
    expect(fmtWhen(NOW + 20 * 60e3, NOW)).toBe("in 20 min");
    expect(fmtWhen(NOW + 4500e3, NOW)).toBe("in 1h 15m");
  });

  it("does not round minutes up to 60 at hour boundaries", () => {
    expect(fmtWhen(NOW + 59.5 * 60e3, NOW)).toBe("in 59 min");
    expect(fmtWhen(NOW + 23 * 3600e3 + 59.5 * 60e3, NOW)).toBe("in 23h 59m");
  });

  it("formats absolute times beyond a day", () => {
    const s = fmtWhen(NOW + 3 * 86400e3, NOW);
    expect(s).toMatch(/^on /);
    expect(s).toContain("Aug 30");
  });
});

describe("inQuietHours", () => {
  it("detects inside a same-day window", () => {
    expect(inQuietHours({ from: "23:00", to: "08:00" }, new Date(2026, 7, 27, 23, 30).getTime())).toBe(true);
    expect(inQuietHours({ from: "23:00", to: "08:00" }, new Date(2026, 7, 27, 2, 0).getTime())).toBe(true);
    expect(inQuietHours({ from: "23:00", to: "08:00" }, NOW)).toBe(false);
  });

  it("supports daytime windows and wraparound", () => {
    expect(inQuietHours({ from: "12:00", to: "14:00" }, new Date(2026, 7, 27, 13, 0).getTime())).toBe(true);
    expect(inQuietHours({ from: "14:00", to: "13:00" }, new Date(2026, 7, 27, 2, 0).getTime())).toBe(true);
    expect(inQuietHours(undefined, NOW)).toBe(false);
  });
});

describe("enforceOwnerOnlyRuntimeState", () => {
  it("repairs world-readable session/memory state to owner-only, without following symlinks", () => {
    const root = tempDir();
    const sessions = path.join(root, "sessions");
    const outside = path.join(tempDir(), "outside.md");
    fs.mkdirSync(sessions, { recursive: true, mode: 0o755 });
    const transcript = path.join(sessions, "chat.jsonl");
    fs.writeFileSync(transcript, "{}\n", { mode: 0o644 });
    fs.writeFileSync(outside, "not ours\n", { mode: 0o644 });
    // explicit chmod: under a hardened umask (0077) the writes above would be born 0600 —
    // the assertion must not depend on the inherited umask, only on hardening not crossing symlinks
    fs.chmodSync(outside, 0o644);
    fs.chmodSync(root, 0o755);
    fs.chmodSync(sessions, 0o755);
    const link = path.join(root, "link.md");
    fs.symlinkSync(outside, link);

    enforceOwnerOnlyRuntimeState([root]);

    expect(fs.statSync(root).mode & 0o777).toBe(0o700);
    expect(fs.statSync(sessions).mode & 0o777).toBe(0o700);
    expect(fs.statSync(transcript).mode & 0o777).toBe(0o600);
    // the symlink target belongs to someone else — untouched
    expect(fs.statSync(outside).mode & 0o777).toBe(0o644);
  });

  it("sets a process umask so NEW files are owner-only too (chmod alone is a snapshot)", () => {
    const before = process.umask();
    try {
      enforceOwnerOnlyRuntimeState([]);
      const created = path.join(tempDir(), "fresh.jsonl");
      fs.writeFileSync(created, "{}\n");
      expect(fs.statSync(created).mode & 0o077).toBe(0);
    } finally {
      process.umask(before);
    }
  });

  it("tolerates missing dirs and empty entries", () => {
    expect(() => enforceOwnerOnlyRuntimeState([path.join(tempDir(), "nope"), ""])).not.toThrow();
  });
});

describe("fmtAbsolute / fmtRecurrence (bd pibot-cida)", () => {
  it("renders weekday, ISO date, 24 h time and zone in the named zone", () => {
    expect(fmtAbsolute(Date.parse("2026-12-16T09:00:00.000Z"), "Europe/Berlin")).toBe("Wed 2026-12-16 10:00 Europe/Berlin");
    // across midnight the weekday follows the zone, not UTC
    expect(fmtAbsolute(Date.parse("2026-12-15T23:30:00.000Z"), "Europe/Berlin")).toBe("Wed 2026-12-16 00:30 Europe/Berlin");
    expect(fmtAbsolute(Date.parse("2026-07-01T12:00:00.000Z"), "Europe/Berlin")).toBe("Wed 2026-07-01 14:00 Europe/Berlin");
  });

  it("falls back to a valid zone instead of throwing on an unknown one", () => {
    expect(fmtAbsolute(Date.parse("2026-12-16T09:00:00.000Z"), "Not/AZone")).toMatch(/^\w{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+$/);
  });

  it("describes stored recurrence only", () => {
    expect(fmtRecurrence(undefined)).toBe("one-shot");
    expect(fmtRecurrence({})).toBe("one-shot");
    expect(fmtRecurrence({ dailyAt: "08:00" })).toBe("repeats daily at 08:00");
    expect(fmtRecurrence({ weekdays: [3], dailyAt: "10:00" })).toBe("repeats weekly Wed at 10:00");
    expect(fmtRecurrence({ everyMs: 14 * 86400e3 })).toBe("repeats every 14d");
    expect(fmtRecurrence({ everyMs: 2 * 3600e3 })).toBe("repeats every 2h");
  });
});
