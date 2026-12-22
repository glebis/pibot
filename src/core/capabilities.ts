import * as fs from "node:fs";
import * as path from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { agentCommsPlugin, type CommsHooks } from "../plugins/agent-comms-plugin.js";
import { telegramSendPlugin, type TelegramSendHooks } from "../plugins/telegram-send-plugin.js";
import { resourcePreflight } from "./preflight.js";
import { avatarPlugin } from "../plugins/avatar-plugin.js";
import { attendPlugin, ATTEND_CLI } from "../plugins/attend-plugin.js";
import { calendarPlugin } from "../plugins/calendar-plugin.js";
import { codexReportPlugin } from "../plugins/codex-report-plugin.js";
import { delegateCommand, delegatePlugin, DELEGATE_CLIS } from "../plugins/delegate-plugin.js";
import { devToolsPlugin } from "../plugins/dev-tools-plugin.js";
import { docsPlugin } from "../plugins/docs-plugin.js";
import { execPlugin, DEFAULT_EXEC_ALLOWLIST } from "../plugins/exec-plugin.js";
import { socialUploadAllowlist } from "../plugins/social-upload.js";
import { herdrPlugin } from "../plugins/herdr-plugin.js";
import { workroomPlugin } from "../plugins/workroom-plugin.js";
import { acpPlugin } from "../plugins/acp-plugin.js";
import { installedAcpAgents } from "../acp/client.js";
import { gmailPlugin } from "../plugins/gmail-plugin.js";
import { knowledgePlugin } from "../plugins/knowledge-plugin.js";
import { linearPlugin } from "../plugins/linear-plugin.js";
import { memoryPlugin } from "../plugins/memory-plugin.js";
import { questionPlugin } from "../plugins/question-plugin.js";
import { draftReviewPlugin } from "../plugins/draft-review-plugin.js";
import { schedulerPlugin } from "../plugins/scheduler-plugin.js";
import { tasksPlugin } from "../plugins/tasks-plugin.js";
import type { TaskLedger } from "../durable/task-ledger.js";
import { skillManagePlugin } from "../plugins/skill-manage-plugin.js";
import { vaultPlugin } from "../plugins/vault-plugin.js";
import { speechPlugin } from "../plugins/speech-plugin.js";
import { dictionaryPlugin } from "../plugins/dictionary-plugin.js";
import { resolveResponderDb, tgResponderPlugin } from "../plugins/tg-responder-plugin.js";
import { DEV_AGENT_ID, DEV_TOOLS, WORKSHOP_TOOLS, readDevRemoteConfig } from "./dev-agent.js";
import type { QuestionAnswer, QuestionSpec } from "./questions.js";
import type { Scheduler } from "./scheduler.js";
import type { AgentManifest, ChatRef } from "./types.js";
import type { AvatarArtifactStore, AvatarProviderRegistry } from "./avatar.js";
import type { SpeechArtifactStore, SpeechKind, SpeechProviderRegistry } from "./speech.js";
import type { CommitmentPluginEngine } from "../plugins/commitment-plugin.js";
import { commitmentPlugin } from "../plugins/commitment-plugin.js";
import { researchIntakePlugin } from "../plugins/research-intake-plugin.js";
import { digestPlugin } from "../plugins/digest-plugin.js";
import { MAX_SLICES_PER_MESSAGE, PACKET_FILE, WEEKLY_REVIEW_DIR, weeklyReviewPlugin } from "../plugins/weekly-review-plugin.js";
import { linkTriageConfig, linkTriagePlugin } from "../plugins/link-triage-plugin.js";
import { EventLog } from "./events.js";
import type { IntakeStore } from "./research-intake.js";
import { LONG_AUDIO_RULE } from "./transcription-policy.js";
import { KNOWER_SAVED_RETRIEVAL_POLICY } from "./saved-retrieval-policy.js";

export interface CapabilityAgent { id: string; dir: string; manifest: AgentManifest }
/**
 * The owner-question hook a session receives. It is callable and may also carry `answerFor`, the
 * durable answer lookup by questionKey. Keeping the reader ON the hook (rather than as another
 * positional argument) leaves the many existing `getOrCreateSession` call shapes — and the
 * "spoken styler is last" invariant the voice tests rely on — untouched (bd pibot-47lc).
 */
export interface OwnerAsk {
  (spec: QuestionSpec): Promise<QuestionAnswer | null>;
  answerFor?: (questionKey: string) => QuestionAnswer | undefined;
  /** Whether a logical question was ever presented (has a durable record, any status). Used by the
   *  draft-review route to refuse a SECOND corrected re-presentation even when the first was left
   *  unanswered (bd pibot-47lc review finding 5). */
  wasAsked?: (questionKey: string) => boolean;
}

export interface CapabilityContext {
  agent: CapabilityAgent;
  workspace: string;
  vaultDir: string;
  scheduler: Scheduler;
  chat: ChatRef;
  /** The chat of the ORIGINAL invoking owner for a delegated turn (bd pibot-0xpf.5). Delivery-bearing
   *  capabilities (tasks, agent-comms, speech) must target THIS chat, not the transport-bound chat of
   *  the executor, so a sibling's own primary bot chat can never silently replace the requested
   *  destination. Absent for a normal owner turn, where `chat` already is the invoking chat. */
  deliveryChat?: ChatRef;
  /** shared docs site source root (read-only course content for participant-facing agents) */
  docsDir?: string;
  /** owner's Codex activity-report root (read-only; ~/Documents/Codex default) */
  codexReportsDir?: string;
  ask?: OwnerAsk;
  /** Durable answer lookup by questionKey (QuestionBus.answerFor). Lets the draft-review route
   *  prove a prior revision was reported unreadable before allowing ONE corrected re-presentation
   *  (bd pibot-47lc). Normally carried on `ask.answerFor`; a standalone field is also honoured.
   *  Absent = the corrected path fails closed. */
  answerFor?: (questionKey: string) => QuestionAnswer | undefined;
  comms?: CommsHooks;
  /** host-injected send hook for bot-identity Telegram sends */
  telegramSend?: TelegramSendHooks;
  avatar?: {
    providers: AvatarProviderRegistry;
    store: AvatarArtifactStore;
    applyProfilePhoto: (transport: string, filePath: string) => Promise<void>;
  };
  speech?: {
    providers: SpeechProviderRegistry;
    store: SpeechArtifactStore;
    send: (transport: string, chatId: string, kind: SpeechKind, filePath: string, caption?: string) => Promise<void>;
    /** native round video note (Bot API sendVideoNote) — externally produced MP4 */
    sendVideoNote?: (transport: string, chatId: string, filePath: string) => Promise<void | import("../core/types.js").DeliveryReceipt>;
  };
  /** global STT custom-vocabulary store (bot-wide data dir) */
  dictionary?: {
    dataDir: string;
  };
  /** weekly salience review: the bot-wide data dir holding weekly-review/current.json */
  weeklyReview?: {
    dataDir: string;
  };
  /** measurable commitment loop (proactive pilot) — present when the engine is wired */
  commitments?: CommitmentPluginEngine;
  /** durable research-intake sessions (wizard persistence) */
  intake?: IntakeStore;
  /** durable background-task ledger (pi-durable); absent when not wired */
  tasks?: TaskLedger;
  /** host STT enablement for route diagnosis (bd pibot-hn90); metadata only */
  stt?: { hostProviderIds: readonly string[]; groqCredentialPresent: boolean };
}

export type { CommitmentPluginEngine };
export interface CapabilityDefinition {
  id: string;
  defaultEnabled: boolean;
  tools: readonly string[];
  prompt?: string;
  available?: (ctx: CapabilityContext) => boolean;
  create: (ctx: CapabilityContext) => InlineExtension;
}

export interface ResolvedCapabilities {
  ids: string[];
  extensions: InlineExtension[];
  tools: string[];
  prompt: string;
  unavailable: string[];
}

export function executableAvailable(command: string): boolean {
  const candidates = command.includes(path.sep)
    ? [command]
    : (process.env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, command));
  return candidates.some((candidate) => {
    try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
  });
}

const installedDelegateClis = () => Object.keys(DELEGATE_CLIS).filter((cli) => {
  const command = delegateCommand(cli);
  return command !== undefined && executableAvailable(command);
});

const confirmMutation = (ctx: CapabilityContext) => async (description: string): Promise<boolean> => {
  if (!ctx.ask) return false;
  const answer = await ctx.ask({ text: description, options: ["Confirm", "Cancel"], approveOption: "Confirm", timeoutMs: 5 * 60_000, kind: "approval" });
  return answer?.index === 0 && !answer.timedOut && !answer.replaced;
};

export const CAPABILITY_REGISTRY: readonly CapabilityDefinition[] = [
  {
    id: "link-triage", defaultEnabled: false, tools: ["link_triage_shadow"],
    prompt: "link_triage_shadow evaluates a saved scraper material against the owner's configured focus in shadow mode. Call it only after saving a source under your own materials directory. Its recommendation is advisory: do not route, save, discard, fetch more, or message another agent because of the result. Follow the owner's Firecrawl-only policy for article scraping.",
    available: (ctx) => ctx.agent.id === "scraper" && linkTriageConfig().enabled,
    create: (ctx) => {
      const events = new EventLog(path.dirname(ctx.agent.dir));
      return linkTriagePlugin({ agentDir: ctx.agent.dir, log: (summary) => events.log(ctx.agent.id, "system", summary) });
    },
  },
  {
    id: "speech", defaultEnabled: false, tools: ["speech_generate", "speech_send"],
    prompt: "speech_generate creates a private local voice/audio artifact and never sends it. speech_send sends that selected artifact only to this invoking Telegram chat. Use both only when the owner explicitly asks for speech. Never use speech from heartbeat, schedules, replay, or automatic reply conversion.",
    available: (ctx) => Boolean(ctx.speech && ctx.chat.transport.startsWith("telegram") && ctx.speech.providers.list().some((provider) => provider.configured)),
    create: (ctx) => speechPlugin({
      agentId: ctx.agent.id,
      transport: (ctx.deliveryChat ?? ctx.chat).transport,
      chatId: (ctx.deliveryChat ?? ctx.chat).chatId,
      providers: ctx.speech!.providers,
      store: ctx.speech!.store,
      send: ctx.speech!.send,
      sendVideoNote: ctx.speech!.sendVideoNote,
    }),
  },
  {
    id: "avatar", defaultEnabled: false, tools: ["avatar_generate", "avatar_apply"],
    prompt: "avatar_generate creates a selected bot avatar but never applies it. avatar_apply changes only this Telegram bot's profile photo and always requires explicit owner confirmation.",
    available: (ctx) => Boolean(ctx.avatar && ctx.chat.transport.startsWith("telegram")),
    create: (ctx) => avatarPlugin({
      agentId: ctx.agent.id,
      transport: ctx.chat.transport,
      providers: ctx.avatar!.providers,
      store: ctx.avatar!.store,
      confirm: confirmMutation(ctx),
      applyProfilePhoto: ctx.avatar!.applyProfilePhoto,
    }),
  },
  {
    id: "dictionary", defaultEnabled: true, tools: ["dictionary_add", "dictionary_list", "dictionary_remove"],
    prompt: "dictionary_add/dictionary_list/dictionary_remove manage bot-wide custom transcription vocabulary. When a voice transcript mishears a recurring name or term, offer (or, with the owner's go-ahead, make) an entry: from = misheard form, to = canonical spelling.",
    available: (ctx) => Boolean(ctx.dictionary),
    create: (ctx) => dictionaryPlugin({ dataDir: ctx.dictionary!.dataDir }),
  },
  {
    id: "scheduler", defaultEnabled: true,
    tools: ["schedule_create", "schedule_list", "schedule_cancel", "schedule_resume", "snooze", "promise_make", "promise_keep"],
    prompt: "REMINDERS ARE NEVER DISCUSSIONS: when the owner asks for a reminder, call schedule_create immediately with exactly what they said, then confirm in one line—do not look up context, reinterpret, or ask for confirmation. schedule_list, schedule_cancel, schedule_resume, snooze, promise_make and promise_keep manage commitments; recurring items must be at least 15 minutes apart and each agent may have at most 20 active items. A repeatedly failing item pauses automatically; explain the last error and use schedule_resume only after the delivery problem is fixed. Important items still fire through snooze. `when` accepts forms like `in 20m`, `tomorrow 9am`, `daily at 08:00`, `every 2h`, or `friday 18:00`; kind is reminder, task, note, subject, or custom; `delivery: direct` sends a host ping and `delivery: agent` wakes the agent to compose it; reserve `wake: important` for hard commitments.",
    create: (ctx) => schedulerPlugin({ scheduler: ctx.scheduler, agentId: ctx.agent.id, chat: ctx.chat, getQuietHours: () => ctx.agent.manifest.heartbeat?.quietHours }),
  },
  {
    id: "tasks", defaultEnabled: true,
    tools: ["start_task", "task_status", "list_tasks", "cancel_task"],
    prompt: `start_task hands longer work (research, drafting, multi-step tool work) to a durable background run of you that survives restarts and posts its result to this chat; give it self-contained instructions. For heavier work pass timeoutMinutes (default 30, max 480): downloading + transcribing long media with yt-dlp needs ~90 minutes for a two-hour talk; fetch video audio with yt-dlp by default instead of relying on caption APIs (they rate-limit with 429s). When the owner asks how a task is going or what came back, use list_tasks / task_status rather than guessing. cancel_task stops one. In a voice conversation, prefer start_task over long work inside the turn, and say the result will arrive in the chat. LONG AUDIO (owner instruction, bd pibot-0xpf.4): ${LONG_AUDIO_RULE}. When a task will transcribe audio, declare its duration with audioDurationSec (or audioDurationUnknown) so this rule is written into the task contract and cannot be substituted inside the background run. When a task depends on a downloaded or non-reproducible private input (audio/video/PDF), pass inputLocations with its absolute path: retention cleanup must NOT delete a pending task's input, and task_status reports any input that went missing instead of still presenting it as available (bd pibot-7bo).`,
    // never inside agent-only sessions (a task's own run, agent-to-agent): no tasks spawning tasks
    available: (ctx) => Boolean(ctx.tasks) && ctx.chat.transport !== "agent",
    create: (ctx) => tasksPlugin({
      ledger: ctx.tasks!,
      agentId: ctx.agent.id,
      chat: ctx.deliveryChat ?? ctx.chat,
      preflight: ctx.dictionary ? resourcePreflight(ctx.dictionary.dataDir) : undefined,
      transcription: {
        policy: { providers: ctx.agent.manifest.speech?.sttProviders, allowExternal: ctx.agent.manifest.speech?.allowExternalStt === true },
        ...(ctx.stt ? { hostProviders: ctx.stt.hostProviderIds, groqCredentialPresent: ctx.stt.groqCredentialPresent } : {}),
      },
    }),
  },
  {
    id: "commitments", defaultEnabled: true,
    tools: ["commitment_capture", "commitment_list", "commitment_cancel"],
    prompt: "commitment_capture proposes a measurable follow-through item when the owner states a concrete deliverable with a time bound — the owner confirms it via a card before tracking starts. commitment_list and commitment_cancel manage tracked items.",
    available: (ctx) => Boolean(ctx.commitments && ctx.agent.manifest.proactive?.pilot),
    create: (ctx) => commitmentPlugin({ agentId: ctx.agent.id, chat: ctx.chat, engine: ctx.commitments! }),
  },
  {
    id: "research-intake", defaultEnabled: true, tools: ["research_intake_run"],
    prompt: "research_intake_run runs a 3–5 question intake flow in the owner's chat with inline progress, skip/exit, and persisted analytics. Use it for structured research intake instead of asking questions one by one in prose.",
    available: (ctx) => Boolean(ctx.intake && ctx.ask),
    create: (ctx) => researchIntakePlugin({ agentId: ctx.agent.id, chat: ctx.chat, ask: ctx.ask!, store: ctx.intake! }),
  },
  {
    id: "digest", defaultEnabled: false, tools: ["digest_verdict", "digest_late_result", "digest_scope_check"],
    prompt: "digest_verdict decides the daily research-digest verdict from what actually happened to each subject's search, and returns the exact wording to report; digest_late_result folds a late completion into the verdict already reported without searching anything again; digest_scope_check says whether a research scope question still needs the owner or whether the scope is blocked. THIN means every subject was searched and nothing qualified — a search that is still running, is waiting on the owner, was deferred, or failed is PARTIAL/UNAVAILABLE and must never be reported as a thin day. Call digest_verdict right before reporting a digest, with one entry per active subject, and pass the scheduled occurrence's contract (workflowId, scope, exclusions, cutoffAt, timeZone) so the authorized scope, exclusions and cutoff survive a timeout or a late reply; call digest_late_result when a digest search answers after you already reported, with the SAME contract; call digest_scope_check before asking the owner to confirm a scope the schedule already authorizes. A subject the owner explicitly excluded is forbidden for that occurrence: stop before searching it and never describe it as authorized.",
    create: (ctx) => digestPlugin({ agentId: ctx.agent.id, agentDir: ctx.agent.dir }),
  },
  {
    id: "weekly-review", defaultEnabled: false, tools: ["weekly_slice_today", "weekly_answer_record"],
    prompt: `weekly_slice_today returns the owner's weekly salience review for today — the facts-only packet built once a week by a MacBook job — plus at most one earlier unanswered slice of the same week, never more than ${MAX_SLICES_PER_MESSAGE} slices in one message. weekly_answer_record logs the owner's answer for one slice; it is idempotent per (week, day) and never applies a decision. Workflow when a scheduled weekly-review turn fires: call weekly_slice_today ONCE; if it says "none" (weekend, stale packet, already answered, or no slice) stay completely silent — do not compose a message. Otherwise render the returned slice(s): at most 8 fact lines each plus the slice's question, then ask through ask_user with the slice's options plus "skip"; free-text answers are allowed. Record each answer with weekly_answer_record using the slice's weekday. Send at most one weekly-review message per day. Never apply decisions here (no archiving, trail moves, focus edits) — you only ask and log.`,
    available: (ctx) => Boolean(ctx.weeklyReview && fs.existsSync(path.join(ctx.weeklyReview.dataDir, WEEKLY_REVIEW_DIR, PACKET_FILE))),
    create: (ctx) => weeklyReviewPlugin({ dataDir: ctx.weeklyReview!.dataDir }),
  },
  {
    id: "memory", defaultEnabled: true, tools: ["memory_save", "memory_recall"],
    prompt: "memory_save and memory_recall manage durable notes owned by this agent; it may also write directly inside its own memory directory.",
    create: (ctx) => memoryPlugin({ agentDir: ctx.agent.dir }),
  },
  {
    id: "calendar-read", defaultEnabled: true, tools: ["calendar_today"],
    prompt: "calendar_today provides read-only calendar context.", create: (ctx) => calendarPlugin(confirmMutation(ctx)),
  },
  {
    id: "calendar-write", defaultEnabled: false,
    tools: ["calendar_create_event", "calendar_delete_event", "calendar_move_event"],
    prompt: "calendar_create_event, calendar_delete_event and calendar_move_event require owner confirmation before changing the calendar.", create: (ctx) => calendarPlugin(confirmMutation(ctx)),
  },
  {
    id: "gmail-read", defaultEnabled: false, tools: ["gmail_list", "gmail_read"],
    prompt: "gmail_list and gmail_read provide read-only email access.", create: () => gmailPlugin(),
  },
  {
    id: "linear", defaultEnabled: false, tools: ["linear_list", "linear_create", "linear_update"],
    prompt: "linear_list reads Linear; linear_create and linear_update require owner confirmation.", create: (ctx) => linearPlugin(confirmMutation(ctx)),
  },
  {
    id: "skills", defaultEnabled: true, tools: ["skill_save", "skill_patch", "skill_list"],
    prompt: "skill_save and skill_patch only PROPOSE changes to this agent's own reusable skills: they are staged for owner review and become active only after the owner promotes them in the dashboard (Review changes). Never claim a skill is active or saved live. skill_list shows live skills and staged proposals.",
    create: (ctx) => skillManagePlugin({ agentDir: ctx.agent.dir, agentId: ctx.agent.id }),
  },
  {
    id: "knowledge", defaultEnabled: false, tools: ["knowledge_share", "knowledge_read"],
    prompt: "knowledge_share contributes a durable fact to shared knowledge; knowledge_read reads that shared layer.",
    create: (ctx) => knowledgePlugin({ sharedFile: path.join(ctx.vaultDir, "pibot", "SHARED-FINDINGS.md"), agentId: ctx.agent.id }),
  },
  {
    id: "vault-file", defaultEnabled: false, tools: ["vault_search", "vault_read", "vault_stat", "vault_write", "vault_log_append"],
    prompt: "Use vault_search to discover filenames and note content before guessing paths or asking the owner for title hints. Search reads live files; incomplete coverage is not evidence of absence, so narrow the search scope. vault_read reads files strictly inside the owner's Obsidian vault — the ground truth for personal context. vault_stat reports size, mtime and sha256 without returning content. Read freely; write only with owner intent or when following an established vault convention (e.g. Sources/ and Daily notes — match the existing note format exactly). For routine additions to an existing note (e.g. a Daily log line) use vault_log_append: it edits only the named section, skips duplicate entries, refuses a stale version, and never rewrites a file it could not read completely. vault_write creates a new note or deliberately replaces an existing one; replacement requires replace:true plus the expectedSha256 from vault_stat (a truncated vault_read has no hash and must never become a full replacement). A matching hash only proves the file has not changed since you read it; it is not authorization to write. Resolved paths must stay inside the vault; nothing outside it is accessible.",
    available: (ctx) => fs.existsSync(ctx.vaultDir),
    create: (ctx) => vaultPlugin({ vaultDir: ctx.vaultDir, emptySearchPages: ctx.agent.id === "knower" ? 6 : 1 }),
  },
  {
    id: "docs-file", defaultEnabled: false, tools: ["docs_read", "docs_list"],
    prompt: "docs_read and docs_list read files strictly inside the shared docs site source (course content: schedule, meetings, materials, library). Read-only — never modify these files; they are shared with course participants. Check the docs before answering factual questions about the course; never invent dates, links, or prices.",
    available: (ctx) => Boolean(ctx.docsDir && fs.existsSync(ctx.docsDir)),
    create: (ctx) => docsPlugin({ docsDir: ctx.docsDir!, publicOnly: ctx.agent.id === "lab" }),
  },
  {
    id: "codex-reports", defaultEnabled: false, tools: ["codex_report_list", "codex_report_read"],
    prompt: "codex_report_list and codex_report_read surf the owner's Codex activity reports (~/Documents/Codex/<date>/…) — weekly activity and screen-time data. READ-ONLY: there is no write tool; never claim directory or file changes. Codex regenerates these files, so always list before reading and never cache paths across days.",
    available: (ctx) => Boolean(ctx.codexReportsDir && fs.existsSync(ctx.codexReportsDir)),
    create: (ctx) => codexReportPlugin({ reportsDir: ctx.codexReportsDir! }),
  },
  {
    id: "agent-comms", defaultEnabled: true, tools: ["agent_message", "agent_ask", "agent_list", "handoff"],
    prompt: "agent_message (fire-and-forget), agent_ask (blocking), and agent_list coordinate with sibling agents; handoff packages a distilled task brief from the recent conversation and moves the chat to the target agent when it allows rebinding. Messages prefixed `[agent-message from ...]` come from a sibling and should receive a natural reply.",
    available: (ctx) => Boolean(ctx.comms), create: (ctx) => agentCommsPlugin({ agentId: ctx.agent.id, chat: ctx.deliveryChat ?? ctx.chat, ...ctx.comms! }),
  },
  {
    id: "questions", defaultEnabled: true, tools: ["ask_user"],
    prompt: "ask_user renders 2–6 choices as tappable buttons or 7–10 as a poll and returns the owner's answer; include an `unsure` option when the owner may not know.",
    available: (ctx) => Boolean(ctx.ask), create: (ctx) => questionPlugin({ chat: ctx.chat, ask: ctx.ask! }),
  },
  {
    id: "draft-review", defaultEnabled: false, tools: ["draft_review"],
    prompt: [
      "Use draft_review — NOT ask_user and NOT a plain-text question — whenever the owner asks for a verdict on one specific draft, or whether to publish / send / post it. That is the same intent even when the message is short (e.g. \"…— вердикт?\" or \"publish post107?\"): present the draft through draft_review with its complete current body and let the buttons carry the verdict. Ordinary topic or option questions still use ask_user.",
      "draft_review asks the owner to approve ONE exact draft before an explicit action (publish, send, post).",
      "Always pass the COMPLETE draft text as `body` — that exact text is what the owner reads and approves. A reference is supplementary provenance only (an http(s) URL the owner can open); a local file path, a chat message id, a raw message number, or an API receipt is NOT a readable review copy and is refused before any verdict is asked. The text must fit one readable message — shorten it rather than hiding the rest behind a reference.",
      "Approval counts ONLY when the owner taps the exact approving option; a typed reply (even a yes-like word or a number), a timeout, or a free-text reply is feedback, not consent.",
      "If the owner says they cannot see the draft, do not ask for publication again: re-present the SAME revision once with corrected:true and a readable body, then wait. A changed draft is a new revision and needs a fresh review.",
    ].join(" "),
    available: (ctx) => Boolean(ctx.ask),
    create: (ctx) => draftReviewPlugin({
      agentId: ctx.agent.id,
      chat: ctx.chat,
      ...(ctx.deliveryChat ? { deliveryChat: ctx.deliveryChat } : {}),
      ask: ctx.ask!,
      ...(ctx.answerFor ?? ctx.ask?.answerFor ? { readOwnerAnswer: ctx.answerFor ?? ctx.ask!.answerFor } : {}),
      ...(ctx.ask?.wasAsked ? { wasAsked: ctx.ask.wasAsked } : {}),
    }),
  },
  {
    id: "telegram-send", defaultEnabled: false, tools: ["telegram_send", "telegram_chats"],
    prompt: "telegram_send posts a message as this agent's own bot — to the current chat by default, or an explicit transport:chatId target the bot can reach (its owner's chats, groups/channels where the bot is a member). telegram_chats lists reachable chats. Use for deliberate cross-posts; normal conversation goes through your regular replies. Sends to shared transports carry a sender prefix.",
    available: (ctx) => Boolean(ctx.telegramSend) && ctx.chat.transport.startsWith("telegram"),
    create: (ctx) => telegramSendPlugin({ agentId: ctx.agent.id, chat: ctx.chat, hooks: ctx.telegramSend! }),
  },
  {
    id: "attend", defaultEnabled: false, tools: ["attend_enqueue", "attend_list", "attend_mark"],
    prompt: "attend_enqueue, attend_list and attend_mark manage the owner's adaptive attention queue, whose surfacing policy limits interruptions to at most one per day during active hours.",
    available: () => executableAvailable(ATTEND_CLI), create: () => attendPlugin({ cliPath: ATTEND_CLI }),
  },
  {
    id: "telegram-responder", defaultEnabled: false, tools: ["inbox_pending", "followups_open", "draft_reply"],
    prompt: "inbox_pending and followups_open read the Telegram responder queue; draft_reply creates a draft for owner approval and never sends directly.",
    available: () => executableAvailable("sqlite3") && fs.existsSync(resolveResponderDb()), create: () => tgResponderPlugin(),
  },
  {
    id: "delegate", defaultEnabled: false, tools: ["delegate_cli"],
    prompt: "delegate_cli runs a selected local coding CLI with its own permissions; give it a self-contained task.",
    available: () => installedDelegateClis().length > 0,
    create: (ctx) => delegatePlugin({ allowed: installedDelegateClis(), cwd: ctx.workspace, agentId: ctx.agent.id, envPassthrough: ctx.agent.manifest.envPassthrough }),
  },
  {
    id: "exec", defaultEnabled: false, tools: ["exec_run", "publication_preflight"],
    prompt: "exec_run runs commands from this agent's vetted exec allowlist: pass argv (array of strings, command first). NO shell — no pipes, redirections or substitutions; binaries are resolved and pinned, denied arguments (e.g. yt-dlp --exec, osascript -e) are refused, output is truncated and runs are time-capped. Use it for the vetted tooling (yt-dlp, whisperkit-cli, the youtube-transcript skill script, afplay, osascript wrappers); anything else is refused. Before promising or dispatching a native-video publication, call publication_preflight: it reads this agent's REAL allowlist and returns one precise blocker when upload is not available. Downloaded media and chat delivery are not publication; a missing upload capability is a local permission boundary, not a reason to request desktop-wide access.",
    create: (ctx) => execPlugin({ workspace: ctx.workspace, agentDir: ctx.agent.dir, envPassthrough: ctx.agent.manifest.envPassthrough, allowlist: socialUploadAllowlist(ctx.agent.id, ctx.agent.dir, DEFAULT_EXEC_ALLOWLIST) }),
  },
  {
    id: "workroom", defaultEnabled: false, tools: ["workroom_vaults", "workroom_help", "workroom_run"],
    prompt: "workroom_vaults, workroom_help and workroom_run operate the owner's Workroom vaults through each vault's installed Workroom CLI: status, health checks, upkeep, connecting a vault and publishing a static site. Reads and previews run at once; writes, publishing online and recording a review ask the owner first, so say what you are about to ask before you run it. Publishing is always prepare → the owner inspects the local site → review of that exact id and digest → deploy. A deploy with an unknown outcome is never rerun: report it and let the owner check the provider. Secrets and remote serving are the owner's to run.",
    create: (ctx) => workroomPlugin({ vaults: ctx.agent.manifest.workroom?.vaults, confirm: confirmMutation(ctx), envPassthrough: ctx.agent.manifest.envPassthrough }),
  },
  {
    id: "herdr", defaultEnabled: false, tools: ["herdr_dispatch", "herdr_read", "herdr_wait"],
    prompt: "herdr_dispatch spawns a subagent (claude/codex/pi/opencode) in a new tab of the owner's herdr terminal; the brief must be fully self-contained (absolute paths, do-not-touch constraints, output location) and must never contain secrets. herdr_read and herdr_wait observe a dispatched pane. Spawned subagents run with their own permissions in the owner's visible herdr UI.",
    available: () => executableAvailable("herdr"),
    create: () => herdrPlugin(),
  },
  {
    id: "acp", defaultEnabled: false, tools: ["acp_run"],
    prompt: "acp_run hands one self-contained coding task to an external Agent Client Protocol agent (Command Code, launched as `cmd acp`): it opens a fresh session in your workspace, streams that agent's tool calls, and returns its final answer. Give it absolute paths and a clear deliverable; the ACP agent works with its own model access and permissions.",
    available: () => installedAcpAgents().length > 0,
    create: (ctx) => acpPlugin({ allowed: installedAcpAgents(), workspace: ctx.workspace, agentId: ctx.agent.id, envPassthrough: ctx.agent.manifest.envPassthrough }),
  },
  {
    id: "developer", defaultEnabled: false, tools: DEV_TOOLS,
    prompt: "dev_test validates the host and dev_stage records a checkpoint only after validation passes — prefer it over raw git for landing changes.",
    available: (ctx) => ctx.agent.id === DEV_AGENT_ID,
    create: (ctx) => devToolsPlugin({ repoRoot: ctx.workspace, agentDir: ctx.agent.dir }),
  },
  {
    id: "remote-workshop", defaultEnabled: false, tools: WORKSHOP_TOOLS,
    prompt: "The disposable Linux workshop (ssh oracle-pibot) is shared compute: your isolated workspace is ~/agents/<your-id> — keep everything inside it; it holds nothing valuable and is rebuildable, never store secrets there. remote_sync mirrors your local source there, remote_test runs typecheck + the full suite on ARM64 Linux (call before claiming Linux parity), remote_exec runs anything else. The visual desktop on the box belongs to the owner — work over SSH, never drive pixels.",
    available: () => readDevRemoteConfig() !== undefined,
    create: (ctx) => devToolsPlugin({ repoRoot: ctx.workspace, agentDir: ctx.agent.dir, remote: { ...readDevRemoteConfig()!, dir: `~/agents/${ctx.agent.id}` } }),
  },
] as const;

export function capabilityIdsForTools(tools: readonly string[], registry: readonly CapabilityDefinition[] = CAPABILITY_REGISTRY): string[] {
  const selected = new Set(tools);
  return registry.filter((capability) => capability.tools.some((tool) => selected.has(tool))).map((capability) => capability.id);
}

export function resolveCapabilities(ctx: CapabilityContext, registry: readonly CapabilityDefinition[] = CAPABILITY_REGISTRY, selectedIds?: readonly string[]): ResolvedCapabilities {
  const wanted = selectedIds ? [...selectedIds] : registry.filter((entry) => entry.defaultEnabled).map((entry) => entry.id);
  // background tasks belong with scheduling: agents that pick the scheduler get them too
  if (wanted.includes("scheduler") && !wanted.includes("tasks")) wanted.push("tasks");
  if (ctx.agent.id === DEV_AGENT_ID) {
    if (!wanted.includes("developer")) wanted.push("developer");
    if (!wanted.includes("remote-workshop")) wanted.push("remote-workshop");
  }
  const known = new Map(registry.map((entry) => [entry.id, entry]));
  const unknown = wanted.find((id) => !known.has(id));
  if (unknown) throw new Error(`Unknown capability "${unknown}"`);
  const enabled: CapabilityDefinition[] = [];
  const unavailable: string[] = [];
  for (const id of [...new Set(wanted)]) {
    const entry = known.get(id)!;
    if (entry.available && !entry.available(ctx)) unavailable.push(id); else enabled.push(entry);
  }
  const extensions = enabled.map((entry) => entry.create(ctx)).filter((extension, index, all) => all.findIndex((item) => item.name === extension.name) === index);
  return {
    ids: enabled.map((entry) => entry.id), extensions,
    tools: [...new Set(enabled.flatMap((entry) => [...entry.tools]))],
    prompt: [
      ...enabled.flatMap((entry) => entry.prompt ? [`- ${entry.prompt}`] : []),
      ...(ctx.agent.id === "knower" && enabled.some(entry => entry.id === "vault-file") ? [KNOWER_SAVED_RETRIEVAL_POLICY] : []),
    ].join("\n"), unavailable,
  };
}
