// ─── Shared types for pibot core ────────────────────────────────────────────

export interface ChatRef {
  transport: string;
  chatId: string;
}

export type ScheduleKind = "reminder" | "task" | "note" | "subject" | "heartbeat" | "morning-brief" | "attend-pass" | "promise" | "commitment" | "evolution" | "consolidation" | "cascade-probe" | "subbot-probe" | "custom";

export interface ScheduleRepeat {
  /** Fire again this many ms after each fire */
  everyMs?: number;
  /** Daily recurrence at HH:MM local time */
  dailyAt?: string;
  /** Weekly recurrence on weekdays (0=Sunday … 6=Saturday), optionally at dailyAt time */
  weekdays?: number[];
}

/**
 * Structured metadata for a scheduled research digest (bd pibot-sfsv).
 *
 * Captured when the schedule is created so the authorized scope, the owner's exclusions,
 * the result cutoff and its timezone survive delegation, a timeout and a late reply. Every
 * field is optional: an omitted `exclusions` list means the constraint was never captured,
 * which is NOT the same as an explicit `[]` and must never be defaulted to one.
 *
 * A RECURRING digest must not carry one absolute deadline, because every later fire would
 * inherit the first occurrence's window. It records a policy instead: `cutoffOffsetMs`, the
 * window length after each occurrence's start. Without one the fire fails closed rather than
 * reusing a stale but still valid-looking deadline (bd pibot-sfsv review).
 */
export interface ScheduleDigestMetadata {
  scope?: string[];
  exclusions?: string[];
  /** epoch ms by which results must land; correct only for the occurrence it was authored against */
  cutoffAt?: number;
  /** ms after each occurrence's start at which results are due (recurrence-aware policy) */
  cutoffOffsetMs?: number;
  /** IANA timezone the cutoff and occurrence identity are interpreted in */
  timeZone?: string;
  authorizedAt?: number;
  authorization?: "scheduled" | "owner";
}

export interface Schedule {
  id: string;
  agentId: string;
  chat: ChatRef;
  title: string;
  detail?: string;
  kind: ScheduleKind;
  dueAt: number;
  repeat?: ScheduleRepeat;
  /** structured contract for a scheduled research digest; absent on ordinary jobs */
  digest?: ScheduleDigestMetadata;
  /** important items pierce snooze; notify marks an awareness-only wake (agent composes a due-notification instead of executing) */
  wake: "normal" | "important" | "notify";
  /** direct: host formats the ping. agent: full agent session composes it */
  delivery: "direct" | "agent";
  status: "pending" | "paused" | "done" | "cancelled";
  /**
   * Why a `done` job is done. `fired` = its side effect was dispatched; `missed` =
   * it came due while the daemon was down past the catch-up window and was closed
   * without firing. Absent on legacy rows and on non-done jobs.
   */
  outcome?: "fired" | "missed";
  /** When the job was closed as missed, for the owner-facing record. */
  missedAt?: number;
  /**
   * Set while an occurrence is claimed on disk but not yet settled (bd pibot-awhs).
   * The claim records what the fire is *going* to resolve to, so a boot can finish the
   * transition instead of re-deciding it — the whole point of persisting before dispatch.
   */
  firing?: {
    claimedAt: number;
    /** dueAt this fire consumed, so a mid-flight reschedule is still respected. */
    dueAtAtFire: number;
    firedCount: number;
    /** identity of this occurrence's dispatch (bd pibot-0xpf.5); absent on legacy claims. */
    runId?: string;
    /** where a repeat occurrence moves next; absent when this fire closes the job. */
    nextDueAt?: number;
  };
  /** Identity of the last dispatched occurrence, persisted with the pre-dispatch claim so a
   *  received message can be bound to THIS run even if the process stops before settlement. */
  lastRunId?: string;
  /** When the last occurrence was dispatched. */
  lastAttemptAt?: number;
  /** Delivery receipt the transport returned for the last direct fire (message id, peer,
   *  account, id namespace, evidence). Absent for agent-delivered jobs, whose output is
   *  pushed inside the agent turn and is not observable here (bd pibot-0xpf.5). */
  lastReceipt?: DeliveryReceipt;
  /** bot should show an inline card (✅ / +10m / +1h / Cancel) after the agent's turn */
  cardPending?: boolean;
  createdAt: number;
  firedCount: number;
  /** Consecutive failed delivery attempts for the current occurrence. */
  deliveryAttempts?: number;
  /** Consecutive occurrences that exhausted their delivery retries. */
  consecutiveFailures?: number;
  lastDeliveryError?: string;
  pauseReason?: string;
  /** internal jobs (heartbeat rhythm) are invisible to the user */
  internal?: boolean;
  /** jobs sharing a groupId cancel together (promise + its pre-check) */
  groupId?: string;
}

export interface CardButton {
  label: string;
  /** opaque action string routed back via transport.onAction */
  action: string;
  /** URL buttons open the link client-side (no callback) */
  url?: string;
}

export interface Card {
  /** Button columns; one gives each action the full message width. */
  columns?: 1 | 2;
  text: string;
  buttons: CardButton[];
  /** Keep the buttons past the stale-card sweep (decision cards that may be answered days later). */
  persistent?: boolean;
}

export interface PushOptions {
  text: string;
  card?: Card;
  /** Thread this push as a Telegram reply to that message id (transports that
   *  support replies use it; others ignore it). */
  replyToMessageId?: number;
  /**
   * Identity of the thing being answered (a turn, an event, a job). Transports
   * with a duplicate backstop dedupe on THIS instead of the message payload, so
   * two identical replies to two different incoming messages both get delivered.
   * Omit it for proactive pushes — repeated unchanged proactive output is what
   * the backstop is for.
   */
  dedupeKey?: string;
}

/** Delivery receipt from a transport push (bd pibot-zy70): id of the sent message, when observable.
 *  Destination-aware (bd pibot-cida): a message id alone proves neither WHERE the result landed nor
 *  WHAT it was, so a transport that can observe them also attests its peer, the sending bot account
 *  and the id namespace. An API acknowledgement is not a same-peer readback and never a human view. */
export interface DeliveryReceipt {
  messageId?: number;
  /** actually delivered medium: "photo" | "document" | "video_note" | … (absent = plain text) */
  mediaType?: string;
  /** destination the receipt attests, as "transport:chatId"; absent = the destination is unverified */
  peer?: string;
  /** bot/account identity that performed the send — NEVER an agent id */
  account?: string;
  /** message-id namespace ("bot_api" | "mtproto", …) — ids from other namespaces are never the same message */
  idProtocol?: string;
  /** strongest evidence obtained: an API ack is not a readback, and neither is a human viewing */
  evidence?: "ack" | "readback" | "viewed";
}

/** Context about a Telegram message the user replied to (transport-supplied). */
export interface ReplyContext {
  /** id of the quoted message */
  messageId: number;
  /** display name of the quoted message's sender (first name; "you" when the bot itself) */
  sender: string;
  /** quoted text or caption, truncated */
  quoted: string;
}

/** A media message the transport downloaded locally (photo, voice, audio, document). */
export interface IncomingMedia {
  kind: "voice" | "audio" | "video_note" | "audio_document" | "photo" | "document";
  /** chat the media arrived in */
  chatId: string;
  /** local path of the downloaded file */
  filePath: string;
  /** original Telegram file id */
  fileId: string;
  caption?: string;
  /** voice/audio duration in seconds */
  durationSec?: number;
  mimeType?: string;
  /** audio bytes when known (documents) */
  fileSize?: number;
}

export interface Transport {
  readonly name: string;
  /** sub-bot transports are bound to exactly one agent */
  readonly boundAgentId?: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Send a message (and optional button card) to a chat. May resolve with a delivery receipt
   *  (id of the sent message) when the transport can observe it — evidence for task records. */
  push(chatId: string, opts: PushOptions): Promise<DeliveryReceipt | void>;
  /** System-level error notice (agent crashed, bad model, …) */
  notifyError(chatId: string, message: string): Promise<void>;
  onMessage(cb: (text: string, chatId: string, reply?: ReplyContext, messageId?: number) => Promise<void>): void;
  /** Media messages (optional; telegram only). Transport downloads to a local dir first. */
  onMedia?(cb: (media: IncomingMedia) => Promise<void>): void;
  /** cb may return a short toast string for Telegram callback feedback */
  onAction(cb: (action: string, chatId: string) => Promise<string | void>): void;
  /** Show "typing…" while the agent works (optional) */
  setTyping?(chatId: string, on: boolean): void;
  /** Cycle working reactions + refresh typing while a turn runs (optional) */
  setWorking?(chatId: string, on: boolean): void;
  /** Set a stable work badge (e.g. 🛠) on the last incoming message — replaces
   *  the cycling reactions when the host wants a durable "work started" marker. */
  setWorkBadge?(chatId: string, emoji: string): void;
  /** Structured question as a native poll (optional; returns its poll id) */
  sendPoll?(chatId: string, question: string, options: string[]): Promise<{ pollId: string }>;
  /** Poll votes (optional) */
  onPollAnswer?(cb: (pollId: string, optionIndex: number, voterId: string) => Promise<void>): void;
  /** Send an image/document by URL (optional; Telegram only). May resolve with a
   *  delivery receipt (message id + actual media kind) for task records (bd pibot-zy70). */
  sendMedia?(chatId: string, url: string): Promise<DeliveryReceipt | void>;
  /** Set this bot identity's profile photo (optional; Telegram only). */
  setProfilePhoto?(filePath: string): Promise<void>;
  /** Send a local OGG/Opus voice artifact through this transport. */
  sendVoice?(chatId: string, filePath: string, caption?: string): Promise<void>;
  /** Send a local MP3/M4A music-player artifact through this transport. */
  sendAudio?(chatId: string, filePath: string, caption?: string): Promise<void>;
  /** native round video note (Bot API sendVideoNote) — externally produced square MP4 */
  sendVideoNote?(chatId: string, filePath: string): Promise<DeliveryReceipt | void>;
  /** Manager-mode bots receive managed-bot creation/token updates (optional) */
  onManagedBot?(cb: (info: { creatorId: string; botId: number; botUsername?: string; firstName?: string }) => Promise<void>): void;
  /** Bot API 10.4 HTML widgets (optional; private chats only in production). Core gates every
   *  query on its own demo-marker state — the transport only carries the request. */
  sendWidget?(chatId: string, html: string, opts?: { allowQueries?: boolean; chatData?: string; width?: number; height?: number; caption?: string }): Promise<{ messageId?: number }>;
  answerWidgetQuery?(queryId: string, data?: string): Promise<void>;
  editMessageWidgetData?(chatId: string, messageId: number, chatData: string): Promise<void>;
  onWidgetQuery?(cb: (q: import("./widgets.js").WidgetQueryEvent) => Promise<void>): void;
}

// ─── Agent manifest (agents/<name>/agent.json) ──────────────────────────────

export interface HeartbeatConfig {
  enabled: boolean;
  /** e.g. "45m", "2h" */
  interval: string;
  /** "same" | model id like "anthropic/claude-haiku-4-5" */
  model?: string;
  quietHours?: { from: string; to: string };
  /** Opt in to the daily morning brief when this agent is not the default agent (default: false — one bot briefs) */
  morningBrief?: boolean;
  /** Adaptive wakeups: shortest gap the agent may request for its next beat (default "5m") */
  minInterval?: string;
  /** Longest gap the agent may stretch its next beat to (default "12h") */
  maxInterval?: string;
}

export interface AgentManifest {
  name: string;
  description?: string;
  /** pi model shorthand: "sonnet:medium", "anthropic/claude-…", or omit for first available */
  model?: string;
  /** Ordered model fallbacks used when `model` errors. Global/authenticated
   * fallbacks are included only when their provider is allowed below. */
  cascade?: string[];
  /** Providers this agent may send prompts to. Omit to use only providers named
   * directly by model/cascade; global and authenticated-provider tails stay off. */
  providers?: string[];
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** Optional dedicated Telegram identity (token from BotFather): the agent posts
   *  as its own sender instead of the shared bot. At boot, env
   *  PIBOT_TELEGRAM_TOKEN_<AGENTID> overrides this, and both override a token
   *  persisted from the dashboard's managed flow. */
  telegram?: { token?: string };
  /** built-in + custom tool names; default excludes bash (safer for remote chats) */
  tools?: string[];
  /** Names of host env vars (/^[A-Z][A-Z0-9_]*$/) that child processes (bash tool,
   * delegate_cli, herdr) may inherit. Children get a minimal allowlisted env otherwise. */
  envPassthrough?: string[];
  /** "workroom" capability: absolute or ~-relative folders of Workroom vaults this agent may operate. */
  workroom?: { vaults?: string[] };
  /** Host capability ids. Omit for the conservative default set; opt in to
   * external-data or mutation capabilities explicitly per agent. */
  capabilities?: string[];
  /** Speech privacy policy. External STT is denied unless both the provider is
   * listed here and allowExternalStt is true. Defaults to local providers only. */
  speech?: {
    sttProviders?: Array<"whisperkit" | "local_whisper" | "groq">;
    allowExternalStt?: boolean;
    /**
     * Minimal voice communication: replies lose technical detail (URLs, code,
     * markdown, hashes, emoji, path prefixes) and spoken output is capped at four
     * sentences. A per-chat /minimal on|off overrides this default. Operational
     * notices are never filtered.
     */
    minimal?: boolean;
  };
  /**
   * /goal judging. `judge: "local"` (default) keeps everything on this machine;
   * `"jev"` sends the goal + the agent's reply to the typed evaluator, and then
   * only with the daemon switch (PIBOT_GOAL_JUDGE=jev), an approved data scope and
   * the provider in scope. Failure always falls back to the local judge.
   */
  goal?: { judge?: "local" | "jev"; dataScope?: "synthetic" | "redacted_approved"; providers?: string[] };
  heartbeat?: HeartbeatConfig;
  /** goal-driven skill self-evolution (Hermes-style propose → gate → eval → apply) */
  evolution?: {
    enabled?: boolean;
    interval?: string;
    model?: string;
    /**
     * Jev shadow evaluation (bd pibot-n13) — advisory and DEFAULT OFF. Live use
     * requires this flag AND an approved data scope AND the provider in
     * `providers`; a configured gateway key alone is not permission. Nothing the
     * shadow returns can change a score, staging, promotion, announcement or
     * backlog closure.
     */
    shadow?: {
      enabled?: boolean;
      dataScope?: "synthetic" | "redacted_approved";
      providers?: string[];
    };
  };
  /** event-log → durable-memory consolidation (Skill Forge blueprint). Evolution
   *  cycles distill events first unless disabled here; the dedicated scheduler
   *  job requires explicit enable. */
  consolidation?: { enabled?: boolean; interval?: string; model?: string };
  /** "repo": this agent develops the pibot source itself — its session cwd is the
   *  repo root instead of its own agent dir (used by the built-in pibot-dev agent). */
  workspace?: "agent-dir" | "repo";
  /** Proactive-message governance. pilot: enable the measurable commitment
   *  follow-through loop (/commit + measurable pre-checks). dailyBudget caps
   *  proactive pilot deliveries per agent per day. precheckLead is how long
   *  before the deadline the pre-check fires (default "24h"). */
  proactive?: {
    pilot?: boolean;
    dailyBudget?: number;
    precheckLead?: string;
  };
  /** Research-signals heartbeat panel: recent Codex session topics + vault note
   *  titles (metadata only) become digest context the heartbeat may suggest
   *  from. Default off. */
  research?: {
    signals?: boolean;
  };
  /** inter-agent communication surface. taskAcks: when this agent accepts/declines/
   *  completes a task handed to it (by a sibling agent or the owner), a passive
   *  confirmation line lands in its bot chat. Default: on. */
  comms?: { taskAcks?: boolean };
}

export const DEFAULT_AGENT_TOOLS: string[] = [];

export function defaultManifest(name: string): AgentManifest {
  const model = process.env.PIBOT_DEFAULT_MODEL || undefined;
  return {
    name,
    description: "A pibot agent",
    model,
    heartbeat: {
      enabled: true,
      interval: "45m",
      model: "same",
      quietHours: { from: "23:00", to: "08:00" },
    },
  };
}
