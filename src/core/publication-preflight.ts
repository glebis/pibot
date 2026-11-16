/**
 * Native-video publication preflight (bd pibot-0xpf.13).
 *
 * The production boundary this inspects is the exec allowlist, not a private browser
 * profile: the browser-mate route pins `agent-browser --cdp 9240` and curates a
 * posting-loop command set with no `upload` subcommand. That is a LOCAL permission
 * boundary, not proof that CDP or a library cannot upload, and it does not justify
 * asking for desktop-wide OS access.
 *
 * The contract is intentionally inspectable and truthful:
 *  - a missing upload capability returns ONE precise blocker before any promise or dispatch;
 *  - downloaded media and delivery to chat are distinct from submission and confirmation;
 *  - a timed-out approval is "not started", never "staged", and never a restart recommendation;
 *  - this module grants no permission and performs no upload.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

export type PublicationLifecycle =
  | "not_started"
  | "permission_blocked"
  | "implemented"
  | "staged"
  | "activated"
  | "verified";

/** Evidence level for the deliverable itself, strongest last. */
export type PublicationDelivery =
  | "not_started"
  | "downloaded"
  | "delivered_to_chat"
  | "submitted"
  | "confirmed_published";

export type ApprovalStatus = "none" | "pending" | "approved" | "timed_out";

/** What the effective production route can actually do. Computed from the live allowlist. */
export interface UploadCapability {
  available: boolean;
  /** e.g. "exec:agent-browser --cdp 9240" */
  boundary: string;
  /** human-readable reason, safe to show the owner */
  detail: string;
}

export interface PublicationIntent {
  /** exact local media path already produced for publication */
  mediaPath: string;
  /** exact approved caption — never paraphrased or substituted */
  caption: string;
  /** canonical destination, e.g. "x" */
  destination: string;
}

export interface PublicationObserved {
  downloaded?: boolean;
  deliveredToChat?: boolean;
  submitted?: boolean;
  confirmedPublished?: boolean;
}

export interface PublicationPreflightInput {
  intent: PublicationIntent;
  upload: UploadCapability;
  approval?: { status: ApprovalStatus; detail?: string };
  observed?: PublicationObserved;
  /** self-reported lifecycle from the caller; the report may only downgrade it */
  claimedLifecycle?: PublicationLifecycle;
}

export interface PublicationMediaFact {
  exists: boolean;
  regular: boolean;
  bytes?: number;
}

export interface PublicationPreflightReport {
  /**
   * Factual work evidence (reported implementation/staging/activation), not a
   * restatement of current permission. A missing allowlist entry must not erase
   * work that was already done, and a later timed-out approval must not either.
   */
  lifecycle: PublicationLifecycle;
  delivery: PublicationDelivery;
  /** true only when the CURRENT effective route can dispatch this exact intent */
  dispatchable: boolean;
  /** alias of dispatchable, kept for callers that gate on ok */
  ok: boolean;
  /** single precise blocker for display */
  blocker?: string;
  /** every blocker found, for an inspectable review */
  blockers: string[];
  /** things the evidence cannot establish, reported instead of guessed */
  unknowns: string[];
  intent: PublicationIntent & { captionSha256: string };
  upload: UploadCapability;
  approval: ApprovalStatus;
  media: PublicationMediaFact;
  limits: string[];
}

const LIMITS = [
  "downloaded media and chat delivery are local/transport facts, not publication evidence",
  "submitted is not confirmed published; repeated reads of one cache are not independent proof",
  "this preflight inspects the exec allowlist only; it grants no upload, login, browser or network permission",
  "it does not inspect or edit private live agent instructions",
];

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function inspectMedia(mediaPath: string): PublicationMediaFact {
  try {
    const stat = fs.lstatSync(mediaPath);
    if (stat.isSymbolicLink()) return { exists: true, regular: false };
    return { exists: true, regular: stat.isFile(), bytes: stat.size };
  } catch {
    return { exists: false, regular: false };
  }
}

/**
 * Derive the delivery stage from observed facts, never above what the effective route
 * can substantiate. A claimed submission with no upload capability is clamped to the
 * strongest verifiable local/transport stage and reported as a contradiction.
 */
function deriveDelivery(
  observed: PublicationObserved | undefined,
  uploadAvailable: boolean,
): { delivery: PublicationDelivery; contradiction?: string } {
  const facts = observed ?? {};
  const local: PublicationDelivery = facts.deliveredToChat ? "delivered_to_chat" : facts.downloaded ? "downloaded" : "not_started";
  if (facts.confirmedPublished) {
    return uploadAvailable
      ? { delivery: "confirmed_published" }
      : {
          delivery: local,
          contradiction:
            "confirmed_published was reported, but the effective route has no upload capability; that claim cannot be substantiated and is not publication evidence",
        };
  }
  if (facts.submitted) {
    return uploadAvailable
      ? { delivery: "submitted" }
      : {
          delivery: local,
          contradiction:
            "submitted was reported, but the effective route has no upload capability; downloaded or chat-delivered media is not a submission",
        };
  }
  return { delivery: local };
}

const WORK_EVIDENCE = new Set<PublicationLifecycle>(["implemented", "staged", "activated", "verified"]);

/**
 * Resolve the reported work evidence without letting current permission (or a later
 * approval timeout) rewrite history. `lifecycle` answers "what was reported as done?";
 * dispatchability is computed separately from the CURRENT route and approval.
 */
function deriveLifecycle(
  input: PublicationPreflightInput,
  approval: ApprovalStatus,
): { lifecycle: PublicationLifecycle; blockers: string[]; unknowns: string[] } {
  const blockers: string[] = [];
  const unknowns: string[] = [];
  const reported = input.claimedLifecycle;
  const hasWorkEvidence = reported !== undefined && WORK_EVIDENCE.has(reported);

  if (approval === "timed_out" && !hasWorkEvidence) {
    return {
      lifecycle: "not_started",
      blockers: [
        "development approval timed out before any inspection, change, test or staging; nothing is staged and nothing awaits activation — this is not a restart issue, so do not recommend restarting",
      ],
      unknowns: ["no historical evidence indicates that implementation or staging began"],
    };
  }

  let lifecycle: PublicationLifecycle;
  if (hasWorkEvidence) {
    lifecycle = reported;
  } else if (input.upload.available) {
    lifecycle = "not_started";
  } else {
    lifecycle = "permission_blocked";
    unknowns.push("no reported evidence of implementation, staging or activation; the current state is permission-blocked");
  }

  if (!input.upload.available) {
    if (lifecycle === "implemented") {
      blockers.push(`implemented in source only: ${input.upload.detail}; the current route cannot dispatch, but that does not mean the work was never done`);
    } else if (lifecycle === "staged" || lifecycle === "activated" || lifecycle === "verified") {
      blockers.push(`current effective route has no upload capability: ${input.upload.detail}; the reported "${lifecycle}" state is retained as work evidence but cannot be dispatched or verified now`);
    } else {
      blockers.push(`native-video publication is blocked before dispatch: ${input.upload.detail}. Downloaded media and chat delivery are not publication.`);
    }
  }

  if (approval === "timed_out" && hasWorkEvidence) {
    blockers.push(`a later development approval timed out after the reported "${lifecycle}" work; the timeout does not erase that work and is not a restart issue, but it is not an approved activation`);
    unknowns.push("whether activation was ever approved is unknown after the timed-out approval");
  }

  return { lifecycle, blockers, unknowns };
}

/**
 * Bounded readiness report for one exact publication intent. Pure: it reads only file
 * metadata, performs no network/browser/upload action, and never relabels local facts
 * as publication.
 */
export function publicationPreflight(input: PublicationPreflightInput): PublicationPreflightReport {
  const approval = input.approval?.status ?? "none";
  const { delivery, contradiction } = deriveDelivery(input.observed, input.upload.available);
  const { lifecycle, blockers, unknowns } = deriveLifecycle(input, approval);
  const media = inspectMedia(input.intent.mediaPath);

  if (contradiction) blockers.push(contradiction);
  if (approval === "pending") blockers.push("approval is still pending; no publication may be promised or dispatched");
  if (approval === "none" && lifecycle !== "not_started") blockers.push("no approval is recorded for this publication intent");
  if (!input.intent.caption.trim()) blockers.push("caption is empty; publishing requires the exact approved caption");
  if (!input.intent.destination.trim()) blockers.push("destination is empty; publishing requires one explicit destination");
  if (!media.exists) blockers.push(`media file does not exist: ${input.intent.mediaPath}`);
  else if (!media.regular) blockers.push(`media path is not a regular file: ${input.intent.mediaPath}`);
  if (delivery === "confirmed_published") blockers.push("publication is already confirmed; do not repost, delete or retry it");
  else if (delivery === "submitted") blockers.push("submission is unconfirmed; verify the canonical post id/url/account/content before any retry — do not repost");

  const dispatchable =
    input.upload.available &&
    approval === "approved" &&
    (lifecycle === "activated" || lifecycle === "verified") &&
    media.exists &&
    media.regular &&
    delivery !== "submitted" &&
    delivery !== "confirmed_published" &&
    input.intent.caption.trim().length > 0 &&
    input.intent.destination.trim().length > 0 &&
    blockers.length === 0;

  if (!dispatchable && blockers.length === 0) {
    blockers.push(`publication is not dispatchable in lifecycle "${lifecycle}"; it requires an approved, activated upload route`);
  }

  return {
    lifecycle,
    delivery,
    dispatchable,
    ok: dispatchable,
    ...(blockers.length ? { blocker: blockers[0] } : {}),
    blockers,
    unknowns,
    intent: { ...input.intent, captionSha256: sha256(input.intent.caption) },
    upload: input.upload,
    approval,
    media,
    limits: [...LIMITS],
  };
}

/**
 * The only sanctioned dispatch path for a preflighted intent. It refuses to call the
 * publication callback unless the report is ok — a missing capability therefore blocks
 * before any publication work starts, instead of being discovered mid-promise.
 */
export async function dispatchPublication(
  report: PublicationPreflightReport,
  dispatch: (intent: PublicationPreflightReport["intent"]) => Promise<void>,
): Promise<{ dispatched: boolean; blocker?: string }> {
  if (!report.ok) return { dispatched: false, blocker: report.blocker ?? "publication preflight did not approve dispatch" };
  await dispatch(report.intent);
  return { dispatched: true };
}

// ─── Reviewable narrow permission proposal ───────────────────────────────────
//
// This is a proposal contract, not an authority grant. Nothing in this module adds a
// subcommand to the exec allowlist or opens a browser. The proposal is deliberately
// narrower than the incident remediation chatter: fixed existing endpoint, social agent
// only, approved media roots/types, realpath + symlink rejection, no alternate
// host/port/shell chaining, and no new desktop/login/network privileges.

export const UPLOAD_PERMISSION_PROPOSAL = {
  endpoint: "9240",
  agentId: "social",
  mediaRootLabels: ["knower/media", "social/media"],
  mediaExtensions: [".mp4", ".mov", ".m4v", ".webm"],
  uploadVerb: "upload",
  /** exact argv arity after the binary: --cdp <endpoint> upload <selector> <media> */
  uploadArgc: 5,
} as const;

export interface MediaRoot {
  /** one of UPLOAD_PERMISSION_PROPOSAL.mediaRootLabels */
  label: string;
  /** resolved absolute root the host already trusts */
  path: string;
}

export interface UploadPermissionRequest {
  endpoint: string;
  agentId: string;
  /** exact local media file intended for the upload */
  mediaPath: string;
  /**
   * The complete argument vector after the binary. Exactly the canonical upload
   * shape: ["--cdp", "9240", "upload", <selector>, <media path>]. There is no
   * free-form flag tail; one operand is bound to the validated media file.
   */
  argv: string[];
}

const SHELL_CHAINING = /[;`|]|\$\(|&&|\|\||>|</;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const UPLOAD_SELECTOR_RE = /^(?!-)[A-Za-z0-9#._:@*+~()[\]="' -]{1,300}$/;

type PermittedRoot = { label: string; real: string };

/**
 * Validate one file operand as a regular, non-symlink file whose canonical path stays
 * under a host-supplied root, with an approved media extension. Returns the realpath so
 * the caller can bind an argv operand to the same file. Never executes anything.
 */
function validateMediaFile(
  value: unknown,
  permittedRoots: PermittedRoot[],
  extensions: readonly string[],
  addError: (message: string) => void,
  subject: string,
): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    addError(`${subject} is invalid`);
    return undefined;
  }
  if (!path.isAbsolute(value)) {
    addError(`${subject} must be an absolute path`);
    return undefined;
  }
  try {
    const stat = fs.lstatSync(value);
    if (stat.isSymbolicLink()) {
      addError(`${subject} must not be a symlink`);
      return undefined;
    }
    if (!stat.isFile()) {
      addError(`${subject} must be a regular file`);
      return undefined;
    }
    const real = fs.realpathSync(value);
    if (!permittedRoots.some((root) => real === root.real || real.startsWith(root.real + path.sep))) {
      addError(`${subject} escapes the permitted media roots`);
      return undefined;
    }
    const extension = path.extname(real).toLowerCase();
    if (!extensions.includes(extension)) {
      addError(`${subject} type "${extension || "(none)"}" is not approved`);
      return undefined;
    }
    return real;
  } catch {
    addError(`${subject} does not exist`);
    return undefined;
  }
}

/**
 * Validate a proposed upload request against the narrow contract. `trustedRoots` is
 * HOST configuration: it must never be taken from model output, otherwise a model could
 * declare `/` a permitted root. Returns every rejection so an operator can review the
 * exact limits. It never executes anything and never mutates the filesystem.
 */
export function validateUploadPermissionRequest(
  request: UploadPermissionRequest,
  trustedRoots: MediaRoot[],
  proposal: typeof UPLOAD_PERMISSION_PROPOSAL = UPLOAD_PERMISSION_PROPOSAL,
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (typeof request.endpoint !== "string" || request.endpoint !== proposal.endpoint) {
    errors.push(`endpoint must be exactly "${proposal.endpoint}"`);
  }
  if (typeof request.agentId !== "string" || request.agentId !== proposal.agentId) {
    errors.push(`agent must be exactly "${proposal.agentId}"`);
  }

  const allowedLabels = new Set<string>(proposal.mediaRootLabels);
  const permittedRoots: PermittedRoot[] = [];
  const seenLabels = new Set<string>();
  if (!Array.isArray(trustedRoots) || trustedRoots.length === 0) {
    errors.push("at least one permitted media root is required");
  } else {
    for (const root of trustedRoots) {
      if (!root || typeof root.label !== "string" || !allowedLabels.has(root.label)) {
        errors.push(`root label "${String(root?.label)}" is not permitted`);
        continue;
      }
      if (seenLabels.has(root.label)) {
        errors.push(`root "${root.label}" is declared more than once`);
        continue;
      }
      seenLabels.add(root.label);
      if (typeof root.path !== "string" || root.path.length === 0 || root.path.includes("\0") || !path.isAbsolute(root.path)) {
        errors.push(`root "${root.label}" has an invalid path`);
        continue;
      }
      try {
        const stat = fs.lstatSync(root.path);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          errors.push(`root "${root.label}" must be a real directory, not a symlink`);
          continue;
        }
        permittedRoots.push({ label: root.label, real: fs.realpathSync(root.path) });
      } catch {
        errors.push(`root "${root.label}" is unavailable`);
      }
    }
  }

  const mediaReal = validateMediaFile(
    request.mediaPath,
    permittedRoots,
    proposal.mediaExtensions,
    (message) => errors.push(message),
    "media path",
  );

  if (!Array.isArray(request.argv)) {
    errors.push("argv must be the canonical upload argument vector");
  } else {
    const argv = request.argv;
    for (const argument of argv) {
      if (typeof argument !== "string") {
        errors.push("every argv element must be a string");
        continue;
      }
      if (SHELL_CHAINING.test(argument)) errors.push("shell chaining is not permitted");
      if (URL_SCHEME.test(argument)) errors.push("alternate host or URL is not permitted");
    }

    const canonical =
      `argv must be exactly --cdp ${proposal.endpoint} ${proposal.uploadVerb} <selector> <media path>`;
    if (argv.length !== proposal.uploadArgc) {
      errors.push(canonical);
    } else if (argv[0] !== "--cdp") {
      errors.push(canonical);
    } else if (argv[1] !== proposal.endpoint) {
      errors.push(`--cdp must be exactly "${proposal.endpoint}"`);
    } else if (argv[2] !== proposal.uploadVerb) {
      errors.push(canonical);
    } else {
      if (typeof argv[3] !== "string" || !UPLOAD_SELECTOR_RE.test(argv[3])) {
        errors.push("upload selector must be a bounded, non-flag selector");
      }
      const operandReal = validateMediaFile(
        argv[4],
        permittedRoots,
        proposal.mediaExtensions,
        (message) => errors.push(message),
        "upload operand",
      );
      if (operandReal !== undefined && mediaReal !== undefined && operandReal !== mediaReal) {
        errors.push("upload operand must be the exact media path this request validated");
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
