// ─── Durable social-publication intent ledger (bd pibot-0xpf.9) ──────────────
//
// Nov 11 12:07 CET: the same post went out twice because Threads propagation lag looked like
// failure — the agent clicked Post again. The owner then had two posts and an automatic
// deletion that did not work. The defect is not the click; it is that no durable record of
// "an external submit may already have happened" existed across the retry.
//
// This module is that record. It is deliberately about OPERATION IDENTITY and INTENT, not
// about any particular platform SDK:
//
//  1. Intent is persisted BEFORE the external submit, keyed by platform + account +
//     canonical source + content version.
//  2. Only the transition intent → submitting may call the external submit. Callers are
//     serialized: a concurrent or repeated approval sees `submitting`/`unknown` and does not
//     submit again.
//  3. A timeout/ambiguous result after the submit leaves the record `unknown`. `unknown`
//     permits only bounded read-only reconciliation; it NEVER becomes "not sent" merely
//     because the profile history has not caught up. No automatic second Post, no
//     compensation delete, no changed-text retry.
//  4. A confirmed outcome keeps the platform's actual post id/url. Historical posts are
//     stored as verified receipts or as explicitly unverified history — never with invented
//     ids.
//
// Activation: this is an opt-in source integration. Nothing in the repository calls it yet,
// because the real posting route is an external browser skill (see the exact boundary in
// src/plugins/exec-plugin.ts: `agent-browser --cdp 9240` drives the owner's posting profile).
// Until that skill calls commitIntent/beginSubmit before its Post click, this is NOT an
// enforced fix; the receipt for this change says so explicitly.

import { createHash } from "node:crypto";
import { readJson, writeJsonAtomic } from "./util.js";

export type PublicationState = "intent" | "submitting" | "published" | "unknown" | "failed";

/** Stable operation identity. `contentVersion` must change when the text changes; a changed
 *  version against the same canonical source is a changed-text retry and is refused. */
export interface PublicationIdentity {
  platform: string;
  account: string;
  /** canonical source identity (e.g. the brief id/url this post derives from) */
  canonicalSource: string;
  /** hash/version of the exact text and media submitted */
  contentVersion: string;
}

export interface PublicationConfirmation {
  postId?: string;
  url?: string;
  confirmedAt: number;
  /** `platform_receipt` = the platform returned the post id/url; `readback` = a read-only
   *  reconciliation observed the post. Neither is inferred from profile-history absence. */
  evidence: "platform_receipt" | "readback";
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
  /** exact composer readback captured before submit */
  composerReadback?: string;
  /** confirmed outcome, when the platform actually returned/read one */
  confirmed?: PublicationConfirmation;
  /** last ambiguous/failed reason; never a token or private payload */
  error?: string;
  /** true for a post whose real id could not be verified — history only, never a submit gate */
  unverifiedHistory?: boolean;
}

interface Persisted {
  version: 1;
  records: PublicationRecord[];
}

/** Decision returned to a caller that is about to (or is considering) calling submit. */
export type PublicationAction = "submit" | "suppress" | "review";

export interface PublicationDecision {
  id: string;
  action: PublicationAction;
  record: PublicationRecord;
  /** short, owner-safe explanation when the caller must not submit */
  reason?: string;
}

export function publicationOperationId(identity: PublicationIdentity): string {
  return createHash("sha256")
    .update([identity.platform, identity.account, identity.canonicalSource, identity.contentVersion].join("\u0000"))
    .digest("hex")
    .slice(0, 32);
}

function postKey(identity: PublicationIdentity): string {
  return `${identity.platform}\u0000${identity.account}\u0000${identity.canonicalSource}`;
}

export interface PublicationLedgerOptions {
  /** Omitted = in-memory only (tests, dry runs). Otherwise atomic 0600 JSON. */
  file?: string;
  now?: () => number;
}

/**
 * Durable record of publication intent and submit transitions.
 *
 * Every mutating method is synchronous: the caller's claim is committed before it can act,
 * which is what makes a crash/timeout after submit recoverable as `unknown` rather than lost.
 */
export class PublicationLedger {
  private records = new Map<string, PublicationRecord>();
  private readonly now: () => number;

  constructor(private readonly opts: PublicationLedgerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.load();
  }

  private load(): void {
    if (!this.opts.file) return;
    const stored = readJson<Persisted>(this.opts.file, { version: 1, records: [] });
    for (const record of Array.isArray(stored.records) ? stored.records : []) {
      if (!record?.id || !record.platform || !record.account || !record.canonicalSource) continue;
      // A process that died mid-submit leaves `submitting`: the platform may have taken the
      // post, so it must never be retried automatically.
      if (record.state === "submitting") {
        record.state = "unknown";
        record.error = record.error ?? "process stopped during submit; publication unconfirmed";
      }
      this.records.set(record.id, record);
    }
    this.persist();
  }

  private persist(): void {
    if (!this.opts.file) return;
    writeJsonAtomic(this.opts.file, { version: 1, records: [...this.records.values()] } satisfies Persisted, 0o600);
  }

  get(id: string): PublicationRecord | undefined {
    const record = this.records.get(id);
    return record ? { ...record } : undefined;
  }

  list(): PublicationRecord[] {
    return [...this.records.values()].map((record) => ({ ...record })).sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Persist intent BEFORE any external submit and return what the caller may do.
   * Only `action: "submit"` authorizes the external call, and it must be followed by
   * `beginSubmit(id)` in the same tick before the call.
   */
  commitIntent(identity: PublicationIdentity, opts: { approvalRef?: string; composerReadback?: string } = {}): PublicationDecision {
    for (const field of [identity.platform, identity.account, identity.canonicalSource, identity.contentVersion]) {
      if (!field?.trim()) throw new Error("publication identity needs platform, account, canonicalSource and contentVersion");
    }
    const id = publicationOperationId(identity);
    const existing = this.records.get(id);
    const now = this.now();

    if (existing) {
      if (existing.state === "published") return { id, action: "suppress", record: { ...existing }, reason: "already published; no second submit" };
      if (existing.state === "unknown") return { id, action: "review", record: { ...existing }, reason: "an earlier submit is unconfirmed; reconcile read-only, never re-post" };
      if (existing.state === "submitting") return { id, action: "suppress", record: { ...existing }, reason: "a submit is already in flight" };
      if (existing.state === "failed") return { id, action: "review", record: { ...existing }, reason: "the platform definitively refused this operation; a retry needs a new operation, not a re-click" };
      // state === "intent": a previous caller wrote intent but never submitted (crash before
      // the click). Reuse the SAME intent; no duplicate row and no duplicate submit.
      return { id, action: "submit", record: { ...existing } };
    }

    // Same canonical post, different content: a changed-text retry. Refuse rather than
    // publish a second, differing post from an earlier approval.
    const key = postKey(identity);
    const sibling = [...this.records.values()].find((record) => postKey(record) === key);
    if (sibling) {
      const reason = sibling.state === "published"
        ? "this canonical source is already published under another content version; no second post"
        : sibling.state === "unknown" || sibling.state === "submitting"
          ? "an earlier version of this canonical source has an unconfirmed submit; reconcile read-only before composing anything new"
          : "this canonical source was already attempted with different text; a changed-text retry is not permitted";
      return { id, action: "review", record: { ...sibling }, reason };
    }

    const record: PublicationRecord = {
      ...identity,
      id,
      state: "intent",
      createdAt: now,
      updatedAt: now,
      attempts: 0,
      ...(opts.approvalRef ? { approvalRef: opts.approvalRef } : {}),
      ...(opts.composerReadback ? { composerReadback: opts.composerReadback } : {}),
    };
    this.records.set(id, record);
    this.persist();
    return { id, action: "submit", record: { ...record } };
  }

  /**
   * Atomically move intent → submitting. Returns false when the operation is not in `intent`
   * (already published/unknown/in flight), so a concurrent caller cannot submit twice.
   */
  beginSubmit(id: string): boolean {
    const record = this.records.get(id);
    if (!record || record.state !== "intent") return false;
    record.state = "submitting";
    record.attempts += 1;
    record.updatedAt = this.now();
    this.persist();
    return true;
  }

  /** The platform returned a real post identity. Only that may produce a confirmed record. */
  markPublished(id: string, confirmation: Omit<PublicationConfirmation, "confirmedAt" | "evidence"> & { evidence?: PublicationConfirmation["evidence"] }): PublicationRecord | undefined {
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
    const record = this.records.get(id);
    if (!record || record.state === "published") return record ? { ...record } : undefined;
    record.state = "unknown";
    record.error = reason.slice(0, 300);
    record.updatedAt = this.now();
    this.persist();
    return { ...record };
  }

  /** A definitive refusal (platform rejected the operation). Still not a licence to retry. */
  markFailed(id: string, reason: string): PublicationRecord | undefined {
    const record = this.records.get(id);
    if (!record || record.state === "published" || record.state === "unknown") return record ? { ...record } : undefined;
    record.state = "failed";
    record.error = reason.slice(0, 300);
    record.updatedAt = this.now();
    this.persist();
    return { ...record };
  }

  /**
   * Bounded READ-ONLY reconciliation for an `unknown` record.
   *
   * `found: false` is explicitly NOT evidence of absence: propagation/history visibility can
   * lag. The record stays `unknown`. `found: true` requires the observed post id/url, which
   * becomes the truthful confirmed receipt.
   */
  reconcile(id: string, observed: { found: boolean; postId?: string; url?: string }): PublicationRecord | undefined {
    const record = this.records.get(id);
    if (!record || record.state !== "unknown") return record ? { ...record } : undefined;
    if (!observed.found) {
      record.error = "read-only reconciliation did not see the post yet; missing profile/history visibility does not prove it was not sent";
      record.updatedAt = this.now();
      this.persist();
      return { ...record };
    }
    if (!observed.postId?.trim() && !observed.url?.trim()) {
      throw new Error("a reconciled publication needs the observed post id or url");
    }
    record.state = "published";
    record.confirmed = {
      ...(observed.postId ? { postId: observed.postId } : {}),
      ...(observed.url ? { url: observed.url } : {}),
      confirmedAt: this.now(),
      evidence: "readback",
    };
    record.updatedAt = this.now();
    delete record.error;
    this.persist();
    return { ...record };
  }

  /**
   * Record a KNOWN HISTORICAL post without pretending it was a live operation. A verified
   * entry must carry the real platform receipt; an unverified one stays explicitly so and
   * never gets a fabricated id.
   */
  recordHistorical(
    identity: PublicationIdentity,
    history: { verified: true; postId?: string; url?: string; approvalRef?: string } | { verified: false; note?: string },
  ): PublicationRecord {
    const id = publicationOperationId(identity);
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
