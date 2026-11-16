// ─── Durable social-publication intent ledger (bd pibot-0xpf.9) ──────────────
//
// Nov 11 12:07 CET: the same post went out twice because Threads propagation lag looked like
// failure — the agent clicked Post again. The owner then had two posts and an automatic
// deletion that did not work. The defect is not the click; it is that no durable record of
// "an external submit may already have happened" existed across the retry.
//
// Nov 15 evidence (Morphicons): a stale child reported "both approved/queued" while the owner
// had restricted the operation to Threads, and a later X post still went out. An intent keyed
// only by one destination cannot express that restriction, so approvals now carry a
// destination set and a monotonic version:
//
//  1. An approval binds the canonical operation, the exact content/media version and the set
//     of platform/account destinations it authorizes. It is persisted with a sequence.
//  2. Recording a newer approval revokes pending intents (state `intent` only) that the new
//     scope no longer covers. A revocation survives restart. Intents that already submitted
//     are never rewritten as revoked — they stay submitting/unknown/published, tagged with
//     the superseding approval version so reports can say "submitted before the restriction".
//  3. Intent is persisted BEFORE the external submit, keyed by platform + account +
//     canonical source + content/media version.
//  4. Only the transition intent → submitting may call the external submit. Callers are
//     serialized. The final submit boundary rechecks the live approval scope and the caller's
//     version/destination, so a stale "submit" decision cannot act after a restriction.
//  5. A timeout/ambiguous result after the submit leaves the record `unknown`. `unknown`
//     permits only bounded read-only reconciliation; it NEVER becomes "not sent" merely
//     because the profile history has not caught up. No automatic second Post, no
//     compensation delete, no changed-text retry.
//  6. An accepted/queued submit needs the platform acknowledgement receipt and is still
//     `unknown` until a real post id/url is confirmed. A confirmed outcome keeps the platform
//     id/url. Historical posts are verified receipts or explicitly unverified history.
//  7. Construction is itself a transaction under the same cross-process lock, and it writes only
//     when it recovers an interrupted submit. A late starter can never flush a stale snapshot
//     over a newer approval.
//  8. Approval scope is checked against EVERY sibling of the same canonical source, not the
//     first one, both when an intent is created/reused and at the final submit boundary. A
//     `destinations: []` approval is an explicit cancel-all that revokes every pending
//     destination and keeps already-submitted evidence.
//  9. The read-only reconciliation bound is claimed BEFORE the read: `reserveReconcile` atomically
//     consumes the next attempt and persists a reservation token under the cross-process lock, and
//     `completeReconcile` refuses a result with no outstanding token. Two instances with a budget
//     of one therefore perform exactly one external read. A crash after reservation keeps the
//     attempt spent (no silent re-arm). `reconcileBudget` is an advisory status view only.
//
// Activation: this is an opt-in source integration. Nothing in the repository calls it yet,
// because the real posting route is an external browser skill (see the exact boundary in
// src/plugins/exec-plugin.ts: `agent-browser --cdp 9240` drives the owner's posting profile).
// Until that skill records approval + intent and checks `beginSubmit` before its Post click,
// this is NOT an enforced fix; the receipt for this change says so explicitly. The exec
// allowlist cannot enforce it either: `click`, `press`, `fill` and `keyboard` are all legitimate
// posting-loop steps, so no in-repo argv shape distinguishes the Post click from composing.

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { writeJsonAtomic } from "./util.js";

export type PublicationState = "intent" | "submitting" | "published" | "unknown" | "failed" | "revoked";

/** A platform account that a post may be sent to. */
export interface PublicationDestination {
  platform: string;
  account: string;
}

/** Stable operation identity. `contentVersion` must change when the text changes; a changed
 *  version against the same canonical source is a changed-text retry and is refused. */
export interface PublicationIdentity extends PublicationDestination {
  /** canonical source identity (e.g. the brief id/url this post derives from) */
  canonicalSource: string;
  /** hash/version of the exact text and media submitted */
  contentVersion: string;
  /** hash/version of the exact rendered media. Optional for text-only operations; when set it
   *  becomes part of the operation identity, so re-rendering needs a fresh approval. */
  mediaVersion?: string;
}

/**
 * The owner's approval, bound to the canonical operation, the exact content/media version and
 * the destination set. The latest sequence for a canonical source is the live scope; it
 * replaces (does not merge with) earlier approvals, which is what makes a later Threads-only
 * restriction revoke an earlier both-platform approval.
 */
export interface PublicationApproval {
  canonicalSource: string;
  contentVersion: string;
  mediaVersion?: string;
  destinations: PublicationDestination[];
  /** exact approval reference (owner message/decision id) */
  approvalRef: string;
  /** monotonic per canonical source; the highest sequence is current */
  sequence: number;
  recordedAt: number;
  /** owner-safe note, e.g. "restricted to Threads" */
  note?: string;
  /** true when this approval is an explicit owner revocation of EVERY destination (`destinations: []`).
   *  It is a normal, current scope that covers nothing: every pending intent is revoked and no
   *  later commitIntent/beginSubmit may submit, while already-submitted evidence is retained. */
  revokedAll?: boolean;
}

export interface PublicationConfirmation {
  postId?: string;
  url?: string;
  confirmedAt: number;
  /** `platform_receipt` = the platform returned the post id/url; `readback` = a read-only
   *  reconciliation observed the post. Neither is inferred from profile-history absence. */
  evidence: "platform_receipt" | "readback";
}

/** The platform took the submit but has not confirmed a post yet (accepted/queued). */
export interface PublicationSubmitReceipt {
  kind: "accepted" | "queued";
  /** platform acknowledgement/queue reference; never a post id */
  ref: string;
  at: number;
}

export interface PublicationRecord extends PublicationIdentity {
  id: string;
  state: PublicationState;
  createdAt: number;
  updatedAt: number;
  /** how many submit transitions were attempted (bounded; never reset automatically) */
  attempts: number;
  /** exact approval scope preserved from the approved brief/decision */
  approvalRef?: string;
  /** sequence of the approval that authorized this intent/submit */
  approvalVersion?: number;
  /** exact composer readback captured before submit */
  composerReadback?: string;
  /** confirmed outcome, when the platform actually returned/read one */
  confirmed?: PublicationConfirmation;
  /** an accepted/queued submit acknowledgement; still not a confirmed publication */
  submitReceipt?: PublicationSubmitReceipt;
  /** last ambiguous/failed reason; never a token or private payload */
  error?: string;
  /** true for a post whose real id could not be verified — history only, never a submit gate */
  unverifiedHistory?: boolean;
  /** set when the latest approval no longer covers this destination/version. For a pending
   *  intent this accompanies `state: "revoked"`; for an already-submitted record it only
   *  documents that the restriction came later. */
  scopeSupersededBy?: number;
  /** when a pending intent was revoked (never submitted) */
  revokedAt?: number;
  revokedBySequence?: number;
  /** bounded read-only reconciliation attempts from `unknown` */
  reconcileAttempts?: number;
  /** durable terminal marker: the bounded read-only budget is spent; manual review only */
  reconcileExhausted?: boolean;
  /** outstanding read-only reconciliation reservations. Each entry is created by
   *  `reserveReconcile` BEFORE the external read and consumed by `completeReconcile`; an entry
   *  left behind by a crash keeps its consumed attempt (no silent re-arm) and is otherwise inert. */
  reconcileReservations?: ReconcileReservationEntry[];
}

interface Persisted {
  version: 2;
  records: PublicationRecord[];
  approvals: PublicationApproval[];
}

/** Decision returned to a caller that is about to (or is considering) calling submit. */
export type PublicationAction = "submit" | "suppress" | "review";

export interface PublicationDecision {
  id: string;
  action: PublicationAction;
  /** absent when the operation was suppressed before any intent was written */
  record?: PublicationRecord;
  /** short, owner-safe explanation when the caller must not submit */
  reason?: string;
}

export function publicationOperationId(identity: PublicationIdentity): string {
  const parts = [identity.platform, identity.account, identity.canonicalSource, identity.contentVersion];
  // Only append media when present, so previously persisted text-only identities keep their
  // operation id across the mediaVersion addition.
  if (identity.mediaVersion) parts.push(identity.mediaVersion);
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 32);
}

function postKey(identity: PublicationIdentity): string {
  return `${identity.platform}\u0000${identity.account}\u0000${identity.canonicalSource}`;
}

function sameDestination(a: PublicationDestination, b: PublicationDestination): boolean {
  return a.platform === b.platform && a.account === b.account;
}

function mediaKey(value: string | undefined): string {
  return value ?? "";
}

function reconcileExhaustedMessage(attempts: number): string {
  return `read-only reconciliation budget exhausted after ${attempts} attempts; manual review required, do not re-post`;
}

/** Whether one more read-only reconciliation read is allowed for a record. */
export interface PublicationReconcileBudget {
  /** false when the record id does not exist */
  found: boolean;
  /** true only for an `unknown` record still inside its durable budget */
  allowed: boolean;
  attempts: number;
  maxAttempts: number;
  /** durable terminal state (budget spent or explicitly marked); never auto-reset */
  exhausted: boolean;
}

/** A durable claim on one bounded read-only reconciliation read, taken BEFORE the read. */
export interface ReconcileReservationEntry {
  token: string;
  at: number;
  /** the 1-based attempt number this reservation consumes */
  attempt: number;
}

/**
 * The proof a caller holds to record the result of one read-only reconciliation. It is bound to
 * the record id and a token that only `reserveReconcile` can mint; `completeReconcile` refuses a
 * reservation it did not persist, so a read cannot be "counted" after the fact.
 */
export interface ReconcileReservation extends ReconcileReservationEntry {
  id: string;
  maxAttempts: number;
}

interface SiblingConflict {
  record: PublicationRecord;
  reason: string;
}

/**
 * Every record for the same platform + account + canonical source is a SIBLING of a new content
 * version. A submit is unsafe if ANY sibling may already have reached the platform:
 * `published`, `submitting` or `unknown`. Checking only the FIRST sibling was the dkpg gap: a
 * revoked v1 sibling could hide a published v2 sibling, and the approved v3 then submitted on top
 * of a real post.
 *
 * `revoked` (only a never-submitted intent is revoked, so attempts stays 0) and `failed` (a
 * definitive platform refusal) never put a post on the platform. They therefore do not block a
 * NEW version — but only when the caller holds an explicit live approval for it
 * (`explicitApproval`), which is the pre-existing guarantee. `intent` for different text is a
 * changed-text retry and is always refused.
 */
function findSiblingConflict(
  records: Iterable<PublicationRecord>,
  identity: PublicationIdentity,
  selfId: string,
  explicitApproval: boolean,
): SiblingConflict | undefined {
  const key = postKey(identity);
  const ownId = publicationOperationId(identity);
  for (const record of records) {
    if (record.id === selfId || record.id === ownId) continue;
    if (postKey(record) !== key) continue;
    switch (record.state) {
      case "published":
        return { record, reason: "this canonical source is already published under another content version; no second post" };
      case "unknown":
      case "submitting":
        return { record, reason: "an earlier version of this canonical source has an unconfirmed submit; reconcile read-only before composing anything new" };
      case "intent":
        return { record, reason: "this canonical source was already attempted with different text; a changed-text retry is not permitted" };
      case "revoked":
        // Invariant: only an intent that never left `intent` is revoked, so nothing reached the
        // platform. A record that somehow did submit is history, not a safe reuse.
        if ((record.attempts ?? 0) > 0) {
          return { record, reason: "an earlier version of this canonical source was already submitted; reconcile read-only before composing anything new" };
        }
        if (!explicitApproval) {
          return { record, reason: "this canonical source was already attempted with different text; a changed-text retry needs an explicit approval" };
        }
        break;
      case "failed":
        if (!explicitApproval) {
          return { record, reason: "this canonical source was already attempted with different text; a changed-text retry needs an explicit approval" };
        }
        break;
    }
  }
  return undefined;
}

/** Does this approval authorize exactly this destination and content/media version? */
export function approvalCovers(approval: PublicationApproval, identity: PublicationIdentity): boolean {
  if (identity.canonicalSource !== approval.canonicalSource) return false;
  if (identity.contentVersion !== approval.contentVersion) return false;
  if (mediaKey(identity.mediaVersion) !== mediaKey(approval.mediaVersion)) return false;
  return approval.destinations.some((destination) => sameDestination(destination, identity));
}

/** Owner-safe explanation of why the live approval does not cover an operation. */
function describeApprovalMismatch(approval: PublicationApproval, identity: PublicationIdentity): string {
  if (approval.revokedAll || approval.destinations.length === 0) {
    return `the latest approval (${approval.approvalRef}) revoked every destination for this canonical source; no submit is authorized`;
  }
  const allowed = approval.destinations.map((d) => `${d.platform}/${d.account}`).join(", ");
  if (!approval.destinations.some((destination) => sameDestination(destination, identity))) {
    return `destination ${identity.platform}/${identity.account} is not in the latest approval scope (${approval.approvalRef}: ${allowed}); a newer restriction revoked it`;
  }
  if (identity.contentVersion !== approval.contentVersion) {
    return `approval ${approval.approvalRef} covers content version ${approval.contentVersion}, not ${identity.contentVersion}`;
  }
  return `approval ${approval.approvalRef} covers media version ${mediaKey(approval.mediaVersion) || "(none)"}, not ${mediaKey(identity.mediaVersion) || "(none)"}`;
}

export interface PublicationApprovalInput {
  canonicalSource: string;
  contentVersion: string;
  mediaVersion?: string;
  /** The exact approved platform/account set. An empty array is an explicit owner revocation of
   *  EVERY destination for this canonical source: it revokes every pending intent and refuses
   *  every later submit, while retaining any already-submitted evidence. */
  destinations: PublicationDestination[];
  approvalRef: string;
  note?: string;
}

export interface PublicationIntentOptions {
  approvalRef?: string;
  composerReadback?: string;
}

export interface PublicationSubmitRecheck {
  contentVersion?: string;
  mediaVersion?: string;
  destination?: PublicationDestination;
}

export interface PublicationAcceptance {
  kind?: PublicationSubmitReceipt["kind"];
  ref: string;
}

export interface PublicationLedgerOptions {
  /** Omitted = in-memory only (tests, dry runs). Otherwise atomic 0600 JSON. */
  file?: string;
  now?: () => number;
  /** Upper bound on read-only reconciliation attempts for one `unknown` record (default 5). */
  maxReconcileAttempts?: number;
  /** How long a mutating call waits for the cross-process file lock (default 5000 ms). */
  lockTimeoutMs?: number;
}

/**
 * Durable record of publication approvals, intent and submit transitions.
 *
 * Every mutating method is synchronous: the caller's claim is committed before it can act,
 * which is what makes a crash/timeout after submit recoverable as `unknown` rather than lost.
 *
 * When a file is configured, each mutation also takes a cross-process lock and reloads the
 * committed state first. An external caller that invokes one step per process (approve →
 * intent → begin → click → record) therefore cannot race another caller into a second submit.
 */
export class PublicationLedger {
  private records = new Map<string, PublicationRecord>();
  private approvals: PublicationApproval[] = [];
  private readonly now: () => number;
  /** set by loadStore when an interrupted submit was recovered on this load */
  private recoveredOnLoad = false;

  constructor(private readonly opts: PublicationLedgerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.initialize();
  }

  /**
   * Process start = one transaction under the SAME cross-process lock as approve/submit.
   *
   * The previous constructor read the store WITHOUT the lock, then wrote it back. Any other
   * process that committed a newer approval between that read and the write had it silently
   * overwritten by the stale snapshot. Initialization now takes the lock, re-reads the committed
   * state, recovers an interrupted `submitting` row to `unknown`, and persists ONLY when that
   * recovery actually changed something. With nothing to recover it never writes, so a late
   * starter can never flush an older view over newer committed state.
   */
  private initialize(): void {
    if (!this.opts.file) {
      this.loadStore(false);
      return;
    }
    this.withLock(() => {
      if (this.recoveredOnLoad) this.persist();
    }, { recover: true });
  }

  /**
   * Read the persisted store. `recoverInterrupted` is true only at process start: a record left
   * in `submitting` may belong to a process that died, so it becomes `unknown`. A mutation in a
   * live process must NOT apply that rewrite to another process's in-flight submit.
   * Returns whether any recovery mutation was applied.
   */
  private loadStore(recoverInterrupted: boolean): boolean {
    this.records.clear();
    this.approvals = [];
    this.recoveredOnLoad = false;
    if (!this.opts.file) return false;
    let raw: string;
    try {
      raw = fs.readFileSync(this.opts.file, "utf8");
    } catch (error) {
      // Missing = no history yet. Any other read error must not be mistaken for "nothing
      // was ever published".
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    let stored: Partial<Persisted> & { version?: number };
    try {
      stored = JSON.parse(raw) as Partial<Persisted> & { version?: number };
    } catch {
      throw new Error("publication ledger is unreadable; refusing to treat existing publication history as empty");
    }
    if (!stored || typeof stored !== "object") {
      throw new Error("publication ledger is not an object; refusing to treat existing publication history as empty");
    }
    const version = stored.version ?? 1;
    if (version !== 1 && version !== 2) {
      throw new Error(`publication ledger version ${String(version)} is not supported; refusing to overwrite it`);
    }
    for (const approval of Array.isArray(stored.approvals) ? stored.approvals : []) {
      if (!approval?.canonicalSource || !Array.isArray(approval.destinations) || !Number.isSafeInteger(approval.sequence)) continue;
      this.approvals.push(approval);
    }
    this.approvals.sort((a, b) => a.sequence - b.sequence);
    let recovered = false;
    for (const record of Array.isArray(stored.records) ? stored.records : []) {
      if (!record?.id || !record.platform || !record.account || !record.canonicalSource) continue;
      // A process that died mid-submit leaves `submitting`: the platform may have taken the
      // post, so it must never be retried automatically.
      if (recoverInterrupted && record.state === "submitting") {
        record.state = "unknown";
        record.error = record.error ?? "process stopped during submit; publication unconfirmed";
        recovered = true;
      }
      this.records.set(record.id, record);
    }
    this.recoveredOnLoad = recovered;
    return recovered;
  }

  /**
   * Run a mutation under the cross-process lock after reloading the committed state. The
   * caller's in-memory view is replaced, so it can never act on a stale approval/intent.
   * `recover` is used only by initialization: it also applies the interrupted-submit rewrite.
   */
  private withLock<T>(fn: () => T, opts: { recover?: boolean } = {}): T {
    const file = this.opts.file;
    if (!file) return fn();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lockPath = `${file}.lock`;
    const deadline = Date.now() + (this.opts.lockTimeoutMs ?? 5000);
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = fs.openSync(lockPath, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const stat = fs.statSync(lockPath);
          // A crashed holder leaves the lock behind; only a genuinely old one is reclaimed.
          if (Date.now() - stat.mtimeMs > 30_000) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          continue; // the holder released it between open and stat
        }
        if (Date.now() >= deadline) {
          throw new Error("publication ledger is locked by another process; refusing to mutate without the lock");
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    try {
      this.loadStore(opts.recover === true);
      return fn();
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // the descriptor was already closed; releasing the name is what matters
      }
      fs.rmSync(lockPath, { force: true });
    }
  }

  private persist(): void {
    if (!this.opts.file) return;
    writeJsonAtomic(
      this.opts.file,
      { version: 2, records: [...this.records.values()], approvals: this.approvals } satisfies Persisted,
      0o600,
    );
  }

  get(id: string): PublicationRecord | undefined {
    const record = this.records.get(id);
    return record ? { ...record } : undefined;
  }

  list(): PublicationRecord[] {
    return [...this.records.values()].map((record) => ({ ...record })).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** The live approval scope for a canonical source: the highest sequence, never a merge. */
  currentApproval(canonicalSource: string): PublicationApproval | undefined {
    const scoped = this.approvals.filter((approval) => approval.canonicalSource === canonicalSource);
    return scoped.length ? { ...scoped[scoped.length - 1] } : undefined;
  }

  listApprovals(canonicalSource?: string): PublicationApproval[] {
    return this.approvals
      .filter((approval) => !canonicalSource || approval.canonicalSource === canonicalSource)
      .map((approval) => ({ ...approval }));
  }

  /**
   * Persist an owner approval bound to the canonical operation, exact content/media version
   * and destination set. A newer approval REPLACES the scope: pending intents it no longer
   * covers become `revoked` (durably, before any later submit attempt). Intents that already
   * entered a submit are never rewritten — they keep their real state and are tagged with the
   * superseding sequence.
   *
   * TRUSTED BOUNDARY: call this only from the owner-decision intake, never from the executing
   * child. The ledger cannot authenticate the caller, so a stale child that re-records a
   * broader scope would supersede the owner's restriction; `approvalRef` must be the
   * authenticated owner message/decision id.
   */
  recordApproval(input: PublicationApprovalInput): PublicationApproval {
    return this.withLock(() => this.recordApprovalLocked(input));
  }

  private recordApprovalLocked(input: PublicationApprovalInput): PublicationApproval {
    if (!input.canonicalSource?.trim()) throw new Error("a publication approval needs a canonical source");
    if (!input.contentVersion?.trim()) throw new Error("a publication approval needs the approved content version");
    if (!input.approvalRef?.trim()) throw new Error("a publication approval needs an approval reference");
    if (!Array.isArray(input.destinations)) throw new Error("a publication approval needs a destination list");
    const destinations: PublicationDestination[] = [];
    for (const destination of input.destinations) {
      if (!destination?.platform?.trim() || !destination?.account?.trim()) {
        throw new Error("a publication approval destination needs a platform and an account");
      }
      if (!destinations.some((existing) => sameDestination(existing, destination))) destinations.push({ ...destination });
    }
    // An EMPTY destination list is an explicit owner revocation of every destination for this
    // canonical source — cancel-all. It is a real current scope that covers nothing, so every
    // pending intent is revoked and no later submit is authorized. Already-submitted evidence is
    // never rewritten (see the loop below).
    const revokeAll = destinations.length === 0;

    const now = this.now();
    const sequence = (this.approvals.reduce((max, approval) => Math.max(max, approval.sequence), 0) || 0) + 1;
    const approval: PublicationApproval = {
      canonicalSource: input.canonicalSource,
      contentVersion: input.contentVersion,
      ...(input.mediaVersion ? { mediaVersion: input.mediaVersion } : {}),
      destinations,
      approvalRef: input.approvalRef,
      sequence,
      recordedAt: now,
      ...(input.note ? { note: input.note } : {}),
      ...(revokeAll ? { revokedAll: true } : {}),
    };
    this.approvals.push(approval);

    for (const record of this.records.values()) {
      if (record.canonicalSource !== approval.canonicalSource) continue;
      if (!revokeAll && approvalCovers(approval, record)) {
        delete record.scopeSupersededBy;
        continue;
      }
      record.scopeSupersededBy = sequence;
      record.updatedAt = now;
      // Only an intent that never submitted may be revoked. Anything already submitting,
      // unknown or published happened before this restriction and must stay truthful.
      if (record.state === "intent") {
        record.state = "revoked";
        record.revokedAt = now;
        record.revokedBySequence = sequence;
      }
    }
    this.persist();
    return { ...approval };
  }

  /**
   * Persist intent BEFORE any external submit and return what the caller may do.
   * Only `action: "submit"` authorizes the external call, and it must be followed by
   * `beginSubmit(id)` in the same tick before the call.
   */
  commitIntent(identity: PublicationIdentity, opts: PublicationIntentOptions = {}): PublicationDecision {
    return this.withLock(() => this.commitIntentLocked(identity, opts));
  }

  private commitIntentLocked(identity: PublicationIdentity, opts: PublicationIntentOptions): PublicationDecision {
    for (const field of [identity.platform, identity.account, identity.canonicalSource, identity.contentVersion]) {
      if (!field?.trim()) throw new Error("publication identity needs platform, account, canonicalSource and contentVersion");
    }
    const id = publicationOperationId(identity);
    const existing = this.records.get(id);
    const now = this.now();
    const scope = this.currentApproval(identity.canonicalSource);
    const scopeProblem = scope && !approvalCovers(scope, identity) ? describeApprovalMismatch(scope, identity) : undefined;

    if (existing) {
      if (existing.state === "published") {
        return {
          id,
          action: "suppress",
          record: { ...existing },
          reason: existing.scopeSupersededBy
            ? "already published before a later restriction; the restriction does not delete it and never authorizes a second submit"
            : "already published; no second submit",
        };
      }
      if (existing.state === "unknown") {
        return {
          id,
          action: "review",
          record: { ...existing },
          reason: existing.scopeSupersededBy
            ? "an earlier submit is unconfirmed and was made before a later restriction; reconcile read-only, never re-post"
            : "an earlier submit is unconfirmed; reconcile read-only, never re-post",
        };
      }
      if (existing.state === "submitting") return { id, action: "suppress", record: { ...existing }, reason: "a submit is already in flight" };
      if (existing.state === "failed") return { id, action: "review", record: { ...existing }, reason: "the platform definitively refused this operation; a retry needs a new operation, not a re-click" };
      if (scopeProblem) {
        if (existing.state === "intent") {
          existing.state = "revoked";
          existing.revokedAt = now;
          existing.revokedBySequence = scope!.sequence;
          existing.scopeSupersededBy = scope!.sequence;
          existing.updatedAt = now;
          this.persist();
        }
        return { id, action: "suppress", record: { ...existing }, reason: `${scopeProblem}; no submit` };
      }
      if (existing.state === "revoked") {
        if (!scope) {
          return { id, action: "suppress", record: { ...existing }, reason: "this intent was revoked by a newer approval and no current approval covers it" };
        }
        // A sibling of ANY other content version may already have reached the platform (e.g. a
        // revoked v1 sibling hiding a published v2). Re-authorizing this never-submitted row
        // must not submit on top of a real post or an unconfirmed submit. `scope` is live here,
        // so an explicitly approved never-submitted sibling may be replaced.
        const conflict = findSiblingConflict(this.records.values(), identity, id, true);
        if (conflict) {
          return { id, action: "review", record: { ...conflict.record }, reason: conflict.reason };
        }
        // A newer explicit approval re-authorized this destination/version. The revoked intent
        // was never submitted (attempts stays 0), so a single submit is now allowed.
        existing.state = "intent";
        existing.approvalVersion = scope.sequence;
        if (opts.approvalRef) existing.approvalRef = opts.approvalRef;
        delete existing.revokedAt;
        delete existing.revokedBySequence;
        delete existing.scopeSupersededBy;
        existing.updatedAt = now;
        this.persist();
        return { id, action: "submit", record: { ...existing } };
      }
      // state === "intent": a previous caller wrote intent but never submitted (crash before
      // the click). Reuse the SAME intent; no duplicate row and no duplicate submit. A sibling
      // that already published/submitted still blocks it.
      const intentConflict = findSiblingConflict(this.records.values(), identity, id, scope !== undefined);
      if (intentConflict) {
        return { id, action: "review", record: { ...intentConflict.record }, reason: intentConflict.reason };
      }
      if (scope && existing.approvalVersion !== scope.sequence) {
        existing.approvalVersion = scope.sequence;
        existing.updatedAt = now;
        this.persist();
      }
      return { id, action: "submit", record: { ...existing } };
    }

    // Out of the live approval scope: do not even write an intent row, so no later caller can
    // pick it up and submit it.
    if (scopeProblem) return { id, action: "suppress", reason: scopeProblem };

    // Same canonical post, different content: a changed-text retry. Refuse rather than publish
    // a second, differing post from an earlier approval. EVERY sibling is checked, not just the
    // first: a revoked v1 must never hide a published/unknown v2 for the same canonical source.
    const conflict = findSiblingConflict(this.records.values(), identity, id, scope !== undefined);
    if (conflict) return { id, action: "review", record: { ...conflict.record }, reason: conflict.reason };

    const record: PublicationRecord = {
      ...identity,
      id,
      state: "intent",
      createdAt: now,
      updatedAt: now,
      attempts: 0,
      ...(opts.approvalRef ? { approvalRef: opts.approvalRef } : {}),
      ...(opts.composerReadback ? { composerReadback: opts.composerReadback } : {}),
      ...(scope ? { approvalVersion: scope.sequence } : {}),
    };
    this.records.set(id, record);
    this.persist();
    return { id, action: "submit", record: { ...record } };
  }

  /**
   * Atomically move intent → submitting at the FINAL submit boundary. Returns false when the
   * operation is not in `intent` (already published/unknown/in flight/revoked), when the
   * caller's current content/media version or destination no longer matches the recorded
   * intent, or when the live approval scope no longer covers it. A caller that captured a
   * stale `submit` decision before a restriction therefore cannot act on it.
   */
  beginSubmit(id: string, recheck: PublicationSubmitRecheck = {}): boolean {
    return this.withLock(() => this.beginSubmitLocked(id, recheck));
  }

  private beginSubmitLocked(id: string, recheck: PublicationSubmitRecheck): boolean {
    const record = this.records.get(id);
    if (!record || record.state !== "intent") return false;
    if (recheck.contentVersion !== undefined && recheck.contentVersion !== record.contentVersion) return false;
    if (recheck.mediaVersion !== undefined && recheck.mediaVersion !== mediaKey(record.mediaVersion)) return false;
    if (recheck.destination && !sameDestination(recheck.destination, record)) return false;

    const scope = this.currentApproval(record.canonicalSource);
    if (scope) {
      if (!approvalCovers(scope, record)) {
        const now = this.now();
        record.state = "revoked";
        record.revokedAt = now;
        record.revokedBySequence = scope.sequence;
        record.scopeSupersededBy = scope.sequence;
        record.updatedAt = now;
        this.persist();
        return false;
      }
      record.approvalVersion = scope.sequence;
    }

    // Final sibling check: no other content version of this canonical source may already have
    // reached the platform. This closes the window between commitIntent and the click, e.g. an
    // intent captured before a sibling was reconciled to `published`.
    const conflict = findSiblingConflict(this.records.values(), record, id, scope !== undefined);
    if (conflict) {
      // Never submit automatically after historical uncertainty. A definitive `published`
      // sibling also means this intent is superseded, so revoke it (it never submitted). For an
      // unconfirmed sibling the intent stays unsubmitted and just remains blocked.
      if (conflict.record.state === "published") {
        const now = this.now();
        record.state = "revoked";
        record.revokedAt = now;
        record.updatedAt = now;
        this.persist();
      }
      return false;
    }

    record.state = "submitting";
    record.attempts += 1;
    record.updatedAt = this.now();
    this.persist();
    return true;
  }

  /** The platform returned a real post identity. Only that may produce a confirmed record. */
  markPublished(
    id: string,
    confirmation: Omit<PublicationConfirmation, "confirmedAt" | "evidence"> & { evidence?: PublicationConfirmation["evidence"] },
  ): PublicationRecord | undefined {
    return this.withLock(() => this.markPublishedLocked(id, confirmation));
  }

  private markPublishedLocked(
    id: string,
    confirmation: Omit<PublicationConfirmation, "confirmedAt" | "evidence"> & { evidence?: PublicationConfirmation["evidence"] },
  ): PublicationRecord | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;
    if (!confirmation.postId?.trim() && !confirmation.url?.trim()) {
      throw new Error("a confirmed publication needs the platform post id or url");
    }
    record.state = "published";
    record.confirmed = {
      ...(confirmation.postId ? { postId: confirmation.postId } : {}),
      ...(confirmation.url ? { url: confirmation.url } : {}),
      confirmedAt: this.now(),
      evidence: confirmation.evidence ?? "platform_receipt",
    };
    record.updatedAt = this.now();
    delete record.error;
    this.persist();
    return { ...record };
  }

  /**
   * The submit ended without a definitive answer (timeout, reset, click with no navigation).
   * This is `unknown`, never `failed`: the platform may have accepted it. A later process
   * that sees `unknown` must reconcile read-only.
   */
  markUnconfirmed(id: string, reason: string): PublicationRecord | undefined {
    return this.withLock(() => this.markUnconfirmedLocked(id, reason));
  }

  private markUnconfirmedLocked(id: string, reason: string): PublicationRecord | undefined {
    const record = this.records.get(id);
    if (!record || record.state === "published") return record ? { ...record } : undefined;
    record.state = "unknown";
    record.error = reason.slice(0, 300);
    record.updatedAt = this.now();
    this.persist();
    return { ...record };
  }

  /**
   * The platform accepted/queued the submit but returned no post id/url. The acknowledgement
   * receipt is mandatory; without it this is just an ambiguous submit (`markUnconfirmed`).
   * The record stays `unknown`: accepted/queued is not a confirmed publication and never
   * authorizes a second submit.
   */
  markAccepted(id: string, receipt: PublicationAcceptance): PublicationRecord | undefined {
    return this.withLock(() => this.markAcceptedLocked(id, receipt));
  }

  private markAcceptedLocked(id: string, receipt: PublicationAcceptance): PublicationRecord | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;
    if (!receipt.ref?.trim()) throw new Error("an accepted/queued submit needs the platform acknowledgement receipt");
    if (record.state === "intent" || record.state === "revoked") {
      throw new Error("cannot record an accepted submit before beginSubmit");
    }
    if (record.state === "published" || record.state === "failed") return { ...record };
    record.state = "unknown";
    record.submitReceipt = {
      kind: receipt.kind ?? "accepted",
      ref: receipt.ref.slice(0, 200),
      at: this.now(),
    };
    record.error = "platform accepted/queued the submit without a confirmed post; reconcile read-only";
    record.updatedAt = this.now();
    this.persist();
    return { ...record };
  }

  /** A definitive refusal (platform rejected the operation). Still not a licence to retry. */
  markFailed(id: string, reason: string): PublicationRecord | undefined {
    return this.withLock(() => this.markFailedLocked(id, reason));
  }

  private markFailedLocked(id: string, reason: string): PublicationRecord | undefined {
    const record = this.records.get(id);
    if (!record || record.state === "published" || record.state === "unknown") return record ? { ...record } : undefined;
    record.state = "failed";
    record.error = reason.slice(0, 300);
    record.updatedAt = this.now();
    this.persist();
    return { ...record };
  }

  /**
   * Claim ONE bounded READ-ONLY reconciliation read for an `unknown` record, BEFORE the read.
   *
   * This is the atomic gate: under the cross-process lock it checks the durable budget, consumes
   * the next attempt and persists a reservation token. A second process/instance that calls this
   * after the first reservation sees the consumed attempt and gets `undefined`, so it must not
   * read. The consuming write happens BEFORE any external GET, which is what stops two callers
   * with `maxAttempts: 1` from both reading.
   *
   * A crash between this call and `completeReconcile` leaves the attempt consumed and the token
   * inert: a restart never silently re-arms it. `undefined` also means the record is missing, is
   * not `unknown` (revoked/published/failed), or the budget is already exhausted.
   */
  reserveReconcile(id: string, opts: { maxAttempts?: number } = {}): ReconcileReservation | undefined {
    return this.withLock(() => this.reserveReconcileLocked(id, opts));
  }

  private reserveReconcileLocked(id: string, opts: { maxAttempts?: number }): ReconcileReservation | undefined {
    const record = this.records.get(id);
    if (!record || record.state !== "unknown") return undefined;

    const budget = this.reconcileBudgetFor(record, opts.maxAttempts);
    if (!budget.allowed) {
      this.markReconcileExhaustedLocked(record, budget.attempts);
      return undefined;
    }

    const attempt = budget.attempts + 1;
    const entry: ReconcileReservationEntry = { token: randomUUID(), at: this.now(), attempt };
    record.reconcileAttempts = attempt;
    record.reconcileReservations = [...(record.reconcileReservations ?? []), entry];
    record.updatedAt = this.now();
    if (attempt >= budget.maxAttempts) {
      // The last allowed attempt is consumed now, not after the read: a crash or a slow reader
      // cannot leave the record looking as if another read is still available.
      record.reconcileExhausted = true;
      record.error = reconcileExhaustedMessage(attempt);
    }
    this.persist();
    return { id, ...entry, maxAttempts: budget.maxAttempts };
  }

  /**
   * Record the result of a read that was authorized by `reserveReconcile`.
   *
   * The token is the enforceable part: a completion without an outstanding reservation is refused
   * (`undefined`) and changes nothing, so a caller cannot perform a read first and count it
   * afterwards. `found: false` is explicitly NOT evidence of absence — propagation/history
   * visibility can lag — so the record stays `unknown`. `found: true` requires the observed post
   * id/url and becomes the truthful readback receipt.
   */
  completeReconcile(
    reservation: ReconcileReservation,
    observed: { found: boolean; postId?: string; url?: string },
  ): PublicationRecord | undefined {
    return this.withLock(() => this.completeReconcileLocked(reservation, observed));
  }

  private completeReconcileLocked(
    reservation: ReconcileReservation,
    observed: { found: boolean; postId?: string; url?: string },
  ): PublicationRecord | undefined {
    const record = this.records.get(reservation.id);
    if (!record) return undefined;
    const outstanding = record.reconcileReservations ?? [];
    if (!outstanding.some((entry) => entry.token === reservation.token)) {
      // No matching reservation: this read was never claimed (or was already completed/crashed).
      // Refuse rather than counting an unclaimed read, which is the audited bypass.
      return undefined;
    }
    if (observed.found && !observed.postId?.trim() && !observed.url?.trim()) {
      throw new Error("a reconciled publication needs the observed post id or url");
    }
    record.reconcileReservations = outstanding.filter((entry) => entry.token !== reservation.token);
    record.updatedAt = this.now();

    if (record.state === "published") {
      // Another completion already confirmed it; keep the platform evidence and drop the claim.
      this.persist();
      return { ...record };
    }
    if (record.state !== "unknown") {
      // Revoked/failed by an owner decision while the read was in flight: keep that state.
      this.persist();
      return { ...record };
    }

    if (observed.found) {
      record.state = "published";
      record.confirmed = {
        ...(observed.postId ? { postId: observed.postId } : {}),
        ...(observed.url ? { url: observed.url } : {}),
        confirmedAt: this.now(),
        evidence: "readback",
      };
      delete record.error;
      delete record.reconcileExhausted;
      this.persist();
      return { ...record };
    }

    if (record.reconcileExhausted) {
      record.error = reconcileExhaustedMessage(record.reconcileAttempts ?? reservation.attempt);
    } else {
      record.error = "read-only reconciliation did not see the post yet; missing profile/history visibility does not prove it was not sent";
    }
    this.persist();
    return { ...record };
  }

  /**
   * Convenience wrapper: atomically reserve a bounded read, run the real read-only callback, then
   * record its result. Exactly one callback runs per available attempt even when several instances
   * call this concurrently. If `reader` throws, the reservation and its consumed attempt REMAIN —
   * a failed/crashed read is not silently re-armed.
   */
  async reconcileReserved(
    id: string,
    reader: () => { found: boolean; postId?: string; url?: string } | Promise<{ found: boolean; postId?: string; url?: string }>,
    opts: { maxAttempts?: number } = {},
  ): Promise<PublicationRecord | undefined> {
    const reservation = this.reserveReconcile(id, opts);
    if (!reservation) return this.get(id);
    const observed = await reader();
    return this.completeReconcile(reservation, observed);
  }

  /**
   * Read-only, ADVISORY view of the reconciliation budget. It does not reserve anything and must
   * never gate an external read: use `reserveReconcile` for that. It exists for status/reporting
   * and reflects committed reservations because they are persisted.
   */
  reconcileBudget(id: string, opts: { maxAttempts?: number } = {}): PublicationReconcileBudget {
    const record = this.peekRecord(id);
    if (!record) return { found: false, allowed: false, attempts: 0, maxAttempts: 0, exhausted: true };
    return { found: true, ...this.reconcileBudgetFor(record, opts.maxAttempts) };
  }

  private markReconcileExhaustedLocked(record: PublicationRecord, attempts: number): void {
    if (record.reconcileExhausted) return;
    record.reconcileExhausted = true;
    record.updatedAt = this.now();
    record.error = reconcileExhaustedMessage(attempts);
    this.persist();
  }

  /**
   * Committed view of one record: the file is authoritative (every mutation persists atomically
   * before returning), so a predicate used by a separate process does not depend on that
   * instance having observed the latest write.
   */
  private peekRecord(id: string): PublicationRecord | undefined {
    const file = this.opts.file;
    if (!file) return this.records.get(id);
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    let stored: Partial<Persisted>;
    try {
      stored = JSON.parse(raw) as Partial<Persisted>;
    } catch {
      throw new Error("publication ledger is unreadable; refusing to treat existing publication history as empty");
    }
    const found = (Array.isArray(stored.records) ? stored.records : []).find((record) => record?.id === id);
    return found ?? this.records.get(id);
  }

  private reconcileBudgetFor(
    record: PublicationRecord,
    maxAttemptsOverride: number | undefined,
  ): { allowed: boolean; attempts: number; maxAttempts: number; exhausted: boolean } {
    const maxAttempts = maxAttemptsOverride ?? this.opts.maxReconcileAttempts ?? 5;
    const attempts = record.reconcileAttempts ?? 0;
    const exhausted = record.reconcileExhausted === true || attempts >= maxAttempts;
    return { allowed: record.state === "unknown" && !exhausted, attempts, maxAttempts, exhausted };
  }

  /**
   * Record a KNOWN HISTORICAL post without pretending it was a live operation. A verified
   * entry must carry the real platform receipt; an unverified one stays explicitly so and
   * never gets a fabricated id. It never overwrites a live operation (that would erase an
   * intent/submit that may already have reached the platform); an unverified history row may
   * be upgraded once a real receipt appears.
   */
  recordHistorical(
    identity: PublicationIdentity,
    history: { verified: true; postId?: string; url?: string; approvalRef?: string } | { verified: false; note?: string },
  ): PublicationRecord {
    return this.withLock(() => this.recordHistoricalLocked(identity, history));
  }

  private recordHistoricalLocked(
    identity: PublicationIdentity,
    history: { verified: true; postId?: string; url?: string; approvalRef?: string } | { verified: false; note?: string },
  ): PublicationRecord {
    const id = publicationOperationId(identity);
    const existing = this.records.get(id);
    if (existing && !existing.unverifiedHistory) {
      throw new Error("refusing to overwrite an existing publication record with historical data");
    }
    const now = this.now();
    const record: PublicationRecord = {
      ...identity,
      id,
      state: history.verified ? "published" : "unknown",
      createdAt: now,
      updatedAt: now,
      attempts: 1,
      ...("approvalRef" in history && history.approvalRef ? { approvalRef: history.approvalRef } : {}),
    };
    if (history.verified) {
      if (!history.postId?.trim() && !history.url?.trim()) throw new Error("a verified historical post needs the real post id or url");
      record.confirmed = {
        ...(history.postId ? { postId: history.postId } : {}),
        ...(history.url ? { url: history.url } : {}),
        confirmedAt: now,
        evidence: "platform_receipt",
      };
    } else {
      record.unverifiedHistory = true;
      record.error = (history.note ?? "historical post; platform receipt was not available for verification").slice(0, 300);
    }
    this.records.set(id, record);
    this.persist();
    return { ...record };
  }
}
