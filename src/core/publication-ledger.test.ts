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

  it("includes the media version in the identity only when it is set", () => {
    expect(publicationOperationId(identity())).toBe(publicationOperationId({ ...identity(), mediaVersion: "" }));
    expect(publicationOperationId({ ...identity(), mediaVersion: "m1" })).not.toBe(publicationOperationId(identity()));
    expect(publicationOperationId({ ...identity(), mediaVersion: "m1" })).not.toBe(
      publicationOperationId({ ...identity(), mediaVersion: "m2" }),
    );
  });
});

// ─── Approval scope and version (bd pibot-dkpg review 15 Nov) ────────────────
//
// The Morphicons incident: a stale child reported "both approved/queued" while the owner had
// restricted the operation to Threads, and an X post still went out. These fixtures bind
// approval to the canonical operation, destination set and content/media version, and prove
// the final submit boundary rechecks it.

const CANONICAL = "brief:morphicons-2026-11-15";
const THREADS = { platform: "threads", account: "@knower" };
const X = { platform: "x", account: "@knower" };
const threadsPost = (contentVersion = "v1", mediaVersion?: string): PublicationIdentity => ({
  ...THREADS,
  canonicalSource: CANONICAL,
  contentVersion,
  ...(mediaVersion ? { mediaVersion } : {}),
});
const xPost = (contentVersion = "v1", mediaVersion?: string): PublicationIdentity => ({
  ...X,
  canonicalSource: CANONICAL,
  contentVersion,
  ...(mediaVersion ? { mediaVersion } : {}),
});

describe("publication approval scope (bd pibot-dkpg)", () => {
  const file = () => path.join(testTmpDir("pibot-publication-scope-"), "publications.json");

  it("a newer Threads-only restriction revokes the stale both-platform X intent", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({
      canonicalSource: CANONICAL,
      contentVersion: "v1",
      destinations: [THREADS, X],
      approvalRef: "owner:581902",
      note: "both platforms approved",
    });

    const threads = ledger.commitIntent(threadsPost(), { approvalRef: "owner:581902" });
    const x = ledger.commitIntent(xPost(), { approvalRef: "owner:581902" });
    expect([threads.action, x.action]).toEqual(["submit", "submit"]);

    // 581903: owner restricts the same canonical operation to Threads only.
    ledger.recordApproval({
      canonicalSource: CANONICAL,
      contentVersion: "v1",
      destinations: [THREADS],
      approvalRef: "owner:581903",
      note: "Threads only",
    });

    const xAgain = ledger.commitIntent(xPost());
    expect(xAgain.action).toBe("suppress");
    expect(xAgain.reason).toContain("not in the latest approval scope");
    expect(ledger.get(x.id)).toMatchObject({ state: "revoked", revokedBySequence: 2, scopeSupersededBy: 2 });
    expect(ledger.beginSubmit(x.id)).toBe(false);
    expect(ledger.list()).toHaveLength(2); // no duplicate/rewritten row

    // Threads was in the new scope and was never revoked.
    expect(ledger.get(threads.id)?.state).toBe("intent");
    expect(ledger.beginSubmit(threads.id)).toBe(true);
  });

  it("a revocation survives restart and still blocks the final submit boundary", () => {
    const filePath = file();
    const first = new PublicationLedger({ file: filePath });
    first.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581902" });
    const x = first.commitIntent(xPost());
    first.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:581903" });
    expect(first.get(x.id)?.state).toBe("revoked");

    const reopened = new PublicationLedger({ file: filePath });
    expect(reopened.get(x.id)).toMatchObject({ state: "revoked", revokedBySequence: 2 });
    expect(reopened.beginSubmit(x.id)).toBe(false);
    expect(reopened.commitIntent(xPost()).action).toBe("suppress");
    expect(reopened.currentApproval(CANONICAL)).toMatchObject({ approvalRef: "owner:581903", sequence: 2 });
  });

  it("a submit decision captured before a restriction cannot act after it", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581902" });
    const stale = ledger.commitIntent(xPost());
    expect(stale.action).toBe("submit");

    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:581903" });

    // The stale caller still holds `id` and would call beginSubmit right before the click.
    expect(ledger.beginSubmit(stale.id, { contentVersion: "v1", destination: X })).toBe(false);
    expect(ledger.get(stale.id)?.attempts).toBe(0);
    expect(ledger.get(stale.id)?.state).toBe("revoked");
  });

  it("rechecks the version and destination at the final submit boundary", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({
      canonicalSource: CANONICAL,
      contentVersion: "v1",
      mediaVersion: "m1",
      destinations: [THREADS],
      approvalRef: "owner:581902",
    });
    const intent = ledger.commitIntent(threadsPost("v1", "m1"));
    expect(intent.action).toBe("submit");

    expect(ledger.beginSubmit(intent.id, { contentVersion: "v2" })).toBe(false);
    expect(ledger.beginSubmit(intent.id, { mediaVersion: "m2" })).toBe(false);
    expect(ledger.beginSubmit(intent.id, { destination: X })).toBe(false);
    expect(ledger.get(intent.id)).toMatchObject({ state: "intent", attempts: 0 });

    expect(ledger.beginSubmit(intent.id, { contentVersion: "v1", mediaVersion: "m1", destination: THREADS })).toBe(true);
    expect(ledger.get(intent.id)?.attempts).toBe(1);
  });

  it("serializes concurrent callers for the same destination but allows each approved destination once", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581902" });

    const a = ledger.commitIntent(xPost());
    const b = ledger.commitIntent(xPost());
    expect([a.action, b.action]).toEqual(["submit", "submit"]);
    expect(ledger.beginSubmit(a.id)).toBe(true);
    expect(ledger.beginSubmit(b.id)).toBe(false);
    expect(ledger.get(a.id)?.attempts).toBe(1);

    const threads = ledger.commitIntent(threadsPost());
    expect(threads.action).toBe("submit");
    expect(ledger.beginSubmit(threads.id)).toBe(true);
  });

  it("keeps a pre-restriction submission truthful instead of revoking or deleting it", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581902" });
    const x = ledger.commitIntent(xPost());
    expect(ledger.beginSubmit(x.id)).toBe(true); // submit started before the restriction

    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:581903" });

    // Already submitted: not revoked, not rewritten as "not sent".
    expect(ledger.get(x.id)).toMatchObject({ state: "submitting", attempts: 1, scopeSupersededBy: 2 });
    expect(ledger.markUnconfirmed(x.id, "click timed out after submit")?.state).toBe("unknown");
    expect(ledger.reconcile(x.id, { found: false })?.state).toBe("unknown");
    const again = ledger.commitIntent(xPost());
    expect(again.action).toBe("review");
    expect(again.reason).toContain("before a later restriction");
    expect(ledger.beginSubmit(x.id)).toBe(false);
    expect(ledger.get(x.id)?.attempts).toBe(1);
  });

  it("does not delete or resend a post published before the restriction", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581902" });
    const x = ledger.commitIntent(xPost());
    ledger.beginSubmit(x.id);
    ledger.markPublished(x.id, { postId: "17900000000000011", url: "https://x.com/knower/1" });

    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:581903" });
    expect(ledger.get(x.id)).toMatchObject({
      state: "published",
      attempts: 1,
      scopeSupersededBy: 2,
      confirmed: { postId: "17900000000000011", evidence: "platform_receipt" },
    });
    const again = ledger.commitIntent(xPost());
    expect(again.action).toBe("suppress");
    expect(again.reason).toContain("before a later restriction");
    expect(ledger.beginSubmit(x.id)).toBe(false);
  });

  it("a later explicit both-platform approval re-authorizes a never-submitted intent once", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581902" });
    const x = ledger.commitIntent(xPost());
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:581903" });
    expect(ledger.get(x.id)?.state).toBe("revoked");

    // 581969: owner explicitly authorizes both platforms again.
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581969" });
    const reauthorized = ledger.commitIntent(xPost(), { approvalRef: "owner:581969" });
    expect(reauthorized.action).toBe("submit");
    expect(reauthorized.record).toMatchObject({ state: "intent", attempts: 0, approvalVersion: 3 });
    expect(ledger.beginSubmit(x.id)).toBe(true);
    expect(ledger.get(x.id)?.attempts).toBe(1);
  });

  it("a later both-platform approval never resurrects an already published X post", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581902" });
    const x = ledger.commitIntent(xPost());
    ledger.beginSubmit(x.id);
    ledger.markPublished(x.id, { postId: "17900000000000012" });
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:581903" });
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581969" });

    const again = ledger.commitIntent(xPost());
    expect(again.action).toBe("suppress");
    expect(ledger.beginSubmit(x.id)).toBe(false);
    expect(ledger.get(x.id)?.attempts).toBe(1);
  });

  it("refuses a destination outside the approved content or media version", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({
      canonicalSource: CANONICAL,
      contentVersion: "v1",
      mediaVersion: "m1",
      destinations: [THREADS],
      approvalRef: "owner:581902",
    });

    const wrongMedia = ledger.commitIntent(threadsPost("v1", "m2"));
    expect(wrongMedia.action).toBe("suppress");
    expect(wrongMedia.reason).toContain("media version");
    expect(wrongMedia.record).toBeUndefined();

    const wrongContent = ledger.commitIntent(threadsPost("v2", "m1"));
    expect(wrongContent.action).toBe("suppress");
    expect(wrongContent.reason).toContain("content version");

    const wrongDestination = ledger.commitIntent(xPost("v1", "m1"));
    expect(wrongDestination.action).toBe("suppress");
    expect(wrongDestination.reason).toContain("destination x/@knower");
    expect(ledger.list()).toHaveLength(0);
  });

  it("serializes submits across separate ledger instances (one process per step)", () => {
    const filePath = file();
    new PublicationLedger({ file: filePath }).recordApproval({
      canonicalSource: CANONICAL,
      contentVersion: "v1",
      destinations: [THREADS, X],
      approvalRef: "owner:581902",
    });
    const a = new PublicationLedger({ file: filePath });
    const b = new PublicationLedger({ file: filePath });
    const fromA = a.commitIntent(xPost());
    const fromB = b.commitIntent(xPost());
    expect([fromA.action, fromB.action]).toEqual(["submit", "submit"]);

    expect(a.beginSubmit(fromA.id)).toBe(true);
    expect(b.beginSubmit(fromB.id)).toBe(false); // reloads the committed `submitting` state
    expect(b.get(fromB.id)?.attempts).toBe(1);
  });

  it("a restriction recorded by one process blocks another process's captured submit", () => {
    const filePath = file();
    const owner = new PublicationLedger({ file: filePath });
    owner.recordApproval({
      canonicalSource: CANONICAL,
      contentVersion: "v1",
      destinations: [THREADS, X],
      approvalRef: "owner:581902",
    });
    const worker = new PublicationLedger({ file: filePath });
    const captured = worker.commitIntent(xPost());
    expect(captured.action).toBe("submit");

    owner.recordApproval({
      canonicalSource: CANONICAL,
      contentVersion: "v1",
      destinations: [THREADS],
      approvalRef: "owner:581903",
    });

    // The worker's decision was captured before the restriction; the final boundary reloads.
    expect(worker.beginSubmit(captured.id)).toBe(false);
    expect(worker.get(captured.id)?.state).toBe("revoked");
  });

  it("persists the authorizing approval version when an existing intent is reused", () => {
    const filePath = file();
    const first = new PublicationLedger({ file: filePath });
    first.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581902" });
    const intent = first.commitIntent(xPost(), { approvalRef: "owner:581902" });
    first.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:581907" });

    const again = first.commitIntent(xPost(), { approvalRef: "owner:581907" });
    expect(again.action).toBe("submit");
    expect(again.record?.approvalVersion).toBe(2);

    const reopened = new PublicationLedger({ file: filePath });
    expect(reopened.get(intent.id)).toMatchObject({ state: "intent", approvalVersion: 2, attempts: 0 });
  });

  it("lets an explicitly approved new content version replace a revoked, never-submitted one", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:581902" });
    expect(ledger.commitIntent(threadsPost("v1")).action).toBe("submit");

    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v2", destinations: [THREADS], approvalRef: "owner:581905" });
    expect(ledger.currentApproval(CANONICAL)?.contentVersion).toBe("v2");

    const v2 = ledger.commitIntent(threadsPost("v2"), { approvalRef: "owner:581905" });
    expect(v2.action).toBe("submit");
    expect(ledger.beginSubmit(v2.id)).toBe(true);
  });

  it("still refuses a new content version when the earlier one may already be published", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:581902" });
    const v1 = ledger.commitIntent(threadsPost("v1"));
    ledger.beginSubmit(v1.id);
    ledger.markPublished(v1.id, { postId: "17900000000000015" });

    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v2", destinations: [THREADS], approvalRef: "owner:581905" });
    const v2 = ledger.commitIntent(threadsPost("v2"));
    expect(v2.action).toBe("review");
    expect(v2.reason).toContain("already published under another content version");
    expect(ledger.beginSubmit(v2.id)).toBe(false);
  });

  it("requires a real receipt for an accepted/queued submit and stays unconfirmed", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:581902" });
    const intent = ledger.commitIntent(threadsPost());
    expect(ledger.beginSubmit(intent.id)).toBe(true);

    expect(() => ledger.markAccepted(intent.id, { ref: "   " })).toThrow(/acknowledgement receipt/);
    const accepted = ledger.markAccepted(intent.id, { kind: "queued", ref: "queue-42" });
    expect(accepted).toMatchObject({
      state: "unknown",
      submitReceipt: { kind: "queued", ref: "queue-42" },
      attempts: 1,
    });
    expect(accepted?.confirmed).toBeUndefined();
    expect(ledger.commitIntent(threadsPost()).action).toBe("review");
    expect(ledger.beginSubmit(intent.id)).toBe(false);

    const confirmed = ledger.reconcile(intent.id, { found: true, postId: "17900000000000013" });
    expect(confirmed).toMatchObject({ state: "published", confirmed: { postId: "17900000000000013", evidence: "readback" } });
  });
});

describe("publication ledger durability guards (bd pibot-dkpg)", () => {
  const file = () => path.join(testTmpDir("pibot-publication-durable-"), "publications.json");

  it("fails closed on an unreadable ledger instead of treating it as empty history", () => {
    const filePath = file();
    fs.writeFileSync(filePath, "{ not json", "utf8");
    expect(() => new PublicationLedger({ file: filePath })).toThrow(/unreadable/);
    expect(fs.readFileSync(filePath, "utf8")).toBe("{ not json"); // evidence not overwritten
  });

  it("refuses to overwrite a live publication record with historical data", () => {
    const ledger = new PublicationLedger();
    const intent = ledger.commitIntent(xPost());
    expect(ledger.beginSubmit(intent.id)).toBe(true);
    expect(() => ledger.recordHistorical(xPost(), { verified: true, postId: "17900000000000014" })).toThrow(/refusing to overwrite/);
    expect(ledger.get(intent.id)).toMatchObject({ state: "submitting", attempts: 1 });
  });

  it("bounds read-only reconciliation without ever turning unknown into not sent", () => {
    const ledger = new PublicationLedger({ maxReconcileAttempts: 2 });
    const intent = ledger.commitIntent(xPost());
    ledger.beginSubmit(intent.id);
    ledger.markUnconfirmed(intent.id, "timeout after click");

    const first = ledger.reconcile(intent.id, { found: false });
    expect(first?.state).toBe("unknown");
    expect(first?.error).toContain("does not prove it was not sent");
    const second = ledger.reconcile(intent.id, { found: false });
    expect(second?.state).toBe("unknown");
    expect(second?.error).toContain("budget exhausted");
    expect(second?.reconcileAttempts).toBe(2);
    expect(ledger.beginSubmit(intent.id)).toBe(false);
  });
});
