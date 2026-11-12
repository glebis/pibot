import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PublicationLedger, publicationOperationId, type PublicationIdentity } from "./publication-ledger.js";
import { testTmpDir } from "../test-temp.js";

const identity = (contentVersion = "v1"): PublicationIdentity => ({
  platform: "threads",
  account: "@knower",
  canonicalSource: "brief:2026-11-11/daily-digest",
  contentVersion,
});

describe("publication intent ledger (bd pibot-0xpf.9)", () => {
  const dirs: string[] = [];
  const file = () => {
    const dir = testTmpDir("pibot-publication-");
    dirs.push(dir);
    return path.join(dir, "publications.json");
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("persists intent BEFORE the external submit", () => {
    const filePath = file();
    const ledger = new PublicationLedger({ file: filePath });
    const decision = ledger.commitIntent(identity(), { approvalRef: "owner:581250", composerReadback: "exact composer text" });
    expect(decision.action).toBe("submit");
    const stored = JSON.parse(fs.readFileSync(filePath, "utf8")) as { records: Array<{ state: string; approvalRef: string; composerReadback: string }> };
    expect(stored.records).toHaveLength(1);
    expect(stored.records[0]).toMatchObject({ state: "intent", approvalRef: "owner:581250", composerReadback: "exact composer text" });
  });

  it("serializes two callers that both received submit: only one transition succeeds", () => {
    const ledger = new PublicationLedger();
    const a = ledger.commitIntent(identity());
    const b = ledger.commitIntent(identity());
    expect([a.action, b.action]).toEqual(["submit", "submit"]);
    expect(ledger.beginSubmit(a.id)).toBe(true);
    expect(ledger.beginSubmit(b.id)).toBe(false);
    expect(ledger.get(a.id)?.attempts).toBe(1);
  });

  it("repeated approval cannot produce a second submit after publication", () => {
    const ledger = new PublicationLedger();
    const first = ledger.commitIntent(identity());
    expect(ledger.beginSubmit(first.id)).toBe(true);
    ledger.markPublished(first.id, { postId: "17900000000000001", url: "https://threads.net/p/1" });

    const again = ledger.commitIntent(identity());
    expect(again.action).toBe("suppress");
    expect(ledger.beginSubmit(first.id)).toBe(false);
    expect(ledger.get(first.id)?.attempts).toBe(1);
    expect(ledger.get(first.id)?.confirmed).toMatchObject({ postId: "17900000000000001", url: "https://threads.net/p/1", evidence: "platform_receipt" });
  });

  it("a timeout AFTER submit stays unknown and never becomes 'not sent' from missing visibility", () => {
    const ledger = new PublicationLedger();
    const d = ledger.commitIntent(identity());
    expect(ledger.beginSubmit(d.id)).toBe(true);
    expect(ledger.markUnconfirmed(d.id, "click timed out; no navigation observed")?.state).toBe("unknown");

    // Propagation lag: a read-only reconciliation does not see it yet.
    const reconciled = ledger.reconcile(d.id, { found: false });
    expect(reconciled?.state).toBe("unknown");
    expect(reconciled?.error).toContain("does not prove it was not sent");
    expect(reconciled?.confirmed).toBeUndefined();

    // A repeated approval is review-only; nothing may submit.
    const again = ledger.commitIntent(identity());
    expect(again.action).toBe("review");
    expect(again.reason).toContain("unconfirmed");
    expect(ledger.beginSubmit(d.id)).toBe(false);
  });

  it("a restart keeps an interrupted submit unknown instead of retrying it", () => {
    const filePath = file();
    const first = new PublicationLedger({ file: filePath });
    const d = first.commitIntent(identity());
    expect(first.beginSubmit(d.id)).toBe(true); // process dies while submitting

    const reopened = new PublicationLedger({ file: filePath });
    expect(reopened.get(d.id)).toMatchObject({ state: "unknown", attempts: 1 });
    expect(reopened.beginSubmit(d.id)).toBe(false);
    expect(reopened.commitIntent(identity()).action).toBe("review");
  });

  it("reconciliation that DOES see the post records a truthful readback receipt", () => {
    const ledger = new PublicationLedger();
    const d = ledger.commitIntent(identity());
    ledger.beginSubmit(d.id);
    ledger.markUnconfirmed(d.id, "timeout after click");
    const found = ledger.reconcile(d.id, { found: true, postId: "17900000000000009", url: "https://threads.net/p/9" });
    expect(found).toMatchObject({
      state: "published",
      confirmed: { postId: "17900000000000009", url: "https://threads.net/p/9", evidence: "readback" },
    });
  });

  it("refuses a changed-text retry against the same canonical source", () => {
    const ledger = new PublicationLedger();
    const v1 = ledger.commitIntent(identity("v1"));
    expect(v1.action).toBe("submit");
    const v2 = ledger.commitIntent(identity("v2"));
    expect(v2.action).toBe("review");
    expect(v2.reason).toContain("changed-text retry");
    expect(ledger.beginSubmit(v2.id)).toBe(false);
    expect(ledger.list()).toHaveLength(1);
  });

  it("records historical posts only with a real receipt or an explicit unverified marker", () => {
    const ledger = new PublicationLedger();
    expect(() => ledger.recordHistorical(identity("hist-1"), { verified: true })).toThrow(/real post id or url/);
    const verified = ledger.recordHistorical(identity("hist-1"), { verified: true, postId: "17900000000000002" });
    expect(verified).toMatchObject({ state: "published", confirmed: { postId: "17900000000000002", evidence: "platform_receipt" } });

    const unverified = ledger.recordHistorical(identity("hist-2"), { verified: false, note: "id unknown at review time" });
    expect(unverified).toMatchObject({ state: "unknown", unverifiedHistory: true });
    expect(unverified.confirmed).toBeUndefined();
    expect(ledger.get(unverified.id)?.confirmed).toBeUndefined();
  });

  it("keeps operation identity stable across processes for the same content", () => {
    expect(publicationOperationId(identity())).toBe(publicationOperationId({ ...identity() }));
    expect(publicationOperationId(identity("v2"))).not.toBe(publicationOperationId(identity("v1")));
  });
});
