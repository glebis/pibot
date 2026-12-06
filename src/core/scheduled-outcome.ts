// ─── Structured scheduled-outcome contract (bd pibot-lv77) ──────────────────
//
// Dec 5 09:20 / 21:20 CET: a channel-watcher task fired twice and both times the owner
// received a "no new posts / closed silently" message. The job's own contract said to
// notify only when a new post appears, but deliverFire told every task/subject work item
// to "push the outcome to this chat yourself". The two contracts conflict, and because a
// turn's final assistant text is delivered by the host, the model had no way to stay
// silent: any text it wrote reached the owner, while writing nothing tripped the
// "scheduled item produced no model output" wedge receipt.
//
// This module is the deterministic picture of one scheduled work item's outcome. It is
// deliberately narrow and pure:
//   - the running turn declares ONE structured outcome through the host tool
//     (`scheduled_outcome`), never through prose the host would have to string-match;
//   - a successful no-op ("unchanged") is internal: the owner is not messaged;
//   - a meaningful change, an actionable failure/blocked state or a required owner
//     decision surfaces exactly once, using the composed message or the declared note;
//   - no declaration preserves the pre-existing behaviour (the turn's text is delivered),
//     so an older prompt or a model that ignores the tool degrades honestly rather than
//     silently swallowing output.

export type ScheduledOutcome = "unchanged" | "changed" | "blocked" | "failed" | "decision";

/**
 * The host tool every session exposes so a scheduled work-item turn can declare its
 * structured outcome (bd pibot-lv77). It is named in the session's tool allowlist because
 * an explicit allowlist otherwise strips extension tools from the model's active set.
 */
export const SCHEDULED_OUTCOME_TOOL = "scheduled_outcome";

const turnKey = (agentId: string, chatKey: string): string => `${agentId}::${chatKey}`;

/**
 * Live, per-process bookkeeping for the ONE scheduled work-item turn that may be running
 * for an agent+chat. The `scheduled_outcome` tool reads/writes here; the host sets the
 * scope before prompting and clears it afterwards. Sessions are cached and long-lived, so
 * the scope is keyed by agent+chat rather than bound into a plugin instance.
 */
export class ScheduledOutcomeRegistry {
  private active = new Map<string, ScheduledTurnContext & { token: number }>();
  private nextToken = 0;

  /** Mark the start of one scheduled work-item turn; returns its token. */
  begin(agentId: string, chatKey: string, job: { id: string; kind: string }): number {
    const token = ++this.nextToken;
    this.active.set(turnKey(agentId, chatKey), { jobId: job.id, kind: job.kind, token });
    return token;
  }

  /** Clear the turn if it is still the one this token started (a stale end cannot erase a newer turn). */
  end(agentId: string, chatKey: string, token: number): void {
    const key = turnKey(agentId, chatKey);
    if (this.active.get(key)?.token === token) this.active.delete(key);
  }

  /** The live scheduled-turn context for an agent+chat, if one is running. */
  activeFor(agentId: string, chatKey: string): ScheduledTurnContext | undefined {
    const ctx = this.active.get(turnKey(agentId, chatKey));
    if (!ctx) return undefined;
    return { jobId: ctx.jobId, kind: ctx.kind, ...(ctx.declaration ? { declaration: ctx.declaration } : {}) };
  }

  /**
   * Record one structured outcome for the live turn. Refused outside a scheduled turn so an
   * ordinary chat can never accidentally satisfy a watcher's quiet contract.
   */
  declare(agentId: string, chatKey: string, declaration: ScheduledOutcomeDeclaration): { ok: true } | { ok: false; reason: string } {
    const ctx = this.active.get(turnKey(agentId, chatKey));
    if (!ctx) return { ok: false, reason: "no scheduled work-item turn is running for this chat" };
    ctx.declaration = declaration;
    return { ok: true };
  }
}

export interface ScheduledOutcomeDeclaration {
  outcome: ScheduledOutcome;
  /** one-line owner-facing reason, used when the turn composed no message of its own */
  note?: string;
}

/** The live context of one scheduled work-item turn (only set while that turn runs). */
export interface ScheduledTurnContext {
  jobId: string;
  kind: string;
  declaration?: ScheduledOutcomeDeclaration;
}

export interface ScheduledDeliveryDecision {
  /** suppress the turn's automatic final-reply (and media) delivery */
  suppressFinal: boolean;
  /** suppress the "produced no model output" wedge receipt for this occurrence */
  skipReceipt: boolean;
  /** host-composed message to surface when the turn declared an outcome but wrote no text */
  hostText?: string;
  reason: string;
}

export const SCHEDULED_OUTCOME_VALUES: readonly ScheduledOutcome[] = ["unchanged", "changed", "blocked", "failed", "decision"];

export interface ParsedScheduledOutcome {
  ok: boolean;
  reason?: string;
  declaration?: ScheduledOutcomeDeclaration;
}

const NOTE_MAX = 1000;

/**
 * Validate a declared outcome. Pure: the tool adapter calls this before recording, so a
 * malformed parameter can never be mistaken for a real "unchanged" (which would mute a
 * genuinely useful message).
 */
export function parseScheduledOutcome(params: { outcome?: unknown; note?: unknown }): ParsedScheduledOutcome {
  const outcome = typeof params?.outcome === "string" ? params.outcome.trim().toLowerCase() : "";
  if (!SCHEDULED_OUTCOME_VALUES.includes(outcome as ScheduledOutcome)) {
    return { ok: false, reason: `outcome must be one of: ${SCHEDULED_OUTCOME_VALUES.join(", ")}` };
  }
  const rawNote = typeof params?.note === "string" ? params.note.trim() : "";
  if (rawNote.length > NOTE_MAX) return { ok: false, reason: `the note is too long (max ${NOTE_MAX} characters)` };
  return {
    ok: true,
    declaration: {
      outcome: outcome as ScheduledOutcome,
      ...(rawNote ? { note: rawNote } : {}),
    },
  };
}

/**
 * Decide what the host does with a finished scheduled work-item turn.
 *
 * The declaration is authoritative only for suppression: `unchanged` mutes the automatic
 * final reply. Every other declared outcome is delivered (once); absent a composed message
 * the declaration's note is surfaced instead. With no declaration at all the pre-existing
 * behaviour is preserved, so this is a strictly opt-in quiet contract rather than a blanket
 * status filter.
 */
export function scheduledDeliveryDecision(input: {
  declaration?: ScheduledOutcomeDeclaration;
  hasText: boolean;
}): ScheduledDeliveryDecision {
  const declaration = input.declaration;
  if (!declaration) {
    return { suppressFinal: false, skipReceipt: false, reason: "no structured outcome declared" };
  }
  if (declaration.outcome === "unchanged") {
    return { suppressFinal: true, skipReceipt: true, reason: "successful no-op (unchanged)" };
  }
  const reason = `declared ${declaration.outcome}`;
  if (input.hasText) {
    // The turn's own composed message is the single useful delivery.
    return { suppressFinal: false, skipReceipt: true, reason };
  }
  if (declaration.note) {
    return { suppressFinal: false, skipReceipt: true, hostText: declaration.note, reason: `${reason} without a composed message` };
  }
  // Declared something actionable but supplied neither text nor a note: keep the existing
  // missed-output receipt so a wedged run is still reported instead of silently swallowed.
  return { suppressFinal: false, skipReceipt: false, reason: `${reason} without any usable message` };
}
