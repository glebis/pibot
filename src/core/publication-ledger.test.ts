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

/**
 * Synchronous reserve-then-complete, standing in for the external adapter's two-step call. The
 * reservation (and its consumed attempt) happens BEFORE `completeReconcile`, exactly like the
 * real read-only adapter, so the budget tests exercise the production ordering.
 */
function reconcileNow(
  ledger: PublicationLedger,
  id: string,
  observed: { found: boolean; postId?: string; url?: string },
  opts: { maxAttempts?: number } = {},
) {
  const reservation = ledger.reserveReconcile(id, opts);
  if (!reservation) return ledger.get(id);
  return ledger.completeReconcile(reservation, observed);
}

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
    const reconciled = reconcileNow(ledger, d.id, { found: false });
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
    const found = reconcileNow(ledger, d.id, { found: true, postId: "17900000000000009", url: "https://threads.net/p/9" });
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
    expect(reconcileNow(ledger, x.id, { found: false })?.state).toBe("unknown");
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

    const confirmed = reconcileNow(ledger, intent.id, { found: true, postId: "17900000000000013" });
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

    const first = reconcileNow(ledger, intent.id, { found: false });
    expect(first?.state).toBe("unknown");
    expect(first?.error).toContain("does not prove it was not sent");
    const second = reconcileNow(ledger, intent.id, { found: false });
    expect(second?.state).toBe("unknown");
    expect(second?.error).toContain("budget exhausted");
    expect(second?.reconcileAttempts).toBe(2);
    expect(ledger.beginSubmit(intent.id)).toBe(false);
  });
});

// ─── dkpg audit follow-up (findings 2–4) ─────────────────────────────────────
//
// Each fixture fails against the implementation the audit reviewed and passes now.

describe("publication sibling scan across every content version (dkpg finding 2)", () => {
  it("an approved v3 cannot submit when a revoked v1 hides a published v2 sibling", () => {
    const ledger = new PublicationLedger();
    // v1 never submitted, then revoked by the v2 approval.
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:1" });
    const v1 = ledger.commitIntent(threadsPost("v1"));
    expect(v1.action).toBe("submit");
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v2", destinations: [THREADS], approvalRef: "owner:2" });
    expect(ledger.get(v1.id)?.state).toBe("revoked");

    // v2 actually published.
    const v2 = ledger.commitIntent(threadsPost("v2"));
    expect(v2.action).toBe("submit");
    expect(ledger.beginSubmit(v2.id)).toBe(true);
    ledger.markPublished(v2.id, { postId: "17900000000000021" });

    // A third approval authorizes v3. The revoked v1 sibling must not hide the published v2.
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v3", destinations: [THREADS], approvalRef: "owner:3" });
    const v3 = ledger.commitIntent(threadsPost("v3"));
    expect(v3.action).toBe("review");
    expect(v3.reason).toContain("already published under another content version");
    expect(ledger.beginSubmit(v3.id)).toBe(false);
    expect(ledger.list()).toHaveLength(2); // v1 + v2 only; no v3 intent written
  });

  it("reusing a revoked v1 after v2 published is refused instead of submitting", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:1" });
    const v1 = ledger.commitIntent(threadsPost("v1"));
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v2", destinations: [THREADS], approvalRef: "owner:2" });
    const v2 = ledger.commitIntent(threadsPost("v2"));
    ledger.beginSubmit(v2.id);
    ledger.markPublished(v2.id, { postId: "17900000000000022" });
    expect(ledger.get(v1.id)?.state).toBe("revoked");

    // The owner re-approves the ORIGINAL v1 text. The revoked v1 row must not be resurrected
    // into a second post next to the published v2.
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:3" });
    const reused = ledger.commitIntent(threadsPost("v1"));
    expect(reused.action).toBe("review");
    expect(reused.reason).toContain("already published under another content version");
    expect(ledger.beginSubmit(v1.id)).toBe(false);
    expect(ledger.get(v1.id)).toMatchObject({ state: "revoked", attempts: 0 });
  });

  it("refuses the final submit when a sibling was published after this intent was captured", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v2", destinations: [THREADS], approvalRef: "owner:2" });
    const v2 = ledger.commitIntent(threadsPost("v2"));
    expect(v2.action).toBe("submit");

    // Synthetic persisted state: another content version of the same canonical source reached
    // the platform while this intent waited. Written through the public API shape (a published
    // row with its real receipt) so the final boundary sees a legitimate sibling.
    const siblingIdentity = threadsPost("v1");
    const siblingId = publicationOperationId(siblingIdentity);
    (ledger as unknown as { records: Map<string, unknown> }).records.set(siblingId, {
      ...siblingIdentity,
      id: siblingId,
      state: "published",
      createdAt: 1,
      updatedAt: 1,
      attempts: 1,
      confirmed: { postId: "17900000000000023", confirmedAt: 1, evidence: "platform_receipt" },
    });

    expect(ledger.beginSubmit(v2.id)).toBe(false);
    expect(ledger.get(v2.id)).toMatchObject({ state: "revoked", attempts: 0 });
  });

  it("still allows a never-submitted sibling to be replaced by an explicitly approved version", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:1" });
    ledger.commitIntent(threadsPost("v1")); // revoked below, never submitted
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v2", destinations: [THREADS], approvalRef: "owner:2" });
    const v2 = ledger.commitIntent(threadsPost("v2"));
    expect(v2.action).toBe("submit");
    expect(ledger.beginSubmit(v2.id)).toBe(true);
  });

  it("still refuses a changed-text retry when no explicit approval exists", () => {
    // No approval at all: the pre-existing changed-text guard must keep refusing.
    const ledger = new PublicationLedger();
    const v1 = ledger.commitIntent(threadsPost("v1"));
    expect(v1.action).toBe("submit");
    const v2 = ledger.commitIntent(threadsPost("v2"));
    expect(v2.action).toBe("review");
    expect(v2.reason).toContain("changed-text retry");
    expect(ledger.beginSubmit(v2.id)).toBe(false);
  });

  it("does not let an explicitly approved version slide past a definitively failed sibling without approval", () => {
    const ledger = new PublicationLedger();
    // A v1 attempt that the platform definitively refused, with no approval recorded.
    const v1 = ledger.commitIntent(threadsPost("v1"));
    ledger.beginSubmit(v1.id);
    ledger.markFailed(v1.id, "platform rejected the operation");
    expect(ledger.get(v1.id)?.state).toBe("failed");

    const v2 = ledger.commitIntent(threadsPost("v2"));
    expect(v2.action).toBe("review");
    expect(v2.reason).toContain("explicit approval");

    // With an explicit approval for v2 the retry is legitimate.
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v2", destinations: [THREADS], approvalRef: "owner:9" });
    const approved = ledger.commitIntent(threadsPost("v2"), { approvalRef: "owner:9" });
    expect(approved.action).toBe("submit");
    expect(ledger.beginSubmit(approved.id)).toBe(true);
  });
});

describe("explicit cancel-all revocation (dkpg finding 3)", () => {
  it("revokes every pending destination, persists, and refuses old-version attempts", () => {
    const filePath = path.join(testTmpDir("pibot-publication-cancel-all-"), "publications.json");
    const ledger = new PublicationLedger({ file: filePath });
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:1" });
    const threads = ledger.commitIntent(threadsPost("v1"));
    const x = ledger.commitIntent(xPost("v1"));
    expect([threads.action, x.action]).toEqual(["submit", "submit"]);

    // Owner cancels everything for this canonical source: an explicit empty destination set.
    const revoked = ledger.recordApproval({
      canonicalSource: CANONICAL,
      contentVersion: "v1",
      destinations: [],
      approvalRef: "owner:581260",
      note: "cancel all publishing for this brief",
    });
    expect(revoked).toMatchObject({ revokedAll: true, destinations: [] });
    expect(ledger.get(threads.id)).toMatchObject({ state: "revoked" });
    expect(ledger.get(x.id)).toMatchObject({ state: "revoked" });

    // Old callers holding a captured id/version still cannot submit.
    expect(ledger.beginSubmit(threads.id)).toBe(false);
    expect(ledger.beginSubmit(x.id)).toBe(false);
    for (const [identity] of [[threadsPost("v1")], [xPost("v1")]] as const) {
      const again = ledger.commitIntent(identity);
      expect(again.action).toBe("suppress");
      expect(again.reason).toContain("revoked every destination");
    }

    const reopened = new PublicationLedger({ file: filePath });
    expect(reopened.currentApproval(CANONICAL)).toMatchObject({ approvalRef: "owner:581260", revokedAll: true });
    expect(reopened.get(threads.id)?.state).toBe("revoked");
    expect(reopened.beginSubmit(x.id)).toBe(false);
    expect(reopened.commitIntent(xPost("v1")).action).toBe("suppress");
  });

  it("retains evidence of an already-submitted destination instead of pretending it was cancelled", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS, X], approvalRef: "owner:1" });
    const threads = ledger.commitIntent(threadsPost("v1"));
    const x = ledger.commitIntent(xPost("v1"));
    ledger.beginSubmit(x.id);
    ledger.markPublished(x.id, { postId: "17900000000000031", url: "https://x.com/knower/31" });
    ledger.beginSubmit(threads.id);
    ledger.markUnconfirmed(threads.id, "click timed out");

    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [], approvalRef: "owner:581261" });

    expect(ledger.get(x.id)).toMatchObject({
      state: "published",
      attempts: 1,
      scopeSupersededBy: 2,
      confirmed: { postId: "17900000000000031" },
    });
    expect(ledger.get(threads.id)).toMatchObject({ state: "unknown", attempts: 1, scopeSupersededBy: 2 });
    // Reconciliation is still allowed for the in-flight record; no new submit is.
    expect(reconcileNow(ledger, threads.id, { found: true, postId: "17900000000000032" })?.state).toBe("published");
    expect(ledger.beginSubmit(threads.id)).toBe(false);
  });

  it("a later explicit approval can still re-authorize after a cancel-all", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:1" });
    const threads = ledger.commitIntent(threadsPost("v1"));
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [], approvalRef: "owner:2" });
    expect(ledger.get(threads.id)?.state).toBe("revoked");

    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:3" });
    const again = ledger.commitIntent(threadsPost("v1"));
    expect(again.action).toBe("submit");
    expect(ledger.beginSubmit(threads.id)).toBe(true);
  });
});

describe("bounded reconciliation actually stops reading (dkpg finding 4)", () => {
  it("refuses the read past the budget instead of only changing the message", () => {
    const ledger = new PublicationLedger({ maxReconcileAttempts: 2 });
    const intent = ledger.commitIntent(xPost());
    ledger.beginSubmit(intent.id);
    ledger.markUnconfirmed(intent.id, "timeout");

    expect(ledger.reconcileBudget(intent.id)).toMatchObject({ allowed: true, attempts: 0, maxAttempts: 2, exhausted: false });
    reconcileNow(ledger, intent.id, { found: false });
    expect(ledger.reconcileBudget(intent.id)).toMatchObject({ allowed: true, attempts: 1 });
    reconcileNow(ledger, intent.id, { found: false });
    // Budget is now spent: the predicate refuses BEFORE any further read.
    expect(ledger.reconcileBudget(intent.id)).toMatchObject({ allowed: false, attempts: 2, exhausted: true });

    // Reserving anyway must not increase the counter or perform another "read".
    expect(ledger.reserveReconcile(intent.id)).toBeUndefined();
    const blocked = ledger.get(intent.id);
    expect(blocked).toMatchObject({ state: "unknown", reconcileAttempts: 2, reconcileExhausted: true });
    expect(blocked?.error).toContain("budget exhausted");
    expect(ledger.reserveReconcile(intent.id)).toBeUndefined();
    expect(ledger.get(intent.id)?.reconcileAttempts).toBe(2);
  });

  it("keeps the exhausted state across restart and never resets it automatically", () => {
    const filePath = path.join(testTmpDir("pibot-publication-reconcile-bound-"), "publications.json");
    const first = new PublicationLedger({ file: filePath, maxReconcileAttempts: 1 });
    const intent = first.commitIntent(xPost());
    first.beginSubmit(intent.id);
    first.markUnconfirmed(intent.id, "timeout");
    reconcileNow(first, intent.id, { found: false });
    expect(first.reconcileBudget(intent.id)).toMatchObject({ allowed: false, exhausted: true });

    const reopened = new PublicationLedger({ file: filePath, maxReconcileAttempts: 1 });
    expect(reopened.reconcileBudget(intent.id)).toMatchObject({ allowed: false, exhausted: true, attempts: 1 });
    expect(reconcileNow(reopened, intent.id, { found: false })?.reconcileAttempts).toBe(1);
    // A raised budget does not resurrect reads by itself; the durable exhaustion marker wins.
    expect(reopened.reconcileBudget(intent.id, { maxAttempts: 99 })).toMatchObject({ allowed: false, exhausted: true });
    expect(reopened.beginSubmit(intent.id)).toBe(false);
  });
});

// ─── Atomic reconciliation reservation (dkpg P2 follow-up) ────────────────────
//
// The audited `reconcileBudget` was a read-only check: two instances with `maxAttempts: 1` both
// saw `allowed: true`, both performed the external read, and only then counted one attempt each.
// The fix persists the attempt and a reservation token under the cross-process lock BEFORE any
// callback, and completion requires that token.

describe("atomic reconciliation reservation (dkpg P2)", () => {
  const seededUnknown = (file: string, maxReconcileAttempts = 1) => {
    const ledger = new PublicationLedger({ file, maxReconcileAttempts });
    const intent = ledger.commitIntent(xPost());
    ledger.beginSubmit(intent.id);
    ledger.markUnconfirmed(intent.id, "timeout after click");
    return { ledger, id: intent.id };
  };

  it("two instances with max 1 perform exactly one read callback", async () => {
    const file = path.join(testTmpDir("pibot-publication-reserve-"), "publications.json");
    const { id } = seededUnknown(file, 1);
    const a = new PublicationLedger({ file, maxReconcileAttempts: 1 });
    const b = new PublicationLedger({ file, maxReconcileAttempts: 1 });
    let reads = 0;

    const observed = { found: false };
    const [fromA, fromB] = await Promise.all([
      a.reconcileReserved(id, () => {
        reads += 1;
        return observed;
      }),
      b.reconcileReserved(id, () => {
        reads += 1;
        return observed;
      }),
    ]);

    expect(reads).toBe(1);
    // The losing instance never read and got the committed record (still unknown, attempt spent).
    expect(fromA?.reconcileAttempts).toBe(1);
    expect(fromB?.reconcileAttempts).toBe(1);
    expect(a.get(id)).toMatchObject({ state: "unknown", reconcileAttempts: 1, reconcileExhausted: true });
  });

  it("concurrent callers in one process perform exactly one read", async () => {
    const ledger = new PublicationLedger({ maxReconcileAttempts: 1 });
    const intent = ledger.commitIntent(xPost());
    ledger.beginSubmit(intent.id);
    ledger.markUnconfirmed(intent.id, "timeout");
    let reads = 0;

    await Promise.all([
      ledger.reconcileReserved(intent.id, () => {
        reads += 1;
        return { found: false };
      }),
      ledger.reconcileReserved(intent.id, () => {
        reads += 1;
        return { found: false };
      }),
      ledger.reconcileReserved(intent.id, () => {
        reads += 1;
        return { found: false };
      }),
    ]);

    expect(reads).toBe(1);
    expect(ledger.get(intent.id)?.reconcileAttempts).toBe(1);
  });

  it("a crash after reservation consumes the attempt and never silently re-arms", () => {
    const file = path.join(testTmpDir("pibot-publication-reserve-crash-"), "publications.json");
    const { ledger, id } = seededUnknown(file, 1);

    // Reserve, then "crash" before the read result is recorded.
    const reservation = ledger.reserveReconcile(id);
    expect(reservation).toMatchObject({ id, attempt: 1, maxAttempts: 1 });
    expect(ledger.get(id)).toMatchObject({ state: "unknown", reconcileAttempts: 1, reconcileExhausted: true });

    const restarted = new PublicationLedger({ file, maxReconcileAttempts: 1 });
    expect(restarted.get(id)).toMatchObject({ state: "unknown", reconcileAttempts: 1, reconcileExhausted: true });
    expect(restarted.reserveReconcile(id)).toBeUndefined();
    // The crashed attempt is not re-armed as a fresh read even though the row is still unknown.
    expect(restarted.reconcileBudget(id)).toMatchObject({ allowed: false, attempts: 1, exhausted: true });
  });

  it("a reader that throws leaves the attempt spent instead of re-arming it", async () => {
    const file = path.join(testTmpDir("pibot-publication-reserve-throw-"), "publications.json");
    const { ledger, id } = seededUnknown(file, 1);

    await expect(
      ledger.reconcileReserved(id, () => {
        throw new Error("profile GET failed");
      }),
    ).rejects.toThrow(/profile GET failed/);

    expect(ledger.get(id)).toMatchObject({ state: "unknown", reconcileAttempts: 1, reconcileExhausted: true });
    expect(ledger.reserveReconcile(id)).toBeUndefined();
  });

  it("restart preserves the reserved attempt and exhaustion", () => {
    const file = path.join(testTmpDir("pibot-publication-reserve-restart-"), "publications.json");
    const first = new PublicationLedger({ file, maxReconcileAttempts: 2 });
    const intent = first.commitIntent(xPost());
    first.beginSubmit(intent.id);
    first.markUnconfirmed(intent.id, "timeout");
    first.reserveReconcile(intent.id); // process dies mid-read; one of two attempts spent

    const restarted = new PublicationLedger({ file, maxReconcileAttempts: 2 });
    expect(restarted.get(intent.id)).toMatchObject({ state: "unknown", reconcileAttempts: 1 });
    expect(restarted.reconcileBudget(intent.id)).toMatchObject({ allowed: true, attempts: 1 });
    // Only one bounded read remains after the crash; it is not a fresh budget.
    const reservation = restarted.reserveReconcile(intent.id);
    expect(reservation?.attempt).toBe(2);
    restarted.completeReconcile(reservation!, { found: false });
    expect(restarted.get(intent.id)).toMatchObject({ reconcileAttempts: 2, reconcileExhausted: true });
    expect(restarted.reserveReconcile(intent.id)).toBeUndefined();
    expect(restarted.beginSubmit(intent.id)).toBe(false);
  });

  it("refuses to reserve an unknown operation or a non-unknown state, and refuses an unclaimed completion", () => {
    const ledger = new PublicationLedger();
    expect(ledger.reserveReconcile("does-not-exist")).toBeUndefined();

    const intent = ledger.commitIntent(xPost());
    // Still `intent`: there is nothing to reconcile before the submit.
    expect(ledger.reserveReconcile(intent.id)).toBeUndefined();
    ledger.beginSubmit(intent.id);
    ledger.markPublished(intent.id, { postId: "17900000000000042" });
    expect(ledger.reserveReconcile(intent.id)).toBeUndefined();

    // A forged/completed-elsewhere token cannot record a result.
    expect(
      ledger.completeReconcile(
        { id: intent.id, token: "not-a-real-token", at: 0, attempt: 1, maxAttempts: 1 },
        { found: true, postId: "17900000000000043" },
      ),
    ).toBeUndefined();
    expect(ledger.get(intent.id)).toMatchObject({ state: "published", confirmed: { postId: "17900000000000042" } });
  });

  it("an explicit revocation blocks reconciliation and cannot be re-armed by a reservation", () => {
    const ledger = new PublicationLedger();
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [THREADS], approvalRef: "owner:1" });
    const intent = ledger.commitIntent(threadsPost("v1"));
    expect(intent.action).toBe("submit");

    // Owner cancels every destination before anything was submitted.
    ledger.recordApproval({ canonicalSource: CANONICAL, contentVersion: "v1", destinations: [], approvalRef: "owner:2" });
    expect(ledger.get(intent.id)?.state).toBe("revoked");
    expect(ledger.reserveReconcile(intent.id)).toBeUndefined();

    // A previously in-flight, now superseded `unknown` row still allows bounded read-only
    // reconciliation, but never a submit. Use its own canonical source so the row can exist
    // before the cancel-all that supersedes it.
    const inFlightSource = "brief:in-flight-then-cancelled";
    ledger.recordApproval({ canonicalSource: inFlightSource, contentVersion: "v1", destinations: [X], approvalRef: "owner:10" });
    const inFlight = ledger.commitIntent({ ...X, canonicalSource: inFlightSource, contentVersion: "v1" });
    expect(inFlight.action).toBe("submit");
    ledger.beginSubmit(inFlight.id);
    ledger.markUnconfirmed(inFlight.id, "timeout");
    ledger.recordApproval({ canonicalSource: inFlightSource, contentVersion: "v1", destinations: [], approvalRef: "owner:11" });
    expect(ledger.get(inFlight.id)?.state).toBe("unknown");
    expect(ledger.get(inFlight.id)?.scopeSupersededBy).toBeGreaterThan(0);
    const reservation = ledger.reserveReconcile(inFlight.id);
    expect(reservation).not.toBeUndefined();
    ledger.completeReconcile(reservation!, { found: false });
    expect(ledger.get(inFlight.id)?.state).toBe("unknown");
    expect(ledger.beginSubmit(inFlight.id)).toBe(false);
  });
});
