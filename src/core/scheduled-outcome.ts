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
 * One declaration, tagged with the model attempt that produced it. A cascade retry is a
 * NEW attempt: a failed attempt's "unchanged" must never mute the retry that actually
 * succeeded, nor hide an actionable failure (pibot-93y3 finding 2).
 */
interface AttemptDeclaration extends ScheduledOutcomeDeclaration {
  attempt: number;
}

/** What the host observed for the terminal assistant message of one attempt. */
export interface ScheduledTurnObservation {
  declaration?: ScheduledOutcomeDeclaration;
  /** the delivery decision the host applied to THIS attempt's terminal message */
  decision?: ScheduledDeliveryDecision;
  /** the terminal message carried readable, owner-facing text (media markers stripped) */
  hasReadableText: boolean;
  /** the terminal message attached at least one media marker */
  hasMedia: boolean;
}

interface ActiveScheduledTurn {
  token: number;
  jobId: string;
  kind: string;
  /**
   * Whether this wake owns the structured quiet-outcome contract. Only executable
   * task/subject work items do; a reminder/notify wake opens an OBSERVATION-ONLY scope so
   * its missed-run receipt still judges this occurrence without granting it the authority
   * to declare a successful no-op.
   */
  declarable: boolean;
  /** monotonic model-attempt counter; a declaration belongs to exactly one attempt */
  attempt: number;
  declaration?: AttemptDeclaration;
  /** terminal observation for the CURRENT attempt (reset by beginAttempt) */
  terminal?: Omit<ScheduledTurnObservation, "declaration">;
}

/**
 * Live, per-process bookkeeping for the ONE scheduled work-item turn that may be running
 * for an agent+chat. The `scheduled_outcome` tool reads/writes here; the host opens the
 * scope INSIDE the canonical serialized turn (never before it) and clears it afterwards, so
 * an ordinary owner turn or a second queued watcher can never see or overwrite it
 * (pibot-93y3 finding 1). Sessions are cached and long-lived, so the scope is keyed by
 * agent+chat rather than bound into a plugin instance.
 */
export class ScheduledOutcomeRegistry {
  private active = new Map<string, ActiveScheduledTurn>();
  private nextToken = 0;

  /**
   * Mark the start of one scheduled occurrence; returns its token. `declarable` opens the
   * structured quiet-outcome contract (executable task/subject work items only). A
   * reminder/notify wake opens an OBSERVATION-ONLY scope: its terminal output is still judged
   * for the missed-run receipt, but it can never declare a successful no-op.
   */
  begin(agentId: string, chatKey: string, job: { id: string; kind: string }, opts: { declarable?: boolean } = {}): number {
    const token = ++this.nextToken;
    this.active.set(turnKey(agentId, chatKey), {
      jobId: job.id,
      kind: job.kind,
      token,
      declarable: opts.declarable !== false,
      attempt: 0,
    });
    return token;
  }

  /**
   * Mark the start of a fresh model attempt inside the live occurrence. Clears the previous
   * attempt's declaration and terminal observation so a failed attempt cannot leak into the
   * retry. A no-op when no scheduled turn is running for this agent+chat.
   */
  beginAttempt(agentId: string, chatKey: string): void {
    const ctx = this.active.get(turnKey(agentId, chatKey));
    if (!ctx) return;
    ctx.attempt += 1;
    ctx.declaration = undefined;
    ctx.terminal = undefined;
  }

  /** Clear the turn if it is still the one this token started (a stale end cannot erase a newer turn). */
  end(agentId: string, chatKey: string, token: number): void {
    const key = turnKey(agentId, chatKey);
    if (this.active.get(key)?.token === token) this.active.delete(key);
  }

  /** The live scheduled-turn context for an agent+chat (current attempt only), if one is running. */
  activeFor(agentId: string, chatKey: string): ScheduledTurnContext | undefined {
    const ctx = this.active.get(turnKey(agentId, chatKey));
    if (!ctx) return undefined;
    const declaration = this.currentDeclaration(ctx);
    return { jobId: ctx.jobId, kind: ctx.kind, ...(declaration ? { declaration } : {}) };
  }

  /**
   * Record one structured outcome for the live turn's current attempt. Refused outside a
   * declarable scheduled work-item turn — an ordinary chat, or an observation-only
   * reminder/notify wake, can never accidentally satisfy a watcher's quiet contract.
   */
  declare(agentId: string, chatKey: string, declaration: ScheduledOutcomeDeclaration): { ok: true } | { ok: false; reason: string } {
    const ctx = this.active.get(turnKey(agentId, chatKey));
    if (!ctx || !ctx.declarable) return { ok: false, reason: "no scheduled work-item turn is running for this chat" };
    ctx.declaration = { ...declaration, attempt: ctx.attempt };
    return { ok: true };
  }

  /** Record what the host did with THIS attempt's terminal assistant message. */
  noteTerminal(agentId: string, chatKey: string, observation: Omit<ScheduledTurnObservation, "declaration">): void {
    const ctx = this.active.get(turnKey(agentId, chatKey));
    if (!ctx) return;
    ctx.terminal = observation;
  }

  /**
   * The current attempt's terminal observation, including its bound declaration — read by
   * the host AFTER the turn but BEFORE `end` to decide the missed-run receipt. Undefined when
   * the turn produced no terminal observation (e.g. no assistant message at all).
   */
  snapshot(agentId: string, chatKey: string): ScheduledTurnObservation | undefined {
    const ctx = this.active.get(turnKey(agentId, chatKey));
    if (!ctx?.terminal) return undefined;
    const declaration = this.currentDeclaration(ctx);
    return { ...ctx.terminal, ...(declaration ? { declaration } : {}) };
  }

  private currentDeclaration(ctx: ActiveScheduledTurn): ScheduledOutcomeDeclaration | undefined {
    if (!ctx.declaration || ctx.declaration.attempt !== ctx.attempt) return undefined;
    const { outcome, note } = ctx.declaration;
    return { outcome, ...(note ? { note } : {}) };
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
 *
 * `hasText` is READABLE text only (media markers are stripped before this is called): a
 * media-marker-only message is not a usable fallback, so a declared change that attached
 * media but no text still needs its note (or the wedge receipt) — pibot-93y3 finding 2.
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

/**
 * Whether a finished scheduled turn needs the "produced no model output" wedge receipt.
 * Reads the terminal observation for THIS turn only — never older session history — so an
 * ordinary earlier reply can never hide a missing current result (pibot-93y3 finding 2).
 *
 * A declared actionable outcome that surfaced neither readable text nor a note is flagged
 * even when a lone media marker was present: an attachment alone does not say what changed
 * or failed, so it is not a usable fallback. An UNDECLARED media-only turn keeps its old
 * behaviour — the attachment already reached the owner, so no wedge is invented.
 */
export function scheduledTurnNeedsReceipt(observation: ScheduledTurnObservation | undefined): boolean {
  if (!observation) return true; // nothing ran / no terminal message observed
  const { decision, declaration, hasReadableText, hasMedia } = observation;
  if (decision?.suppressFinal) return false; // declared successful no-op
  if (decision?.skipReceipt) return false; // declared and delivered (readable text or note)
  if (declaration) return true; // declared actionable but no usable payload surfaced it
  return !(hasReadableText || hasMedia); // undeclared: any actual output is not a wedge
}
