import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { testTmpDir } from "../test-temp.js";

// ─── Initialization is a transaction (bd pibot-dkpg audit finding 1) ─────────
//
// The audited constructor did `loadStore(true)` WITHOUT the lock and then `persist()`. A process
// that started late could therefore read an older snapshot and immediately write it back,
// silently erasing a newer approval another process had committed in between. These fixtures pin
// the two properties that make that impossible:
//   1. construction writes NOTHING unless interrupted-submit recovery actually changed something;
//   2. any recovery write happens while the cross-process lock is held, so a cooperating writer
//      is serialized against it rather than raced.

const writes: Array<{ file: string; locked: boolean }> = [];
/** Runs inside writeJsonAtomic, i.e. exactly between the initializer's read and write. */
let duringWrite: (() => void) | undefined;

vi.mock("./util.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./util.js")>();
  return {
    ...actual,
    writeJsonAtomic: (file: string, value: unknown, mode?: number) => {
      writes.push({ file, locked: fs.existsSync(`${file}.lock`) });
      const hook = duringWrite;
      duringWrite = undefined;
      hook?.();
      return actual.writeJsonAtomic(file, value, mode);
    },
  };
});

const { PublicationLedger } = await import("./publication-ledger.js");

const CANONICAL = "brief:dkpg-init";
const THREADS = { platform: "threads", account: "@knower" };
const X = { platform: "x", account: "@knower" };
const INIT_FIXTURE = fileURLToPath(new URL("./fixtures/publication-init.ts", import.meta.url));

const newFile = () => path.join(testTmpDir("pibot-publication-init-"), "publications.json");

interface StoredStore {
  version: number;
  records: Array<{ id: string; state: string; attempts: number }>;
  approvals: Array<{ sequence: number; approvalRef: string; revokedAll?: boolean }>;
}

function readStore(file: string): StoredStore {
  return JSON.parse(fs.readFileSync(file, "utf8")) as StoredStore;
}

function writeStore(file: string, store: unknown): void {
  fs.writeFileSync(file, JSON.stringify(store, null, 2), { mode: 0o600 });
}

function approval(sequence: number, approvalRef: string, destinations: Array<{ platform: string; account: string }>) {
  return { canonicalSource: CANONICAL, contentVersion: "v1", destinations, approvalRef, sequence, recordedAt: sequence };
}

/** An interrupted submit: a process died between `beginSubmit` and recording the outcome. */
function interruptedRecord(id = "interrupted-row") {
  return {
    platform: "x",
    account: "@knower",
    canonicalSource: CANONICAL,
    contentVersion: "v1",
    id,
    state: "submitting",
    createdAt: 1,
    updatedAt: 1,
    attempts: 1,
  };
}

/** Run one construction in a REAL separate process and parse its one-line JSON report. */
function constructInChild(file: string, extra: { lockTimeoutMs?: number } = {}) {
  const env = { ...process.env };
  if (extra.lockTimeoutMs !== undefined) env.INIT_LOCK_TIMEOUT_MS = String(extra.lockTimeoutMs);
  const child = spawnSync(process.execPath, ["--import", "tsx", INIT_FIXTURE, file], { encoding: "utf8", timeout: 30_000, env });
  let report: Record<string, unknown> | undefined;
  try {
    report = JSON.parse(child.stdout.trim()) as Record<string, unknown>;
  } catch {
    report = undefined;
  }
  return { status: child.status, report, stdout: child.stdout, stderr: child.stderr.toString() };
}

describe("publication ledger initialization (dkpg finding 1)", () => {
  it("does not write the file when there is nothing to recover", () => {
    const file = newFile();
    const owner = new PublicationLedger({ file });
    owner.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:1" });
    const before = fs.readFileSync(file, "utf8");
    writes.length = 0;

    // A late-starting process constructs over committed state with no interrupted submit.
    new PublicationLedger({ file });

    expect(writes).toHaveLength(0);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("interleaving: a cooperating commit cannot land inside the initialization transaction", () => {
    const file = newFile();
    writeStore(file, { version: 2, records: [], approvals: [approval(1, "owner:1", [THREADS, X])] });
    // A cooperating instance exists first (its own init writes nothing: no interrupted submit).
    const cooperating = new PublicationLedger({ file, lockTimeoutMs: 40 });

    // Now an interrupted submit exists, so the NEXT construction must recover (and therefore write).
    writeStore(file, { version: 2, records: [interruptedRecord()], approvals: [approval(1, "owner:1", [THREADS, X])] });

    // This is the exact reported window: initialization is mid-transaction (it has read the store
    // and is about to write the recovery). A cooperating process tries to commit the owner's
    // NEWER, narrower approval at that instant. Because every writer takes the same cross-process
    // lock, that commit must be refused — not silently overwritten by the recovery snapshot.
    let refused: unknown;
    duringWrite = () => {
      try {
        cooperating.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:2" });
      } catch (error) {
        refused = error;
      }
    };
    const initialized = new PublicationLedger({ file });

    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toContain("locked by another process");
    // The initializer's recovery landed and no partial approval 2 was written by the loser.
    const stored = readStore(file);
    expect(stored.records[0].state).toBe("unknown");
    expect(stored.approvals.map((a) => a.approvalRef)).toEqual(["owner:1"]);
    expect(initialized.currentApproval(CANONICAL)).toMatchObject({ approvalRef: "owner:1" });

    // Once initialization released the lock, the cooperating instance can commit and the next
    // construction sees it — the newer approval is never lost to a stale snapshot.
    cooperating.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:2" });
    const restarted = new PublicationLedger({ file });
    expect(readStore(file).approvals.map((a) => a.approvalRef)).toEqual(["owner:1", "owner:2"]);
    expect(restarted.currentApproval(CANONICAL)).toMatchObject({ approvalRef: "owner:2" });
  });

  it("never persists a stale approval map when construction has no recovery to apply", () => {
    const file = newFile();
    writeStore(file, { version: 2, records: [], approvals: [approval(1, "owner:1", [THREADS])] });
    // A newer approval is committed by a cooperating instance AFTER our object is alive but
    // BEFORE any mutation on our side. If construction had flushed its snapshot at start, a
    // re-construction would be needed to see this; instead construction writes nothing at all.
    const watcher = new PublicationLedger({ file });
    writes.length = 0;
    new PublicationLedger({ file }).recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [X], approvalRef: "owner:2" });

    // Exactly one write (owner:2), no constructor flush around it.
    expect(writes.filter((write) => write.file === file)).toHaveLength(1);
    expect(readStore(file).approvals.map((a) => a.approvalRef)).toEqual(["owner:1", "owner:2"]);
    expect(watcher.currentApproval(CANONICAL)).toMatchObject({ approvalRef: "owner:1" });
  });

  it("recovers an interrupted submit only under the cross-process lock", () => {
    const file = newFile();
    writeStore(file, { version: 2, records: [interruptedRecord()], approvals: [approval(1, "owner:1", [THREADS, X])] });
    writes.length = 0;

    const ledger = new PublicationLedger({ file });

    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) expect(write.locked).toBe(true);
    // Recovery is `unknown` (never a retry) and the approval survived the flush.
    expect(ledger.get("interrupted-row")).toMatchObject({ state: "unknown", attempts: 1 });
    expect(readStore(file).approvals.map((a) => a.approvalRef)).toEqual(["owner:1"]);
  });

  it("a real late-starting process never overwrites an approval committed after an earlier one", () => {
    const file = newFile();
    const first = new PublicationLedger({ file });
    first.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:1" });

    // A second real process starts and must not flush anything over the committed approval.
    const started = constructInChild(file);
    expect(started.status, started.stderr).toBe(0);
    expect(started.report).toMatchObject({ wrote: false, approvalRef: "owner:1" });

    // A newer, narrower owner approval lands after that process read its snapshot.
    first.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [], approvalRef: "owner:2" });

    const after = constructInChild(file);
    expect(after.status, after.stderr).toBe(0);
    expect(after.report).toMatchObject({ wrote: false, approvalRef: "owner:2", revokedAll: true });
    expect(readStore(file).approvals.map((a) => a.approvalRef)).toEqual(["owner:1", "owner:2"]);
  });

  it("a real recovery process defers to a live lock holder and then preserves its newer approval", () => {
    const file = newFile();
    writeStore(file, { version: 2, records: [interruptedRecord()], approvals: [approval(1, "owner:1", [THREADS, X])] });

    // A cooperating process is mid-transaction: it holds the lock and has not committed yet.
    fs.writeFileSync(`${file}.lock`, "", { mode: 0o600 });
    const blocked = constructInChild(file, { lockTimeoutMs: 50 });
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain("locked by another process");
    // Nothing was written and the holder's lock is untouched.
    expect(readStore(file).approvals.map((a) => a.sequence)).toEqual([1]);
    expect(readStore(file).records[0].state).toBe("submitting");
    expect(fs.existsSync(`${file}.lock`)).toBe(true);

    // The holder commits its newer approval, then releases the lock.
    writeStore(file, { version: 2, records: [interruptedRecord()], approvals: [approval(1, "owner:1", [THREADS, X]), approval(2, "owner:2", [THREADS])] });
    fs.rmSync(`${file}.lock`, { force: true });

    // The late starter now recovers under the lock and KEEPS the newer approval.
    const recovered = constructInChild(file);
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(recovered.report).toMatchObject({ wrote: true, state: "unknown", approvalRef: "owner:2", maxSequence: 2 });
    expect(readStore(file).approvals.map((a) => a.approvalRef)).toEqual(["owner:1", "owner:2"]);
    expect(readStore(file).records[0].state).toBe("unknown");
  });

  it("refuses to initialize in-process while a live lock holder exists", () => {
    const file = newFile();
    writeStore(file, { version: 2, records: [interruptedRecord()], approvals: [approval(1, "owner:1", [THREADS])] });
    const seeded = fs.readFileSync(file, "utf8");
    fs.writeFileSync(`${file}.lock`, "", { mode: 0o600 });
    writes.length = 0;

    expect(() => new PublicationLedger({ file, lockTimeoutMs: 40 })).toThrow(/locked by another process/);

    expect(writes).toHaveLength(0);
    expect(fs.readFileSync(file, "utf8")).toBe(seeded);
    expect(fs.existsSync(`${file}.lock`)).toBe(true); // the failed initializer did not remove it
    fs.rmSync(`${file}.lock`, { force: true });
  });

  it("a restart keeps an interrupted submit unknown and never re-submits", () => {
    const file = newFile();
    const a = new PublicationLedger({ file });
    a.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [X], approvalRef: "owner:1" });
    const intent = a.commitIntent({ platform: "x", account: "@knower", canonicalSource: CANONICAL, contentVersion: "v1" });
    expect(a.beginSubmit(intent.id)).toBe(true); // process dies mid-submit

    const restarted = new PublicationLedger({ file });
    expect(restarted.get(intent.id)).toMatchObject({ state: "unknown", attempts: 1 });
    expect(restarted.beginSubmit(intent.id)).toBe(false);
    expect(restarted.commitIntent({ platform: "x", account: "@knower", canonicalSource: CANONICAL, contentVersion: "v1" }).action).toBe("review");
    expect(restarted.currentApproval(CANONICAL)).toMatchObject({ approvalRef: "owner:1" });
  });
});
