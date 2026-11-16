import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readJson, writeJsonAtomic } from "./util.js";
import { RESOURCE_CAPS_FILE, ResourcePreflight } from "./preflight.js";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length) fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function dataDir(minFreeBytes: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-preflight-"));
  cleanupDirs.push(dir);
  fs.writeFileSync(path.join(dir, RESOURCE_CAPS_FILE), JSON.stringify({ minFreeBytes }));
  return dir;
}

describe("ResourcePreflight disk reserve", () => {
  it("keeps the existing headroom check when no reserve is declared", async () => {
    const dir = dataDir(GIB);
    const preflight = new ResourcePreflight(dir, { freeBytes: () => 0.5 * GIB });

    const result = await preflight.check({ dataDir: dir });

    expect(result.ok).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toContain("disk headroom low");
    expect(result.disk).toMatchObject({
      freeBytes: 0.5 * GIB,
      minFreeBytes: GIB,
      reserveBytes: 0,
      marginBytes: 0,
      requiredBytes: GIB,
      headroomBytes: -0.5 * GIB,
    });
  });

  it("fits a reserve derived from a known serialized write size", async () => {
    const dir = dataDir(GIB);
    const jobs = [{ id: "sc_1", title: "tiny", dueAt: 1 }];
    const reserveBytes = Buffer.byteLength(JSON.stringify(jobs));
    const free = GIB + reserveBytes + 10 * MIB;
    const preflight = new ResourcePreflight(dir, { freeBytes: () => free });

    const result = await preflight.check({ dataDir: dir, reserveBytes });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.disk?.reserveBytes).toBe(reserveBytes);
    expect(result.disk?.marginBytes).toBe(Math.ceil(reserveBytes * 0.1));
    expect(result.disk?.requiredBytes).toBe(GIB + reserveBytes + Math.ceil(reserveBytes * 0.1));
    expect(result.disk?.headroomBytes).toBeGreaterThan(0);
  });

  it("refuses when the known reserve does not fit and reports bounded evidence", async () => {
    const dir = dataDir(GIB);
    const reserveBytes = 400 * MIB;
    const preflight = new ResourcePreflight(dir, { freeBytes: () => GIB + reserveBytes });

    const result = await preflight.check({ dataDir: dir, reserveBytes });

    expect(result.ok).toBe(false);
    expect(result.issues[0]).toContain("disk reserve short");
    expect(result.issues[0]).toContain("reserve");
    expect(result.disk?.requiredBytes).toBe(GIB + reserveBytes + Math.ceil(reserveBytes * 0.1));
    expect(result.disk?.headroomBytes).toBeLessThan(0);
  });

  it("permits a durable write after an ok readiness decision", async () => {
    const dir = dataDir(GIB);
    const payload = { jobs: [{ id: "sc_1", title: "tiny" }], snooze: {} };
    const reserveBytes = Buffer.byteLength(JSON.stringify(payload, null, 2));
    const preflight = new ResourcePreflight(dir, { freeBytes: () => GIB + reserveBytes + MIB });

    const result = await preflight.check({ dataDir: dir, reserveBytes });
    expect(result.ok).toBe(true);
    expect(result.disk?.headroomBytes).toBeGreaterThan(0);

    const target = path.join(dir, "state", "schedules.json");
    writeJsonAtomic(target, payload);

    expect(readJson(target, null)).toEqual(payload);
    expect(fs.statSync(target).size).toBeLessThan(4096);
  });
});
