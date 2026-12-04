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
/**
 * Upper bound on the draft text itself. It is set BELOW the total message budget so that a body
 * that is individually within range can still push the WHOLE rendered message (heading, revision,
 * reference, controls) over the transport limit — the total check is then a real gate, not dead
 * code. bd pibot-47lc review findings 3 + 4.
 */
export const DRAFT_BODY_LIMIT = 3500;
/** Bound on a caller-supplied revision label shown to the owner. */
export const DRAFT_REVISION_MAX = 80;
/** Bound on a reference value (path/URL/message id) and its chat label. */
export const DRAFT_REFERENCE_VALUE_MAX = 300;
export const DRAFT_REFERENCE_CHAT_MAX = 80;
/**
 * Total budget for the WHOLE rendered review message (heading + action + revision + reference +
 * the complete body + instruction). Telegram truncates a message above 4000 chars; truncating a
 * review would silently hide essential text, so an over-budget review is refused before it is
 * asked rather than sent and cut. bd pibot-47lc review finding 4.
 */
export const DRAFT_TEXT_BUDGET = 4000;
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
  if (value.length > DRAFT_REFERENCE_VALUE_MAX) return { ok: false, reason: `a reference value is too long (max ${DRAFT_REFERENCE_VALUE_MAX} characters)` };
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
      if (chat.length > DRAFT_REFERENCE_CHAT_MAX) return { ok: false, reason: `a message reference chat label is too long (max ${DRAFT_REFERENCE_CHAT_MAX} characters)` };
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
 *
 * The review copy is the bounded draft BODY, which is the exact text the owner reads and whose
 * hash is the revision identity. A reference (url/file/message) is SUPPLEMENTARY evidence only:
 * none of them can bind the immutable content the owner approves (a URL/file/message body can
 * change while keeping the locator, and a raw chat/message id cannot be shown to be openable), so
 * a reference ALONE is refused rather than trusted. This is deliberately smaller than an
 * unverifiable reference contract (bd pibot-47lc review findings 2 + 3 + accessibility).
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
    // Only a URL the owner can actually open is acceptable as SUPPLEMENTARY provenance. A
    // host-local file path is not openable from the chat, and a bare chat/message id is not a
    // clickable link and cannot be shown to reference the right namespace — labelling them "draft
    // reference" would falsely imply the owner can read them (bd pibot-47lc accessibility review).
    if (request.reference.kind !== "url") {
      return {
        ok: false,
        reason: request.reference.kind === "file"
          ? "a local file path is not a link the owner can open in the chat; include the full draft text instead (the path is not shown as a review copy)"
          : "a chat message id is not a clickable link the owner can open and cannot be shown to reference the right namespace; include the full draft text instead",
        action,
      };
    }
    reference = result;
  }

  // The readable body is the review copy and the host-verifiable content identity. A reference
  // alone never proves the owner can read (or that the content is unchanged), so it is refused.
  if (!rawBody) {
    return { ok: false, reason: "a draft review needs the complete draft text as `body`; an artifact reference is only supplementary and cannot be approved as the review copy", action };
  }
  // Never silently drop part of the draft. An over-long body is refused before asking rather than
  // truncated, and a reference does NOT rescue it (that would hide essential text behind a
  // non-openable locator). bd pibot-47lc review finding 3.
  if (rawBody.length > DRAFT_BODY_LIMIT) {
    return {
      ok: false,
      reason: `the draft is longer than ${DRAFT_BODY_LIMIT} characters; shorten it to a reviewable body (a reference is only supplementary and cannot stand in for the text)`,
      action,
    };
  }
  const body = rawBody;

  const callerRevisionRaw = typeof request.revision === "string" ? request.revision.trim() : "";
  if (callerRevisionRaw.length > DRAFT_REVISION_MAX) {
    return { ok: false, reason: `the revision label is too long (max ${DRAFT_REVISION_MAX} characters)`, action };
  }
  const callerRevision = callerRevisionRaw;

  const format: DraftFormat = request.format === "rich" ? "rich" : "plain";
  // The content hash is over the UNDERLYING draft (text + supplementary reference), never over the
  // presentation shape, so a corrected plain-text re-presentation keeps the same revision. Because
  // the readable body is mandatory, this hash covers exactly the text the owner approves.
  const contentHash = sha256(JSON.stringify({ body, reference: reference ? reference.canonical : null }));
  const contentKey = sha256(JSON.stringify([callerRevision || null, contentHash]));
  const displayRevision = callerRevision || `sha:${contentHash.slice(0, 12)}`;
  const fingerprint = sha256(JSON.stringify({ contentKey, format, body, referenceLabel: reference?.label ?? null }));

  const pres: DraftPresentation = {
    ok: true,
    action,
    displayRevision,
    contentKey,
    fingerprint,
    body,
    ...(reference ? { referenceLabel: reference.label } : {}),
    ...(format === "rich" ? { downgradedRichFormat: true } : {}),
  };

  // Total-rendered budget: the WHOLE message (heading, revision, reference, downgrade note, full
  // body, instruction) must fit one readable message. Telegram cuts anything above 4000 chars, and
  // a cut review silently hides text, so an over-budget review is refused before it is asked.
  // Checked against the longer corrected instruction so neither presentation can overflow.
  // bd pibot-47lc review finding 4.
  if (renderDraftReviewText(pres, { corrected: true }).length > DRAFT_TEXT_BUDGET) {
    return { ok: false, reason: `the review message would exceed ${DRAFT_TEXT_BUDGET} characters once the action, revision, reference and controls are included; shorten the draft, action, revision or reference so the whole review fits one readable message`, action };
  }
  return pres;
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

/** Read the owner's answer structurally. Only the exact approving option authorizes — and only
 *  when it arrived as a tap or a poll vote, never as a typed reply (bd pibot-47lc review finding 1).
 *  A text answer is feedback regardless of its words, so prose like "Publish? No, do not publish"
 *  can never become consent even if a caller re-enables option matching. */
export function classifyDraftVerdict(answer: QuestionAnswer | null | undefined): DraftVerdict {
  if (!answer) return "noanswer";
  if (answer.spoken) return "spoken";
  if (answer.replaced) return "superseded";
  if (answer.timedOut) return "timeout";
  // Typed answers are never a verdict: they are corrective feedback, not a chosen option.
  if (answer.via === "text" || answer.index < 0) return "feedback";
  if (answer.choice === DRAFT_APPROVE_OPTION) return "approved";
  if (answer.choice === DRAFT_UNREADABLE_OPTION) return "unreadable";
  if (answer.choice === "Request changes") return "changes";
  return "declined";
}

/**
 * The owner-facing review message: the complete readable draft body followed by the verdict
 * controls, which the transport renders as inline buttons. A supplementary url, when present, is
 * shown as provenance above the body — the body itself is always the review copy.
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
