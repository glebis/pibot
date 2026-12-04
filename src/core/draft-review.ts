// ─── Readable draft review + bounded approval lifecycle (bd pibot-47lc) ──────
//
// Dec 3 21:47–22:48 CET: the owner was asked to verdict/publish a draft, said the
// buttons were unreadable ("I do not see the text"), and publication consent was
// repeated while no readable review copy had been delivered. The defect is not that
// a model chose the wrong words: there was no host contract for "review this exact
// draft revision", so the approval could be asked without the content being present
// and could be re-asked indefinitely.
//
// This module is the deterministic picture of one draft review. It is deliberately
// narrow and pure:
//   - an explicit action ("publish to X") is required;
//   - the owner must be given a READABLE review copy — the bounded draft body, or an
//     artifact reference that is genuinely openable. A bare message number is never
//     accepted as proof the owner can see the draft; a message reference is labelled
//     by protocol (bot_api / mtproto) and chat;
//   - the approval is bound to a content-derived revision, so a changed draft can
//     never inherit an old approval;
//   - richer media is not attempted automatically: the safe plain-text + inline-button
//     surface is the review copy.
//
// Approvals themselves are NOT stored here. The caller hands the presentation to the
// existing QuestionBus, whose durable QuestionStore already keeps one lifecycle per
// questionKey and derives approval structurally from `approveOption`. This module only
// builds the presentation, the stable keys, and the deterministic verdict reading.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { QuestionAnswer } from "./questions.js";

export const DRAFT_ACTION_MAX = 200;
/** Bound on the inline review copy so one message stays readable on the safe surface. */
export const DRAFT_BODY_LIMIT = 3000;
/** The ONE option that authorizes the action. Approval is never inferred from wording. */
export const DRAFT_APPROVE_OPTION = "Publish";
export const DRAFT_UNREADABLE_OPTION = "Can't see the draft";
export const DRAFT_VERDICT_OPTIONS = [DRAFT_APPROVE_OPTION, "Request changes", DRAFT_UNREADABLE_OPTION, "Cancel"] as const;

export type DraftFormat = "plain" | "rich";
export type DraftReferenceKind = "file" | "url" | "message";

export interface DraftReferenceInput {
  kind: DraftReferenceKind;
  /** file path, URL, or numeric message id (a message id must be typed by protocol + chat) */
  value: string;
  /** "bot_api" | "mtproto" — required for a message reference */
  protocol?: string;
  /** chat the message id belongs to — required for a message reference */
  chat?: string;
}

export interface DraftReviewRequest {
  /** what the owner is being asked to authorize, e.g. "publish the newsletter to the channel" */
  action: string;
  /** readable draft text (preferred review copy) */
  body?: string;
  /** artifact reference for drafts that cannot be shown inline */
  reference?: DraftReferenceInput;
  /** optional caller-stable revision id (content hash is still folded in, so changed text never inherits it) */
  revision?: string;
  /** requested presentation; "rich" is downgraded to the readable plain surface */
  format?: DraftFormat;
  /** explicit structural repair: re-present after an unreadable answer (bounded to once) */
  corrected?: boolean;
}

export interface DraftPresentation {
  ok: boolean;
  reason?: string;
  action: string;
  /** stable per (content) revision, safe to show the owner */
  displayRevision?: string;
  /** content identity; changed text yields a different key */
  contentKey?: string;
  /** full presentation identity (content + surface), used only for diagnostics/dedupe */
  fingerprint?: string;
  /** bounded readable copy */
  body?: string;
  /** protocol-labelled artifact reference, never a bare id */
  referenceLabel?: string;
  /** a richer format was requested and downgraded to this readable copy */
  downgradedRichFormat?: boolean;
}

export type DraftVerdict =
  | "approved"
  | "changes"
  | "unreadable"
  | "declined"
  | "feedback"
  | "timeout"
  | "superseded"
  | "spoken"
  | "noanswer";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

type ReferenceResult = { ok: true; label: string; canonical: string } | { ok: false; reason: string };

/**
 * Validate one artifact reference. A local file is checked as metadata only (absolute,
 * regular, non-symlink) — the host never reads its contents here, so this adds no read
 * permission. A message reference MUST be labelled by protocol and chat: a raw id such
 * as "372" proves neither that the owner can open it nor which namespace it belongs to.
 */
export function validateDraftReference(reference: DraftReferenceInput): ReferenceResult {
  if (!reference || typeof reference !== "object") {
    return { ok: false, reason: "an artifact reference must name its kind (file, url or message)" };
  }
  const value = typeof reference.value === "string" ? reference.value.trim() : "";
  switch (reference.kind) {
    case "file": {
      if (!value || value.includes("\0")) return { ok: false, reason: "a file reference needs a path" };
      if (!path.isAbsolute(value)) return { ok: false, reason: "a file reference must be an absolute path" };
      try {
        const stat = fs.lstatSync(value);
        if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, reason: "a file reference must be a regular, non-symlink file" };
      } catch {
        return { ok: false, reason: "the file reference does not exist" };
      }
      return { ok: true, label: `file: ${value}`, canonical: `file\u0000${value}` };
    }
    case "url": {
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        return { ok: false, reason: "a url reference must be a valid absolute URL" };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, reason: "a url reference must be http or https" };
      }
      return { ok: true, label: `url: ${value}`, canonical: `url\u0000${parsed.href}` };
    }
    case "message": {
      const protocol = reference.protocol?.trim().toLowerCase();
      if (protocol !== "bot_api" && protocol !== "mtproto") {
        return {
          ok: false,
          reason: "a message reference must name its protocol (bot_api or mtproto); a raw message number alone does not prove the owner can see the draft",
        };
      }
      const chat = reference.chat?.trim();
      if (!chat) return { ok: false, reason: "a message reference must name the chat the id belongs to" };
      if (!/^[1-9][0-9]*$/.test(value)) return { ok: false, reason: "a message reference needs a positive numeric message id" };
      return { ok: true, label: `message(${protocol}) chat=${chat} id=${value}`, canonical: `message\u0000${protocol}\u0000${chat}\u0000${value}` };
    }
    default:
      return { ok: false, reason: "an artifact reference must be a file, url or message" };
  }
}

/**
 * Build the presentation for one draft review. Fails honestly (ok:false) when there is
 * nothing the owner can actually read — before any verdict question is asked.
 */
export function buildDraftPresentation(request: DraftReviewRequest): DraftPresentation {
  const action = typeof request?.action === "string" ? request.action.trim() : "";
  if (!action) return { ok: false, reason: 'a draft review needs the action being approved (e.g. "publish to the channel")', action };
  if (action.length > DRAFT_ACTION_MAX) return { ok: false, reason: `the action is too long (max ${DRAFT_ACTION_MAX} characters)`, action: action.slice(0, DRAFT_ACTION_MAX) };

  const rawBody = typeof request.body === "string" ? request.body.trim() : "";
  let reference: { ok: true; label: string; canonical: string } | undefined;
  if (request.reference !== undefined) {
    const result = validateDraftReference(request.reference);
    if (!result.ok) return { ok: false, reason: result.reason, action };
    reference = result;
  }

  if (!rawBody && !reference) {
    return { ok: false, reason: "a draft review needs the draft text or an accessible artifact reference before a verdict can be asked", action };
  }
  // A host-local path is not a readable review copy on its own: keep it as supplementary
  // evidence, but require actual text or a reference the owner can open.
  if (!rawBody && reference && reference.canonical.startsWith("file\u0000")) {
    return { ok: false, reason: "a local file path alone is not a readable review copy; include the draft text (or a url/message reference the owner can open)", action };
  }

  // Essential text longer than one readable message cannot be reviewed from a truncated
  // body; require an openable reference instead of silently dropping the rest.
  if (rawBody.length > DRAFT_BODY_LIMIT && !reference) {
    return {
      ok: false,
      reason: `the draft is longer than ${DRAFT_BODY_LIMIT} characters; provide a url/message reference the owner can open (or a shorter body) so the full draft can be reviewed`,
      action,
    };
  }
  const body = rawBody.length > DRAFT_BODY_LIMIT
    ? `${rawBody.slice(0, DRAFT_BODY_LIMIT)}\n\n…(draft truncated at ${DRAFT_BODY_LIMIT} characters; full draft: ${reference!.label})`
    : rawBody || undefined;

  const format: DraftFormat = request.format === "rich" ? "rich" : "plain";
  // The content hash is over the UNDERLYING draft (text + reference), never over the
  // presentation shape, so a corrected plain-text re-presentation keeps the same revision.
  const contentHash = sha256(JSON.stringify({ body: rawBody || null, reference: reference ? reference.canonical : null }));
  const callerRevision = typeof request.revision === "string" ? request.revision.trim() : "";
  const contentKey = sha256(JSON.stringify([callerRevision || null, contentHash]));
  const displayRevision = callerRevision || `sha:${contentHash.slice(0, 12)}`;
  const fingerprint = sha256(JSON.stringify({ contentKey, format, body: body ?? null, referenceLabel: reference?.label ?? null }));

  return {
    ok: true,
    action,
    displayRevision,
    contentKey,
    fingerprint,
    ...(body ? { body } : {}),
    ...(reference ? { referenceLabel: reference.label } : {}),
    ...(format === "rich" ? { downgradedRichFormat: true } : {}),
  };
}

/** Stable lifecycle identity for one agent + target chat + action + draft revision. */
export function draftReviewDigest(parts: { agentId: string; chatKey: string; action: string; contentKey: string }): string {
  return sha256(JSON.stringify([parts.agentId, parts.chatKey, parts.action.trim(), parts.contentKey])).slice(0, 32);
}

/**
 * One pending approval per agent+chat+action+revision. Generation 0 is the initial
 * presentation; generation 1 is the single bounded corrected re-presentation after the
 * owner explicitly reports the draft is unreadable. There is never a generation 2.
 */
export function draftReviewQuestionKey(digest: string, generation: 0 | 1): string {
  return `draft-review:${digest}:g${generation}`;
}

/** Read the owner's answer structurally. Only the exact approving option authorizes. */
export function classifyDraftVerdict(answer: QuestionAnswer | null | undefined): DraftVerdict {
  if (!answer) return "noanswer";
  if (answer.spoken) return "spoken";
  if (answer.replaced) return "superseded";
  if (answer.timedOut) return "timeout";
  if (answer.index < 0) return "feedback";
  if (answer.choice === DRAFT_APPROVE_OPTION) return "approved";
  if (answer.choice === DRAFT_UNREADABLE_OPTION) return "unreadable";
  if (answer.choice === "Request changes") return "changes";
  return "declined";
}

/**
 * The owner-facing review message: the readable draft body (or a labelled reference)
 * followed by the verdict controls, which the transport renders as inline buttons.
 */
export function renderDraftReviewText(pres: DraftPresentation, opts: { corrected?: boolean } = {}): string {
  const lines: string[] = [`📝 Draft review — ${pres.action}`];
  if (pres.displayRevision) lines.push(`Revision: ${pres.displayRevision}`);
  if (pres.referenceLabel) lines.push(`Draft reference: ${pres.referenceLabel}`);
  if (pres.downgradedRichFormat) lines.push("Rich media is not sent automatically for review; this readable plain-text copy is shown instead.");
  lines.push("");
  if (pres.body) lines.push(pres.body);
  else if (pres.referenceLabel) lines.push("Open the reference above and review it before choosing.");
  lines.push("");
  lines.push(opts.corrected ? "Corrected re-presentation. Read the draft above, then choose one." : "Read the draft above, then choose one:");
  return lines.join("\n");
}
