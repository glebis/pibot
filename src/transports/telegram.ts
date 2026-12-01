import { captureBeforePollingCursor, type DurableTelegramIngress } from '../coordinator/telegram-ingress.js';
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Bot, InputFile, type Context } from "grammy";
import type { InlineKeyboardButton } from "grammy/types";
import type { Card, DeliveryReceipt, IncomingMedia, PushOptions, ReplyContext, Transport } from "../core/types.js";
import { truncate } from "../core/util.js";
import { extractWidgetQuery } from "../core/widgets.js";
import { uploadMetadata, probeVideoGeometry, type MediaProbe } from "../core/media-geometry.js";
import { DeliveryLedger, type DeliveryRow } from "../core/delivery-ledger.js";

const TG_LIMIT = 4000;
/** Bot API 10.1 rich-message text cap (32k UTF-8 chars). */
const RICH_TEXT_LIMIT = 32_000;
const DUPLICATE_WINDOW_MS = 30_000;
const MIN_CHAT_SEND_GAP_MS = 1_000;
/** Hard ceiling per Telegram API call — a hung request must never wedge a chat's outbox forever. */
const DEFAULT_SEND_TIMEOUT_MS = 30_000;
/** Third argument of Bot API sendMessage (reply_markup, reply_parameters, parse_mode…). */
type SendMessageExtra = Parameters<Bot["api"]["sendMessage"]>[2];
function sendTimeoutMs(): number {
  return Math.max(250, Number(process.env.PIBOT_TG_SEND_TIMEOUT_MS) || DEFAULT_SEND_TIMEOUT_MS);
}

/**
 * Delay (ms) before each getManagedBotToken retry. Monotonic, ~4.75 min total:
 * Telegram's managed-bot user records propagate slowly enough that a patient
 * fetch succeeds where a short retry loop silently fails.
 */
export const MANAGED_BOT_TOKEN_BACKOFF_MS = [2_000, 8_000, 20_000, 45_000, 90_000, 120_000];

export function telegramRetryAfterMs(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const value = error as { error_code?: unknown; parameters?: { retry_after?: unknown } };
  if (value.error_code !== 429 || typeof value.parameters?.retry_after !== "number") return null;
  return Math.max(0, Math.min(60_000, value.parameters.retry_after * 1000));
}

/**
 * Last-line duplicate backstop for call sites that cannot carry a durable row
 * (media sends, edit paths). The PUSH path now uses the durable `DeliveryLedger`
 * directly (bd pibot-qy88); this class is kept for the narrow cases where a short
 * in-process window is genuinely all that is wanted.
 */
export class TelegramDuplicateGuard {
  private recent = new Map<string, number>();

  constructor(private readonly windowMs = DUPLICATE_WINDOW_MS, private readonly maxEntries = 512) {}

  shouldSend(chatId: string, payload: string, now = Date.now()): boolean {
    for (const [key, sentAt] of this.recent) {
      if (now - sentAt > this.windowMs) this.recent.delete(key);
    }
    const key = `${chatId}\u0000${payload}`;
    const sentAt = this.recent.get(key);
    return sentAt === undefined || now - sentAt > this.windowMs;
  }

  markSent(chatId: string, payload: string, now = Date.now()): void {
    const key = `${chatId}\u0000${payload}`;
    this.recent.delete(key);
    this.recent.set(key, now);
    while (this.recent.size > this.maxEntries) {
      const oldest = this.recent.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
  }
}

function messageIdOf(sent: unknown): number | undefined {
  const m = sent as { message_id?: unknown } | undefined;
  return typeof m?.message_id === "number" ? m.message_id : undefined;
}

/**
 * A refusal that will not become a success by retrying: 4xx other than 429
 * (chat not found, bot blocked, bad markup after the parse-mode safety net).
 * Recorded as `failed` so boot reports it instead of resending forever.
 * Anything else (timeout, 5xx, connection reset) stays ambiguous.
 */
function isDefinitiveSendRefusal(error: unknown): boolean {
  const code = (error as { error_code?: unknown } | undefined)?.error_code;
  return typeof code === "number" && code >= 400 && code < 500 && code !== 429;
}

function errorText(error: unknown): string {
  const e = error as { description?: unknown; message?: unknown } | undefined;
  const text = typeof e?.description === "string" ? e.description : typeof e?.message === "string" ? e.message : String(error);
  return text.slice(0, 300);
}

/** The chat a returned Bot API message actually landed in — the truth a receipt must attest. */
function chatIdOfSent(sent: unknown): string | undefined {
  const id = (sent as { chat?: { id?: number | string } } | undefined)?.chat?.id;
  return id === undefined || id === null ? undefined : String(id);
}

/** The medium actually present on a returned Bot API message (fixes "assume what we asked for"). */
function mediaKindOfSent(sent: unknown): string | undefined {
  const m = sent as Record<string, unknown> | undefined;
  if (!m) return undefined;
  for (const kind of ["video_note", "video", "animation", "document", "photo", "voice", "audio"]) {
    if (m[kind] !== undefined && m[kind] !== null) return kind;
  }
  return undefined;
}

/** The sender identity on a returned Bot API message — the account that ACTUALLY sent it. */
function fromIdentityOfSent(sent: unknown): string | undefined {
  const from = (sent as { from?: { id?: number | string; username?: string } } | undefined)?.from;
  if (!from) return undefined;
  if (from.username) return `@${from.username}`;
  return from.id === undefined || from.id === null ? undefined : String(from.id);
}

/** Delivery receipt with the destination-aware tuple this transport can attest (bd pibot-cida):
 *  the peer it actually posted to, the bot account that sent, and — because Bot API ids are not
 *  MTProto ids — the id namespace, tagged so the two are never compared as the same message. */
export interface TelegramReceipt extends DeliveryReceipt {}

const BOT_COMMANDS = [
  { command: "call", description: "Ring my phone as this agent (confirm first)" },
  { command: "voice", description: "Talk to this agent by voice" },
  { command: "help", description: "What pibot can do" },
  { command: "status", description: "Rhythm, snooze, next item" },
  { command: "minimal", description: "Minimal voice replies: /minimal on" },
  { command: "goal", description: "Set a goal: /goal <objective>" },
  { command: "agents", description: "List your agents" },
  { command: "new", description: "Fresh session for the current agent" },
  { command: "agent", description: "Switch agent: /agent coach" },
  { command: "model", description: "Pick this agent's model" },
  { command: "newagent", description: "Create an agent: /newagent coach <persona>" },
  { command: "schedules", description: "Pending scheduled items" },
  { command: "snooze", description: "Pause the rhythm: /snooze 2h" },
  { command: "wake", description: "Resume the rhythm" },
  { command: "skills", description: "Agent's skills" },
  { command: "evolve", description: "Run a skill-evolution cycle" },
  { command: "promises", description: "Open promises" },
];

const LAB_COMMANDS = [
  { command: "start", description: "Открыть меню лаборатории" },
  { command: "menu", description: "Меню лаборатории" },
  { command: "recommendations", description: "Мои рекомендации" },
  { command: "homework", description: "Моя практика" },
  { command: "prompt", description: "Мой промпт" },
  { command: "skills", description: "Мои навыки" },
  { command: "install", description: "Установка плагина" },
  { command: "models", description: "Помощь с бесплатными и открытыми моделями" },
  { command: "subscribe", description: "Включить рекомендации после занятий" },
  { command: "unsubscribe", description: "Отключить уведомления" },
  { command: "help", description: "Помощь по лаборатории" },
];

// ACP context-manager bookkeeping must never reach user-visible rendering —
// the compression layer tags every message with <acp …>mNNNNN</acp> and folds
// replaced ranges into marker headers; both are agent-side state.
const ACP_LINE_RE = /^\s*<acp\s+[^>]*>\s*m\d+\s*<\/acp>\s*$/i;
const ACP_COMPRESSED_HEADER_RE = /^\s*(?:📦\s*)?\[Compressed conversation section[^\]]*\].*$/i; // marker header lines
const ACP_SUMMARY_RE = /^\s*(?:Summary|Distilled|Condensed)\s+(?:text|summary)\s+for\s+m\d+.*$/i; // compression-summary body lines

/** Strip ACP context-manager bookkeeping (tags + compression headers) from outgoing text. */
export function stripAcpLeak(text: string): string {
  const lines = text.split("\n").filter((line) => {
    const t = line.trim();
    return !(ACP_LINE_RE.test(t) || ACP_COMPRESSED_HEADER_RE.test(t) || ACP_SUMMARY_RE.test(t) || /^\[agent-message from /i.test(t));
  });
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Rich-message detection: constructs the classic HTML entities cannot render (tables, ATX headings).
 */
export function isRichTelegramContent(text: string): boolean {
  if (/^#{1,6} \S/m.test(text)) return true;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    // table-ish: two consecutive lines with two or more pipe characters each
    if ((lines[i].match(/\|/g) ?? []).length >= 2 && (lines[i + 1].match(/\|/g) ?? []).length >= 2) return true;
  }
  return false;
}

/**
 * Pre-connection network failures (DNS / routing / name lookup). The request
 * never reached Telegram, so a retry is SAFE — nothing was delivered the first
 * time. Ambiguous failures (connection reset mid-flight, our own send timeout)
 * are deliberately NOT retried: a duplicated reply is worse than a logged loss.
 * Sep 18: a DNS outage (getaddrinfo ENOTFOUND) silently ate replies because only
 * 429s were retried.
 */
const RETRYABLE_NETWORK_RX = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|getaddrinfo|name resolution/i;
const NETWORK_RETRY_BACKOFF_MS = [750, 2_500];

function isPreConnectionNetworkError(e: unknown): boolean {
  const err = e as { code?: string; errno?: string; error?: { code?: string; errno?: string }; message?: string };
  const probe = [err?.code, err?.errno, err?.error?.code, err?.error?.errno, err?.message].filter(Boolean).join(" ");
  return RETRYABLE_NETWORK_RX.test(probe);
}

/** Legacy/self-hosted Bot API servers (< 10.1) reject the method with HTTP 404 — everything else must surface. */
function isRichUnsupported(e: unknown): boolean {
  const err = e as { error_code?: number; message?: string };
  return err?.error_code === 404 || /method not found|method is not available/i.test(String(err?.message ?? ""));
}

/**
 * Telegram's 400 for markup WE produced (crossed/unknown tags, bad nesting).
 * Distinct from real 400s like "chat not found": our own formatting must never
 * cost the message, so this one is retryable as plain text.
 */
function isEntityParseError(e: unknown): boolean {
  const err = e as { error_code?: number; description?: string; message?: string };
  if (err?.error_code !== 400) return false;
  return /can't parse entities|can't find end tag|unsupported start tag|unmatched end tag/i.test(
    String(err?.description ?? err?.message ?? ""),
  );
}

/** Inline delimiters, longest first so `**` wins over `*`. */
const HTML_DELIMITERS = [
  { md: "**", open: "<b>", close: "</b>" },
  { md: "`", open: "<code>", close: "</code>" },
  { md: "*", open: "<i>", close: "</i>" },
];

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** escapeHtml plus `"` — for attribute values (href), where an unescaped quote ends the attribute. */
function escapeHtmlAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

/** Only http(s) is turned into an anchor; anything else in `[t](u)` stays literal text. */
const LINK_SCHEMES = ["http://", "https://"];

/**
 * Matches one `[label](url)` at `from`, or returns null (caller renders the source literally).
 * Deliberately narrow so the anchor is emitted as one atomic, always-well-formed unit:
 * same line only; label is plain text (no markup delimiters, no brackets — so links can
 * never nest or swallow a stack tag); url must be http(s) with no whitespace or quotes.
 * A non-match is harmless: the raw text falls through to escaping, and bare URLs still
 * autolink natively.
 */
function matchMarkdownLink(text: string, from: number): { label: string; url: string; end: number } | null {
  const lineEnd = text.indexOf("\n", from);
  const bound = lineEnd === -1 ? text.length : lineEnd;
  const closeBracket = text.indexOf("]", from + 1);
  if (closeBracket === -1 || closeBracket >= bound || !text.startsWith("](", closeBracket)) return null;
  const urlStart = closeBracket + 2;
  const closeParen = text.indexOf(")", urlStart);
  if (closeParen === -1 || closeParen >= bound) return null;
  const label = text.slice(from + 1, closeBracket);
  const url = text.slice(urlStart, closeParen);
  if (!label || !LINK_SCHEMES.some((scheme) => url.startsWith(scheme))) return null;
  if (/[\s"'`*[\]]/.test(url) || /[*`[\]]/.test(label)) return null;
  return { label, url, end: closeParen + 1 };
}

/** True when the delimiter at `from` has a partner later on the same line (markup never spans lines). */
function hasCloserOnLine(text: string, md: string, from: number): boolean {
  const found = text.indexOf(md, from);
  if (found === -1) return false;
  const lineEnd = text.indexOf("\n", from);
  return lineEnd === -1 || found < lineEnd;
}

/**
 * Minimal, safe markdown→HTML: `**bold**`, `*italic*`, `` `code` ``, `[text](https://url)`; everything else escaped.
 *
 * Single left-to-right pass with a tag stack. The old three sequential regex passes
 * crossed tags whenever delimiters overlapped (`` `a *b` c* `` → `<code>a <i>b</code> c</i>`),
 * and Telegram answers crossed tags with 400 "can't parse entities" — losing the whole
 * reply (Sep 18 incident). Closers always close whatever is on top of the stack and every
 * open tag is closed before its line ends, so the output can never be malformed. Openers
 * still need a partner on the same line, so `* bullet` and `2 * 3` stay literal.
 */
export function toTelegramHtml(text: string): string {
  let out = "";
  const open: Array<{ md: string; close: string }> = [];
  const closeAll = () => {
    while (open.length) out += (open.pop() as { close: string }).close;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") {
      closeAll();
      out += ch;
      continue;
    }
    if (ch === "[") {
      const link = matchMarkdownLink(text, i);
      if (link) {
        out += `<a href="${escapeHtmlAttr(link.url)}">${escapeHtml(link.label)}</a>`;
        i = link.end - 1;
        continue;
      }
      out += escapeHtml(ch);
      continue;
    }
    const token = HTML_DELIMITERS.find((d) => text.startsWith(d.md, i));
    if (!token) {
      out += escapeHtml(ch);
      continue;
    }
    i += token.md.length - 1;
    const top = open[open.length - 1];
    if (top && top.md === token.md) {
      open.pop();
      out += token.close;
    } else if (open.some((d) => d.md === token.md)) {
      out += escapeHtml(token.md); // same type already open → nesting it adds nothing
    } else if (hasCloserOnLine(text, token.md, i + 1)) {
      open.push({ md: token.md, close: token.close });
      out += token.open;
    } else {
      out += escapeHtml(token.md);
    }
  }
  closeAll();
  return out;
}

const QUOTE_MAX = 400;
const VOICE_MAX_SECONDS = 300;
const AUDIO_MAX_SECONDS = 1800;
const MEDIA_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

/**
 * Pure reply-context extraction from a raw Telegram `reply_to_message`
 * (shaped input so it's unit-testable without a live bot). Undefined when
 * the quoted message carries no text/caption worth re-anchoring to.
 */
export function replyContextFrom(
  rt: { message_id?: number; text?: string; caption?: string; from?: { id?: number; first_name?: string } } | undefined,
  selfId?: number,
): ReplyContext | undefined {
  if (!rt) return undefined;
  const quoted = (rt.text ?? rt.caption ?? "").trim();
  if (!quoted) return undefined;
  const fromSelf = selfId !== undefined && rt.from?.id === selfId;
  const sender = fromSelf ? "you" : (rt.from?.first_name?.trim() || "someone");
  return { messageId: rt.message_id ?? 0, sender, quoted: truncate(quoted, QUOTE_MAX) };
}

/** Map a media mime type to a sensible file extension (undefined if unknown). */
export function extFromMime(mime: string | undefined): string | undefined {
  const map: Record<string, string> = {
    "audio/ogg": ".ogg", "audio/opus": ".ogg", "audio/mpeg": ".mp3", "audio/mp3": ".mp3",
    "audio/mp4": ".m4a", "audio/x-m4a": ".m4a", "audio/aac": ".aac", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/flac": ".flac",
    "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "image/heic": ".heic",
    "application/pdf": ".pdf", "text/plain": ".txt", "text/markdown": ".md",
  };
  return mime ? map[mime.toLowerCase().split(";")[0].trim()] : undefined;
}

type TelegramMediaInput = {
  voice?: { file_id: string; duration: number; file_size?: number; mime_type?: string };
  audio?: { file_id: string; duration: number; file_size?: number; mime_type?: string };
  video_note?: { file_id: string; duration: number; file_size?: number };
  photo?: Array<{ file_id: string; file_size?: number }>;
  document?: { file_id: string; file_size?: number; mime_type?: string; file_name?: string };
};

export type TelegramMediaSpec =
  | { ok: true; kind: IncomingMedia["kind"]; fileId: string; durationSec?: number; mimeType?: string; fileSize?: number; extension: string }
  | { ok: false; error: string };

/** Pure Telegram media classification and pre-download bounds. Content-level
 * audio validation happens later through ffprobe. */
export function telegramMediaSpec(message: TelegramMediaInput): TelegramMediaSpec | null {
  const bounded = (fileSize: number | undefined): TelegramMediaSpec | null =>
    fileSize !== undefined && fileSize > MEDIA_MAX_BYTES ? { ok: false, error: "Media is too large (limit 20MB)." } : null;
  if (message.voice) {
    const tooLarge = bounded(message.voice.file_size); if (tooLarge) return tooLarge;
    if (message.voice.duration > VOICE_MAX_SECONDS) return { ok: false, error: `Voice note is too long (limit ${VOICE_MAX_SECONDS}s).` };
    return { ok: true, kind: "voice", fileId: message.voice.file_id, durationSec: message.voice.duration, mimeType: message.voice.mime_type, fileSize: message.voice.file_size, extension: ".ogg" };
  }
  if (message.audio) {
    const tooLarge = bounded(message.audio.file_size); if (tooLarge) return tooLarge;
    if (message.audio.duration > AUDIO_MAX_SECONDS) return { ok: false, error: `Audio is too long (limit ${AUDIO_MAX_SECONDS}s).` };
    return { ok: true, kind: "audio", fileId: message.audio.file_id, durationSec: message.audio.duration, mimeType: message.audio.mime_type, fileSize: message.audio.file_size, extension: extFromMime(message.audio.mime_type) ?? ".mp3" };
  }
  if (message.video_note) {
    const tooLarge = bounded(message.video_note.file_size); if (tooLarge) return tooLarge;
    if (message.video_note.duration > VOICE_MAX_SECONDS) return { ok: false, error: `Video note is too long (limit ${VOICE_MAX_SECONDS}s).` };
    return { ok: true, kind: "video_note", fileId: message.video_note.file_id, durationSec: message.video_note.duration, fileSize: message.video_note.file_size, mimeType: "video/mp4", extension: ".mp4" };
  }
  if (message.photo?.length) {
    const selected = message.photo.at(-1)!;
    const tooLarge = bounded(selected.file_size); if (tooLarge) return tooLarge;
    return { ok: true, kind: "photo", fileId: selected.file_id, fileSize: selected.file_size, extension: ".jpg" };
  }
  if (message.document) {
    const tooLarge = bounded(message.document.file_size); if (tooLarge) return tooLarge;
    const mime = message.document.mime_type ?? "";
    const kind: IncomingMedia["kind"] = IMAGE_MIME.has(mime) ? "photo" : mime.toLowerCase().startsWith("audio/") ? "audio_document" : "document";
    return { ok: true, kind, fileId: message.document.file_id, mimeType: message.document.mime_type, fileSize: message.document.file_size, extension: extFromMime(mime) ?? ".bin" };
  }
  return null;
}

/** Message fields that mark a Telegram `message` update as a service message
 *  (chat lifecycle, payments, sharing, managed-bot events, …) rather than user
 *  content. Kept in sync with grammY's ServiceMessage types. */
const SERVICE_MESSAGE_FIELDS = [
  // managed-bot lifecycle (Bot API 9.6)
  "managed_bot_created",
  // chat lifecycle
  "new_chat_members", "left_chat_member", "new_chat_title", "new_chat_photo", "delete_chat_photo",
  "group_chat_created", "supergroup_chat_created", "channel_chat_created",
  "migrate_to_chat_id", "migrate_from_chat_id", "pinned_message",
  "chat_owner_left", "chat_owner_changed", "community_chat_added", "community_chat_removed", "community_chat_joined",
  "boost_added", "chat_background_set", "message_auto_delete_timer_changed",
  // forum topics
  "forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
  "general_forum_topic_hidden", "general_forum_topic_unhidden",
  // payments
  "invoice", "successful_payment", "refunded_payment", "paid_message_price_changed", "direct_message_price_changed",
  "suggested_post_info", "suggested_post_approved", "suggested_post_approval_failed", "suggested_post_declined",
  "suggested_post_paid", "suggested_post_refunded",
  // sharing / access
  "users_shared", "chat_shared", "connected_website", "write_access_allowed", "passport_data",
  "proximity_alert_triggered", "web_app_data",
  // gifts & giveaways
  "gift", "unique_gift", "gift_upgrade_sent", "giveaway_created", "giveaway", "giveaway_winners", "giveaway_completed",
  // polls & checklists
  "poll_option_added", "poll_option_deleted", "checklist_tasks_done", "checklist_tasks_added",
  // video chats
  "video_chat_scheduled", "video_chat_started", "video_chat_ended", "video_chat_participants_invited",
] as const;

/** Pure service-message detection (unit-testable without a live bot). Service
 *  messages carry no user content, so the fallback "can't process this" reply
 *  must stay silent for them. Returns the matching service field name. */
export function serviceMessageKind(m: unknown): string | undefined {
  if (!m || typeof m !== "object") return undefined;
  const rec = m as Record<string, unknown>;
  for (const field of SERVICE_MESSAGE_FIELDS) {
    if (rec[field] !== undefined) return field;
  }
  return undefined;
}

export function assertCallbackData(action: string): string {
  if (action.length <= 64) return action;
  if (process.env.NODE_ENV !== "production") {
    throw new Error(`callback_data exceeds 64 bytes: ${action.length} chars — "${action.slice(0, 40)}…" (Telegram limit is 64 bytes; collisions on truncate)`);
  }
  console.warn(`[telegram] callback_data truncated: ${action.length} → 64 bytes — "${action.slice(0, 40)}…"`);
  return action.slice(0, 64);
}

function keyboard(card: Card | undefined) {
  if (!card?.buttons.length) return undefined;
  const rows: InlineKeyboardButton[][] = [];
  const columns = card.columns === 1 ? 1 : 2;
  for (let i = 0; i < card.buttons.length; i += columns) {
    rows.push(
      card.buttons.slice(i, i + columns).map((b): InlineKeyboardButton =>
        b.url
          ? { text: b.label, url: b.url }
          : { text: b.label, callback_data: assertCallbackData(b.action) }
      )
    );
  }
  return { inline_keyboard: rows };
}

/**
 * Telegram transport via grammY long polling.
 * Closed by default: empty allowlist denies all (pairing help);
 * set PIBOT_TELEGRAM_OPEN=1 to restore open behavior (opt-in).
 * Each chat picks its agent with /agent.
 */
/** Last-mile guard: operational notices never become participant group replies.
 * Sentence-level filtering also catches notices appended inside an answer.
 * Owner DMs bypass this guard; ordinary course words like “status” stay intact.
 */
function labGroupReply(text: string): string {
  const operational = /fallback(?: model)?|answering on (?:a )?(?:backup|fallback)|primary.{0,100}unavailable|the reply above was produced|\/cascade\b|couldn['’]t reach any model|removed from rotation|circuit.breaker|^\s*(?:[⚠︎️🔀🪫]+\s*)?status:\s*(?:provider|model|retry)|резервн.{0,30}модел|служебн.{0,20}уведомлен/iu;
  return text.split(/((?<=[.!?])\s+|\n+)/u)
    .filter((part) => !operational.test(part))
    .join("").trim();
}

export class TelegramTransport implements Transport {
  readonly name: string;
  readonly boundAgentId?: string;
  private bot: Bot;
  private allowed: Set<string>;
  private memberGroups: Set<string>;
  private groupMentionOnly: boolean;
  /** DM membership cache: userId → allowed until expiry (negative TTL re-checks sooner) */
  private membershipCache = new Map<string, { ok: boolean; until: number }>();
  private openWhenEmpty: boolean;
  private me?: { id: number; username?: string; first_name: string; can_manage_bots?: boolean };
  private lastCallbackQuery?: { id: string; data?: string };
  private onMessageCb: ((text: string, chatId: string, reply?: ReplyContext, messageId?: number) => Promise<void>) | null = null;
  private onActionCb: ((action: string, chatId: string) => Promise<void>) | null = null;
  private onPollAnswerCb: ((pollId: string, optionIndex: number, voterId: string) => Promise<void>) | null = null;
  /** Bot API 10.4 widget_query bridge — the transport carries the raw request; core owns policy. */
  private onWidgetQueryCb: ((q: import("../core/widgets.js").WidgetQueryEvent) => Promise<void>) | null = null;
  private duplicateGuard = new TelegramDuplicateGuard();
  private probeVideo: (filePath: string) => Promise<MediaProbe>;
  /**
   * Durable record of every outbound push (bd pibot-qy88): survives a restart, so
   * an owed message is replayable and a delivered dedupeKey stays suppressed.
   */
  private deliveries: DeliveryLedger;
  private outboxByChat = new Map<string, Promise<unknown>>();
  private lastSentAtByChat = new Map<string, number>();

  private publicRequestCb?: (chatId: string, request: string, media?: IncomingMedia) => Promise<void>;
  /** A fixed public sales flow; denied users never reach agent commands or sessions. */
  onPublicRequest(cb: (chatId: string, request: string, media?: IncomingMedia) => Promise<void>): void { this.publicRequestCb = cb; }

  private publicMediaAllowedCb?: (chatId: string, kind: IncomingMedia["kind"]) => boolean;
  onPublicMediaAllowed(cb: (chatId: string, kind: IncomingMedia["kind"]) => boolean): void { this.publicMediaAllowedCb = cb; }
  private onMediaCb: ((media: IncomingMedia) => Promise<void>) | null = null;
  private mediaDir: string;
  private reactions: boolean;
  private processingIds = new Map<string, number[]>();
  private workTimers = new Map<string, ReturnType<typeof setInterval>>();
  private static WORK_CYCLE = ["🤔", "👀", "🔥"];
  private static WORK_MAX_MS = 180_000;

  constructor(token: string, allowedChats: string[], opts: {
    nameSuffix?: string; boundAgentId?: string; openWhenEmpty?: boolean; mediaDir?: string; reactions?: boolean;
    /** participant-facing bots: DMs are answered only when the sender is a member of this group chat (numeric id); owner allowlist entries always pass */
    memberGroups?: string[];
    /** in group chats, react to @mentions of this bot and replies to its messages only — not to every message (main-bot group behavior unchanged) */
    groupMentionOnly?: boolean;
    coordinatorIngress?: DurableTelegramIngress;
    /** JSON file for the durable delivery ledger; omitted = in-memory only. */
    deliveryLedgerPath?: string;
    /** Local-video geometry probe (defaults to ffprobe). Injected in tests; production probes the
     *  ACTUAL upload file so the advertised width/height/duration/rotation are measured, not assumed
     *  (bd pibot-0xpf.10). */
    probeVideo?: (filePath: string) => Promise<MediaProbe>;
  } = {}) {
    this.deliveries = new DeliveryLedger(opts.deliveryLedgerPath ? { file: opts.deliveryLedgerPath } : {});
    this.bot = new Bot(token);
    if (opts.coordinatorIngress) {
      const ingress = opts.coordinatorIngress;
      this.bot.api.config.use(captureBeforePollingCursor(ingress));
      this.bot.use(async (ctx, next) => {
        if (await ingress.handle(ctx.update)) {
          if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: 'Response checked. View its status in the coordinator.' }).catch(() => {});
          return;
        }
        await next();
      });
    }
    this.allowed = new Set(allowedChats);
    this.memberGroups = new Set(opts.memberGroups ?? []);
    this.groupMentionOnly = opts.groupMentionOnly ?? false;
    this.openWhenEmpty = opts.openWhenEmpty ?? false;
    this.name = opts.nameSuffix ? `telegram:${opts.nameSuffix}` : "telegram";
    this.boundAgentId = opts.boundAgentId;
    this.mediaDir = opts.mediaDir ?? "";
    this.reactions = opts.reactions ?? true;
    this.probeVideo = opts.probeVideo ?? probeVideoGeometry;
    this.cardTtlMs = Number(process.env.PIBOT_CARD_TTL_MS || 600_000);

    this.bot.on("message:text", async (ctx: Context) => {
      if (!(await this.check(ctx))) { void this.handleDenied(ctx); return; }
      const msg = ctx.message;
      if (!msg || !this.onMessageCb) return;
      const text = msg.text?.trim();
      if (!text) return;
      // command dispatch is log-worthy (low volume); plain chat text stays silent
      if (text.startsWith("/")) console.log(`[telegram] <- ${text.split(/\s+/)[0]} (chat ${msg.chat?.id}, ${this.name})`);
      void this.markIncoming(String(ctx.chat?.id), msg.message_id);
      const reply = replyContextFrom(msg.reply_to_message, this.me?.id);
      // fire-and-forget: agent turns can run long (ask_user blocks) — never stall polling
      void this.onMessageCb(text, String(ctx.chat?.id), reply, msg.message_id).catch((e) => console.error("[telegram] message handler:", e));
    });

    this.bot.on("message:voice", (ctx) => void this.handleMediaMessage(ctx, "voice").catch((e) => console.error("[telegram] voice handler:", e)));
    this.bot.on("message:audio", (ctx) => void this.handleMediaMessage(ctx, "audio").catch((e) => console.error("[telegram] audio handler:", e)));
    this.bot.on("message:video_note", (ctx) => void this.handleMediaMessage(ctx, "video_note").catch((e) => console.error("[telegram] video-note handler:", e)));
    this.bot.on("message:photo", (ctx) => void this.handleMediaMessage(ctx, "photo").catch((e) => console.error("[telegram] photo handler:", e)));
    this.bot.on("message:document", (ctx) => void this.handleMediaMessage(ctx, "document").catch((e) => console.error("[telegram] document handler:", e)));
    // everything else the bot can't process — say so instead of dropping silently
    this.bot.on("message", async (ctx) => {
      if (!(await this.check(ctx))) { void this.handleDenied(ctx); return; }
      const m = ctx.message;
      // Service messages (managed-bot creation, chat events, payments, …) are
      // Telegram bookkeeping, not user content — never fall through to the
      // "can't process" reply.
      const service = serviceMessageKind(m);
      if (service) {
        if (service === "managed_bot_created") {
          const created = (m as { managed_bot_created?: { bot?: { id?: number; username?: string; first_name?: string } } }).managed_bot_created;
          const bot = created?.bot;
          console.log(`[telegram] managed-bot lifecycle: bot created — @${bot?.username ?? "?"} (id ${bot?.id ?? "?"}${bot?.first_name ? `, "${bot.first_name}"` : ""}) by user ${m?.from?.id ?? "?"} (chat ${m?.chat?.id}, ${this.name})`);
        } else {
          console.log(`[telegram] service message ignored: ${service} (chat ${m?.chat?.id}, ${this.name})`);
        }
        return;
      }
      const kind = m?.sticker ? "stickers" : m?.video ? "videos" : m?.animation ? "animations" : "this media type";
      void this.push(String(ctx.chat?.id ?? ""), { text: `I can't process ${kind} yet — send text, a voice note, a photo, or a document.` }).catch(() => {});
    });

    this.bot.on("callback_query:data", async (ctx) => {
      console.log(`[telegram] callback received: ${ctx.callbackQuery?.data?.slice(0, 40)} at ${new Date().toISOString().slice(11, 19)}`);
      this.lastCallbackQuery = ctx.callbackQuery ?? undefined;
      if (!(await this.check(ctx))) { await ctx.answerCallbackQuery().catch(() => {}); await this.handleDenied(ctx); return; }
      const action = ctx.callbackQuery?.data;
      if (!action || !this.onActionCb) { await ctx.answerCallbackQuery().catch(() => {}); return; }
      // remove the buttons from the tapped message first — no double-taps, no stale clicks
      await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }).catch(() => {});
      let feedback: string | void;
      try {
        feedback = await this.onActionCb(action, String(ctx.chat?.id ?? ctx.from?.id ?? ""));
      } catch (e) {
        feedback = `⚠︎ ${e instanceof Error ? e.message : String(e)}`;
      }
      console.log(`[telegram] answering cb with feedback: ${feedback ? truncate(String(feedback), 40) : "(none)"}`);
      try {
        const ok = await ctx.answerCallbackQuery({ text: feedback ? truncate(String(feedback), 190) : undefined });
        console.log(`[telegram] cb answered (${feedback ? truncate(String(feedback), 40) : "silent"}) ok=${ok} at ${new Date().toISOString().slice(11, 19)}`);
      } catch (e) {
        console.error(`[telegram] answerCallbackQuery failed at ${new Date().toISOString().slice(11, 19)}:`, (e as Error).message ?? e);
      }
    });

    // managed-bot lifecycle (Bot API 9.6): creation / token rotation by the manager
    this.bot.use((ctx, next) => {
      const u = ctx.update as { managed_bot?: { user?: { id: number }; bot?: { id: number; username?: string; first_name?: string } } };
      if (u.managed_bot && this.onManagedBotCb) {
        const mb = u.managed_bot;
        void this.onManagedBotCb({ creatorId: String(u.managed_bot.user?.id ?? ""), botId: u.managed_bot.bot?.id ?? 0, botUsername: u.managed_bot.bot?.username, firstName: u.managed_bot.bot?.first_name }).catch(() => {});
      }
      return next();
    });

    // Bot API 10.4 widget_query: the sandbox inside a sent widget asked the bot. grammy's typed
    // update handlers don't know this update key yet, so this is read straight off the raw update.
    this.bot.use((ctx, next) => {
      const q = extractWidgetQuery(ctx.update);
      if (q && this.onWidgetQueryCb) {
        void this
          .onWidgetQueryCb(q)
          .catch((e) => console.error(`[telegram] widget_query handling failed:`, e instanceof Error ? e.message : e));
      }
      return next();
    });

    this.bot.on("poll_answer", (ctx) => {
      const pa = ctx.pollAnswer;
      if (this.onPollAnswerCb) void this.onPollAnswerCb(pa.poll_id, pa.option_ids[0] ?? -1, String(pa.user?.id ?? "")).catch(() => {});
    });
  }

  /** The receipt tuple for a message this transport posted (bd pibot-cida), derived from the ACTUAL
   *  Bot API response: the peer is the chat the message really landed in, the medium is the one the
   *  response carries, and the account is the identity the RESPONSE names (the cached bot identity is
   *  only a fallback, so a contradictory `from` is never silently replaced by ours). A response that
   *  omits chat.id or the media leaves those fields UNSET — an unverified destination/type must not be
   *  manufactured from what we asked for. `evidence` is "ack": an API acknowledgement is not a
   *  same-peer readback and never a human viewing. */
  private receiptFor(chatId: string, sent: unknown): TelegramReceipt {
    const r: TelegramReceipt = { idProtocol: "bot_api", evidence: "ack" };
    const actualChatId = chatIdOfSent(sent);
    if (actualChatId !== undefined) r.peer = `${this.name}:${actualChatId}`;
    const account =
      fromIdentityOfSent(sent) ?? (this.me?.username ? `@${this.me.username}` : this.me ? String(this.me.id) : undefined);
    if (account !== undefined) r.account = account;
    const messageId = messageIdOf(sent);
    if (messageId !== undefined) r.messageId = messageId;
    const mediaType = mediaKindOfSent(sent);
    if (mediaType !== undefined) r.mediaType = mediaType;
    return r;
  }

  /** Deliver local images as photos, MP4s as inline videos, and other files as documents. */
  async sendMedia(chatId: string, source: string): Promise<TelegramReceipt | void> {
    // http(s) URL → Telegram fetches it; absolute local path → upload from disk.
    return this.enqueue(chatId, async (): Promise<TelegramReceipt | void> => {
      if (/^https?:\/\//i.test(source)) {
        return this.receiptFor(chatId, await this.sendTelegram(chatId, () => this.bot.api.sendPhoto(chatId, source)));
      }
      const local = path.resolve(source);
      if (!fs.existsSync(local)) throw new Error(`MEDIA file not found: ${local}`);
      const stat = fs.statSync(local);
      if (stat.size > MEDIA_MAX_BYTES) throw new Error("file exceeds 20MB limit");
      const lower = local.toLowerCase();
      const isImage = /\.(jpe?g|png|webp|gif|heic)$/.test(lower);
      if (isImage) {
        return this.receiptFor(chatId, await this.sendTelegram(chatId, () => this.bot.api.sendPhoto(chatId, new InputFile(local))));
      }
      if (/\.mp4$/.test(lower)) {
        // Preserve the response-derived medium/receipt; never silently downgrade a rejected video.
        const videoExtra = await this.videoUploadExtra(local);
        return this.receiptFor(chatId, await this.sendTelegram(chatId, () => this.bot.api.sendVideo(chatId, new InputFile(local), videoExtra)));
      }
      return this.receiptFor(chatId, await this.sendTelegram(chatId, () => this.bot.api.sendDocument(chatId, new InputFile(local))));
    });
  }

  /**
   * Measured metadata for a local MP4 upload (bd pibot-0xpf.10). The advertised width/height/
   * duration/rotation come from probing the ACTUAL file being uploaded — never from the sender's
   * claim. A probe that cannot produce usable geometry logs an honest reason and falls back to
   * streaming only: an unsupported/malformed clip must not fail an ordinary upload, and passing
   * bogus 1×1/0 metadata would be worse than passing none. A rejected video is still never
   * downgraded to a document.
   */
  private async videoUploadExtra(filePath: string): Promise<{ supports_streaming: boolean; width?: number; height?: number; duration?: number }> {
    try {
      const probe = await this.probeVideo(filePath);
      const meta = uploadMetadata(probe);
      const extra: { supports_streaming: boolean; width: number; height: number; duration: number } = {
        supports_streaming: true,
        width: meta.width,
        height: meta.height,
        // Bot API takes whole seconds; a sub-second clip must not round to a 0 placeholder.
        duration: Math.max(1, Math.round(meta.durationSec)),
      };
      // Telegram has no rotation field on sendVideo; a rotated source is advertised at its
      // display geometry (the swapped box above), so the clip is neither cropped nor stretched.
      return extra;
    } catch (e) {
      console.warn(`[telegram] video probe failed for ${path.basename(filePath)} — sending with streaming only: ${truncate(e instanceof Error ? e.message : String(e), 160)}`);
      return { supports_streaming: true };
    }
  }

  async setProfilePhoto(filePath: string): Promise<void> {
    const photo = new InputFile(filePath, path.basename(filePath));
    await this.bot.api.setMyProfilePhoto({ type: "static", photo });
  }

  async sendVoice(chatId: string, filePath: string, caption?: string): Promise<void> {
    await this.sendSpeechFile("voice", chatId, filePath, caption);
  }

  async sendAudio(chatId: string, filePath: string, caption?: string): Promise<void> {
    await this.sendSpeechFile("audio", chatId, filePath, caption);
  }

  private async sendSpeechFile(kind: "voice" | "audio", chatId: string, filePath: string, caption?: string): Promise<void> {
    const resolved = path.resolve(filePath);
    const stat = await fsp.lstat(resolved);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Invalid speech artifact file");
    if (stat.size <= 0 || stat.size > 50 * 1024 * 1024) throw new Error("Speech artifact must be between 1 byte and 50MB");
    const extension = path.extname(resolved).toLowerCase();
    if (kind === "voice" && extension !== ".ogg") throw new Error("Telegram voice artifacts must be OGG/Opus");
    if (kind === "audio" && extension !== ".m4a" && extension !== ".mp3") throw new Error("Telegram audio artifacts must be MP3 or M4A");
    const digest = createHash("sha256").update(await fsp.readFile(resolved)).digest("hex");
    const safeCaption = caption?.trim() ? truncate(caption.trim(), 1024) : undefined;
    const payload = `speech:${kind}:${digest}:${safeCaption ?? ""}`;
    await this.enqueue(chatId, async () => {
      if (!this.duplicateGuard.shouldSend(chatId, payload)) {
        console.warn(`[telegram] suppressed duplicate ${kind} send to chat ${chatId}`);
        return;
      }
      await this.sendTelegram(chatId, () => {
        const input = new InputFile(resolved, path.basename(resolved));
        return kind === "voice"
          ? this.bot.api.sendVoice(chatId, input, { caption: safeCaption })
          : this.bot.api.sendAudio(chatId, input, { caption: safeCaption });
      });
      this.duplicateGuard.markSent(chatId, payload);
    });
  }

    async sendVideoNote(chatId: string, filePath: string): Promise<TelegramReceipt | void> {
    const resolved = path.resolve(filePath);
    // Sync lstat here keeps the guard simple: no symlinks, regular files only.
    const st = fs.lstatSync(resolved);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error("Invalid video note artifact file");
    if (st.size <= 0 || st.size > 50 * 1024 * 1024) throw new Error("Video note artifact must be between 1 byte and 50MB");
    if (path.extname(resolved).toLowerCase() !== ".mp4") throw new Error("Telegram video notes must be MP4 (H.264 up to 60s)");
    const digest = createHash("sha256").update(fs.readFileSync(resolved)).digest("hex");
    const payload = `videonote:${digest}`;
    return this.enqueue(chatId, async (): Promise<TelegramReceipt | void> => {
      if (!this.duplicateGuard.shouldSend(chatId, payload)) {
        console.warn(`[telegram] suppressed duplicate video-note send to chat ${chatId}`);
        return;
      }
      const sent = await this.sendTelegram(chatId, () => {
        const input = new InputFile(resolved, path.basename(resolved));
        // Native round note: sendVideoNote — never ordinary video (sendVideo would
        // deliver a rectangular clip, not a circle). No caption field exists for
        // video notes in the Bot API, so none is passed.
        return this.bot.api.sendVideoNote(chatId, input);
      });
      // Real-send evidence line: agent claims of delivery must be checkable (bd pibot-3w03 ghost-claims).
      this.duplicateGuard.markSent(chatId, payload);
      // receipt for the verified-completion gate (bd pibot-zy70), destination-aware (bd pibot-cida)
      const receipt = this.receiptFor(chatId, sent);
      console.warn(`[telegram] ${this.name}: video-note sent — chat ${chatId} message ${receipt.messageId ?? "?"} file ${path.basename(resolved)}`);
      return receipt;
    });
  }

  private onManagedBotCb: ((info: { creatorId: string; botId: number; botUsername?: string; firstName?: string }) => Promise<void>) | null = null;

  /** Manager-mode flag from the last getMe */
  isManager(): boolean {
    return Boolean(this.me?.can_manage_bots);
  }

  /** Fetch a managed bot's token (manager bots only; Bot API 9.6).
   *  Telegram can 400 with "invalid user_id" right after a bot is created
   *  (eventual consistency) — and that window can outlast several seconds
   *  (observed: a bot that at 20s was still rejected wired fine ~3 min later).
   *  So we retry with exponential backoff over ~4.75 minutes total.
   *  `opts.attempts` caps the tries (1 = single shot — used by the pending-sub-bot
   *  re-probe, which retries on its own cadence instead of blocking one call). */
  async getManagedBotToken(botUserId: number, opts: { attempts?: number } = {}): Promise<string> {
    const attempts = Math.max(1, opts.attempts ?? MANAGED_BOT_TOKEN_BACKOFF_MS.length + 1);
    let lastErr: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, MANAGED_BOT_TOKEN_BACKOFF_MS[Math.min(attempt - 1, MANAGED_BOT_TOKEN_BACKOFF_MS.length - 1)]));
      const r = await this.bot.api.getManagedBotToken(botUserId).catch((e: unknown) => {
        lastErr = e;
        return null;
      });
      if (r) return String(r);
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** Mint a fresh token for a managed bot (manager bots only; Bot API 9.6).
   *  Recovery path for the creator-record propagation window: when
   *  getManagedBotToken keeps failing with "invalid user_id" after a bot is
   *  created, asking Telegram to REPLACE the token can succeed where the fetch
   *  cannot — and the owner needs no BotFather visit. */
  async replaceManagedBotToken(botUserId: number, opts: { attempts?: number } = {}): Promise<string> {
    const attempts = Math.max(1, opts.attempts ?? MANAGED_BOT_TOKEN_BACKOFF_MS.length + 1);
    let lastErr: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, MANAGED_BOT_TOKEN_BACKOFF_MS[Math.min(attempt - 1, MANAGED_BOT_TOKEN_BACKOFF_MS.length - 1)]));
      const r = await this.bot.api.replaceManagedBotToken(botUserId).catch((e: unknown) => {
        lastErr = e;
        return null;
      });
      if (r) return String(r);
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** Restrict a managed bot to its owner (Bot API 9.6) */
  async setManagedBotAccessSettings(botUserId: number, restricted: boolean): Promise<void> {
    await fetch(`https://api.telegram.org/bot${(this.bot as unknown as { token: string }).token}/setManagedBotAccessSettings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: botUserId, is_access_restricted: restricted }),
    }).then((r) => r.json());
  }

  /** Raw Bot API call for widget methods grammY's bundled API surface doesn't know. Unlike the
   *  setManagedBotAccessSettings precedent it surfaces Telegram's ok:false instead of swallowing
   *  it, and never lets the token (or an error body) reach a log. */
  private async widgetApi(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const r = await fetch(`https://api.telegram.org/bot${(this.bot as unknown as { token: string }).token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = (await r.json().catch(() => null)) as { ok?: boolean; result?: Record<string, unknown>; description?: string } | null;
    if (!j?.ok) throw new Error(`telegram ${method} failed: ${(j?.description ?? `HTTP ${r.status}`).slice(0, 200)}`);
    return j.result ?? {};
  }

  /** Send a Bot API 10.4 HTML widget card. Byte caps are enforced here so an oversized card
   *  fails before the network, with the spec-metric reason. */
  async sendWidget(chatId: string, html: string, opts?: { allowQueries?: boolean; chatData?: string; width?: number; height?: number; caption?: string }): Promise<{ messageId?: number }> {
    if (Buffer.byteLength(html, "utf8") > 32_768) throw new Error("sendWidget: HTML exceeds the 32768-byte cap");
    const sent = await this.widgetApi("sendWidget", {
      chat_id: chatId,
      html,
      allow_queries: opts?.allowQueries ?? true,
      ...(opts?.chatData !== undefined ? { chat_data: opts.chatData } : {}),
      ...(opts?.width ? { width: opts.width } : {}),
      ...(opts?.height ? { height: opts.height } : {}),
      ...(opts?.caption ? { caption: opts.caption } : {}),
    });
    const messageId = (sent as { message_id?: unknown }).message_id;
    return { messageId: typeof messageId === "number" ? messageId : undefined };
  }

  async answerWidgetQuery(queryId: string, data?: string): Promise<void> {
    if (data !== undefined && Buffer.byteLength(data, "utf8") > 1_024) throw new Error("answerWidgetQuery: data exceeds the 1024-byte cap");
    await this.widgetApi("answerWidgetQuery", { widget_query_id: queryId, ...(data !== undefined ? { data } : {}) });
  }

  async editMessageWidgetData(chatId: string, messageId: number, chatData: string): Promise<void> {
    if (Buffer.byteLength(chatData, "utf8") > 1_024) throw new Error("editMessageWidgetData: chat_data exceeds the 1024-byte cap");
    await this.widgetApi("editMessageWidgetData", { chat_id: chatId, message_id: messageId, chat_data: chatData });
  }


  /** Signal receipt/processing of an incoming message with an emoji reaction. */
  private async markIncoming(chatId: string, messageId: number, emoji = "👀"): Promise<void> {
    const list = this.processingIds.get(chatId) ?? [];
    if (!list.includes(messageId)) list.push(messageId);
    while (list.length > 12) list.shift();
    this.processingIds.set(chatId, list);
    await this.setReaction(chatId, messageId, emoji);
  }

  /** All messages still marked 👀 get the completion reaction when the bot answers. */
  private async settleIncoming(chatId: string, emoji = "👍"): Promise<void> {
    const list = this.processingIds.get(chatId) ?? [];
    this.processingIds.set(chatId, []);
    for (const messageId of list) await this.setReaction(chatId, messageId, emoji, true);
  }

  private async setReaction(chatId: string, messageId: number, emoji: string, bypassQueue = false): Promise<void> {
    if (!this.reactions || Number.isNaN(messageId) || messageId <= 0) return;
    const call = () =>
      this.sendTelegram(chatId, () =>
        this.bot.api.setMessageReaction(Number(chatId), messageId, [{ type: "emoji", emoji }] as never, { is_big: false })
      );
    try {
      // bypassQueue=true is used from INSIDE an enqueued task (push settles the
      // incoming 👀 before sending): chaining through enqueue again would wait
      // on this very task — a silent self-deadlock. Reactions are lightweight
      // side-calls; running them beside the queue is safe.
      if (bypassQueue) await call();
      else await this.enqueue(chatId, call);
    } catch (e) {
      console.warn("[telegram] reaction failed:", (e as Error).message, `[chat ${chatId} msg ${messageId}] (${this.name})`);
    }
  }

  private isGroupChat(ctx: Context): boolean {
    const type = ctx.chat?.type;
    return type === "group" || type === "supergroup";
  }

  /** In group chats with groupMentionOnly, react only to @mentions of this bot or replies to its messages. */
  private mentionedInGroup(ctx: Context): boolean {
    if (!this.groupMentionOnly || !this.isGroupChat(ctx)) return true;
    const msg = ctx.message ?? ctx.channelPost;
    if (!msg) return false;
    // reply to one of this bot's messages (the bot's own messages have from.id === me.id)
    const replyTo = (msg as { reply_to_message?: { from?: { id?: number } } }).reply_to_message;
    if (replyTo?.from?.id && this.me?.id && replyTo.from.id === this.me.id) return true;
    // text mention entity: "@username" spans exactly the mention
    const username = this.me?.username;
    if (!username) return false;
    const text = (msg as { text?: string; caption?: string }).text ?? (msg as { caption?: string }).caption ?? "";
    return text.toLowerCase().includes(`@${username.toLowerCase()}`);
  }

  /** DMs for participant bots (memberGroups set): the sender must be a member of
   *  the configured group. Owner allowlist chats always pass. Membership is cached
   *  (positive 10m / negative 60s); proactive delivery always checks afresh. */
  /** Fresh eligibility check for proactive personal delivery. Errors deny access. */
  async canDeliverToMember(chatId: string): Promise<boolean> {
    return (await this.membershipLookup(chatId)) === "member";
  }

  /** "unknown" = every group lookup failed (network, 429): neither proof of membership nor of its absence. */
  private async membershipLookup(chatId: string): Promise<"member" | "not-member" | "unknown"> {
    if (!/^[1-9]\d*$/.test(chatId)) return "not-member";
    if (this.allowed.has(chatId)) return "member";
    if (!this.memberGroups.size) return "not-member";
    let answered = false;
    for (const groupId of this.memberGroups) {
      try {
        const member = await this.bot.api.getChatMember(Number(groupId), Number(chatId));
        answered = true;
        if (member.status === "creator" || member.status === "administrator" || member.status === "member" ||
            (member.status === "restricted" && member.is_member === true)) return "member";
      } catch {
        // A failed lookup is never proof of membership; another configured group may succeed.
      }
    }
    return answered ? "not-member" : "unknown";
  }

  /** DMs whose sender could not be verified this time; handleDenied asks them to retry instead of selling to them. */
  private membershipUnverified = new Set<string>();

  private async dmAllowedByMembership(ctx: Context): Promise<boolean> {
    if (!this.memberGroups.size || ctx.chat?.type !== "private") return true;
    const userId = String(ctx.from?.id ?? "");
    if (!userId) return false;
    if (this.allowed.has(userId)) return true;
    const now = Date.now();
    const cached = this.membershipCache.get(userId);
    if (cached && cached.until > now) return cached.ok;
    const result = await this.membershipLookup(userId);
    if (result === "unknown") {
      // Telegram is flaky: keep serving a known member on their last verified status, and never
      // cache a negative or route an unverified sender into the public sales flow.
      if (cached) return cached.ok;
      this.membershipUnverified.add(userId);
      return false;
    }
    const ok = result === "member";
    this.membershipCache.set(userId, { ok, until: now + (ok ? 10 * 60_000 : 60_000) });
    return ok;
  }

  private async check(ctx: Context): Promise<boolean> {
    // participant bots: a private DM's gate is group membership, not the chat-id
    // allowlist (the allowlist can't enumerate every participant's user id — and
    // it must keep gating group chats, e.g. the course group itself)
    const isPrivate = ctx.chat?.type === "private";
    if (!(isPrivate && this.memberGroups.size)) {
      if (!this.allowed.size) {
        if (!this.openWhenEmpty) return false;
      } else if (!this.allowed.has(String(ctx.chat?.id ?? ""))) {
        return false;
      }
    }
    if (!this.mentionedInGroup(ctx)) return false;
    return this.dmAllowedByMembership(ctx);
  }

  private async handleDenied(ctx: Context): Promise<void> {
    const chatId = String(ctx.chat?.id ?? ctx.from?.id ?? "unknown");
    // quiet deny for mention-only groups: a participant just chatting in the group
    // must not get "bot not paired" spam — silence is the right response
    if (this.isGroupChat(ctx) && this.groupMentionOnly && !this.mentionedInGroup(ctx)) return;
    if (!this.allowed.size && !this.openWhenEmpty) {
      console.warn(`[telegram] (${this.name}) blocked chat ${chatId} — pairing mode`);
      return;
    }
    // participant bot: non-member DM gets a short, non-revealing note (never the
    // pairing help — that exposes owner configuration to strangers)
    if (this.memberGroups.size && ctx.chat?.type === "private") {
      const userId = String(ctx.from?.id ?? "");
      if (this.membershipUnverified.delete(userId)) {
        await this.push(chatId, { text: "⚠️ Не удалось проверить участие в группе — Telegram временно недоступен. Повторите сообщение через минуту." }).catch(() => {});
        return;
      }
      if (this.name === "telegram:lab" && this.boundAgentId === "lab" && this.publicRequestCb && /^[1-9]\d*$/.test(chatId) && chatId === userId) {
        const request = ctx.callbackQuery?.data ?? ctx.message?.text ?? "/start";
        try {
          const spec = ctx.message ? telegramMediaSpec(ctx.message) : null;
          if (spec && !spec.ok) { await this.push(chatId, { text: spec.error }); return; }
          if (spec?.ok && this.mediaDir) {
            if (!this.publicMediaAllowedCb?.(chatId, spec.kind)) { await this.push(chatId, { text: "Сначала откройте персональную ссылку для бесплатной записи или напишите /crypto." }); return; }
            const filePath = await this.downloadTelegramFile(spec.fileId, spec.extension);
            await this.publicRequestCb(chatId, ctx.message?.caption ?? "", { kind: spec.kind, chatId, filePath, fileId: spec.fileId, caption: ctx.message?.caption, durationSec: spec.durationSec, mimeType: spec.mimeType, fileSize: spec.fileSize });
          } else await this.publicRequestCb(chatId, request);
        }
        catch { await this.push(chatId, { text: "Не удалось открыть оплату. Напишите [@glebkalinin](https://t.me/glebkalinin)." }); }
        return;
      }
      const payload = `members-only:${userId}`;
      if (this.duplicateGuard.shouldSend(chatId, payload)) {
        try {
          await this.sendTelegram(chatId, () => this.bot.api.sendMessage(ctx.chat!.id, "This companion answers only members of the course group. Please join the course group first, then try again here."));
          this.duplicateGuard.markSent(chatId, payload);
        } catch { /* ignore */ }
      }
      return;
    }
    if (this.boundAgentId) {
      console.warn(`[telegram:${this.boundAgentId}] blocked chat ${chatId} — sub-bot allowlist empty/closed (pairing mode). Sub-bots inherit the main bot's allowlist unless a per-agent allowedChats is set.`);
    } else {
      console.warn(`[telegram] blocked chat ${chatId} — not in allowlist (closed by default). Add TELEGRAM_ALLOWED_CHATS=${chatId} or set PIBOT_TELEGRAM_OPEN=1 to allow all.`);
    }
    const help = `⛔️ Bot not paired. Your chat id is \`${chatId}\`\n\nAdd \`TELEGRAM_ALLOWED_CHATS=${chatId}\` to your env (or set allowed chats in the dashboard) and restart.\n\nTo allow all chats (not recommended) set \`PIBOT_TELEGRAM_OPEN=1\`.`;
    const payload = `denied:${help}`;
    if (!this.duplicateGuard.shouldSend(chatId, payload)) return;
    try {
      const target = ctx.chat?.id ?? ctx.from?.id;
      if (target) {
        await this.sendTelegram(chatId, () => this.bot.api.sendMessage(target, help, { parse_mode: "Markdown" }));
        this.duplicateGuard.markSent(chatId, payload);
      }
    } catch {
      /* ignore */
    }
  }

  onMessage(cb: (text: string, chatId: string, reply?: ReplyContext, messageId?: number) => Promise<void>): void {
    this.onMessageCb = cb;
  }

  onMedia(cb: (media: IncomingMedia) => Promise<void>): void {
    this.onMediaCb = cb;
  }

  /**
   * Shared media path: validate + download to mediaDir, then hand to the bot.
   */
  private async handleMediaMessage(ctx: Context, _kind: IncomingMedia["kind"]): Promise<void> {
    if (!(await this.check(ctx))) { void this.handleDenied(ctx); return; }
    if (!this.onMediaCb) return; // bot not wired for media — ignore
    const m = ctx.message;
    if (!m) return;
    const chatId = String(ctx.chat?.id ?? "");
    if (!this.mediaDir) return; // no media dir configured — degrade to old silent behavior

    const spec = telegramMediaSpec(m);
    if (!spec) return;
    if (!spec.ok) { await ctx.reply(spec.error); return; }

    void this.markIncoming(chatId, m.message_id);
    try {
      const filePath = await this.downloadTelegramFile(spec.fileId, spec.extension);
      await this.onMediaCb({ kind: spec.kind, chatId, filePath, fileId: spec.fileId, caption: m.caption, durationSec: spec.durationSec, mimeType: spec.mimeType, fileSize: spec.fileSize });
    } catch (e) {
      console.error("[telegram] media download failed:", e);
      await ctx.reply("Couldn't download that file — try again.").catch(() => {});
    }
  }

  /** Download a Telegram file by id into mediaDir (Telegram getFile API).
   *  Transit network failures retry 3× — a download that broke mid-flight delivered
   *  nothing, so a repeat cannot duplicate anything (worker 2026-10-13: one
   *  ECONNRESET during the DNS flap turned into a permanent "Couldn't download
   *  that file" for the owner even though the network recovered seconds later). */
  private async downloadTelegramFile(fileId: string, extension: string): Promise<string> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (attempt > 1) await new Promise((r) => setTimeout(r, NETWORK_RETRY_BACKOFF_MS[Math.min(attempt - 2, 1)]!));
        return await this.downloadTelegramFileOnce(fileId, extension);
      } catch (e) {
        lastError = e;
        const probe = String((e as { code?: string; errno?: string; cause?: { code?: string; errno?: string } })?.code ?? "") +
          String((e as { cause?: { code?: string } })?.cause?.code ?? "");
        if (!/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE|fetch failed|name resolution/i.test(probe + String((e as Error)?.message ?? ""))) throw e;
        if (attempt === 3) throw e;
        console.warn(`[telegram] media download retry ${attempt}/2 after network error (${String((e as { code?: string })?.code ?? (e as Error)?.message?.slice(0, 40))})`);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async downloadTelegramFileOnce(fileId: string, extension: string): Promise<string> {
    fs.mkdirSync(this.mediaDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.mediaDir, 0o700);
    // Reuse an existing copy of the same Telegram file. The name is derived from the
    // file id, not a fresh UUID: a re-sent or re-fetched file used to land as a second
    // full copy (Oct 30: uwCampbell.mp4 and uwCampbellA.mp4, both 982,855,910 bytes).
    const reusePath = this.mediaPathFor(fileId, extension);
    if (reusePath && fs.existsSync(reusePath)) return reusePath;
    const file = await this.bot.api.getFile(fileId);
    if (!file.file_path) throw new Error(`getFile returned no path for ${fileId}`);
    const url = `https://api.telegram.org/file/bot${(this.bot as unknown as { token: string }).token}/${file.file_path}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`file download HTTP ${res.status}`);
    const declaredSize = Number(res.headers.get("content-length") ?? 0);
    if (declaredSize > MEDIA_MAX_BYTES) throw new Error("file download exceeds 20MB limit");
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MEDIA_MAX_BYTES) throw new Error("file download exceeds 20MB limit");
    const safeExtension = /^\.[a-z0-9]{1,5}$/i.test(extension) ? extension.toLowerCase() : ".bin";
    const destPath = reusePath ?? path.join(this.mediaDir, `${randomUUID()}${safeExtension}`);
    try {
      await fsp.writeFile(destPath, bytes, { mode: 0o600, flag: "wx" });
    } catch (e) {
      // a concurrent download of the same file won the race — reuse its bytes
      if ((e as { code?: string }).code === "EEXIST" && fs.existsSync(destPath)) return destPath;
      throw e;
    }
    await fsp.chmod(destPath, 0o600);
    return destPath;
  }

  /**
   * Stable path for a Telegram file id, or null when the id cannot name a file. Two
   * different bot accounts can carry colliding ids, so the transport name is mixed in.
   */
  private mediaPathFor(fileId: string, extension: string): string | null {
    if (!this.mediaDir || !fileId) return null;
    const safeExtension = /^\.[a-z0-9]{1,5}$/i.test(extension) ? extension.toLowerCase() : ".bin";
    const digest = createHash("sha256").update(`${this.name}:${fileId}`).digest("hex").slice(0, 32);
    return path.join(this.mediaDir, `${digest}${safeExtension}`);
  }

  onAction(cb: (action: string, chatId: string) => Promise<void>): void {
    this.onActionCb = cb;
  }

  onPollAnswer(cb: (pollId: string, optionIndex: number, voterId: string) => Promise<void>): void {
    this.onPollAnswerCb = cb;
  }

  /** Manually answer a callback query (used by tests); toast shows when text given */
  async answerCallback(action: string, feedback: string): Promise<boolean> {
    const q = this.pendingCallbackQuery(action);
    if (!q) return false;
    try {
      const ok = await this.bot.api.answerCallbackQuery(q.id, { text: truncate(feedback, 190) });
      return ok === true;
    } catch (e) {
      console.error("[telegram] answerCallbackQuery failed:", (e as Error).message);
      return false;
    }
  }

  private pendingCallbackQuery(action: string): { id: string } | null {
    return this.lastCallbackQuery?.data === action ? this.lastCallbackQuery : null;
  }

  onManagedBot(cb: (info: { creatorId: string; botId: number; botUsername?: string; firstName?: string }) => Promise<void>): void {
    this.onManagedBotCb = cb;
  }

  onWidgetQuery(cb: (q: import("../core/widgets.js").WidgetQueryEvent) => Promise<void>): void {
    this.onWidgetQueryCb = cb;
  }

  async sendPoll(chatId: string, question: string, options: string[]): Promise<{ pollId: string }> {
    const msg = await this.bot.api.sendPoll(chatId, question, options, { is_anonymous: false });
    return { pollId: msg.poll?.id ?? "" };
  }

  /** Validate the token against Telegram and cache the bot identity */
  async verify(): Promise<string> {
    const me = await this.bot.api.getMe();
    this.me = me as typeof this.me;
    return me.username ? `@${me.username}` : me.first_name;
  }

  managerMode(): boolean {
    return Boolean(this.me && (this.me as { can_manage_bots?: boolean }).can_manage_bots);
  }

  /** Tri-state manager-mode: true/false once getMe has completed, null while
   *  the bot identity is still unknown (boot). Callers distinguishing "off"
   *  from "not known yet" must use this — a pending getMe is not "off". */
  managerModeKnown(): boolean | null {
    if (!this.me) return null;
    return Boolean(this.me.can_manage_bots);
  }

  botUsername(): string | undefined {
    return this.me?.username;
  }

  /** Participant menus never advertise operational commands. Telegram's more
   * specific private/group scopes override old broad menus from earlier versions. */
  private async registerCommandMenus(): Promise<void> {
    if (!this.memberGroups.size) {
      await this.bot.api.setMyCommands(BOT_COMMANDS);
      return;
    }
    for (const type of ["default", "all_private_chats", "all_group_chats"] as const) {
      await this.bot.api.setMyCommands(LAB_COMMANDS, { scope: { type } });
    }
    const adminCommands = [
      ...BOT_COMMANDS.filter(({ command }) => !LAB_COMMANDS.some((lab) => lab.command === command)),
      ...LAB_COMMANDS,
      { command: "labtest", description: "Preview a participant's lab content (admin)" },
      { command: "userview", description: "View the bot as a selected participant (admin)" },
      { command: "courseoffer", description: "Preview course payment offer (admin)" },
      { command: "lessonpreview", description: "Preview selected participant publication message (admin)" },
    ];
    for (const chatId of this.allowed) {
      // Group allowlist entries grant group access, never an administrator menu.
      if (!/^[1-9]\d*$/.test(chatId) || !Number.isSafeInteger(Number(chatId))) continue;
      await this.bot.api.setMyCommands(adminCommands, { scope: { type: "chat", chat_id: Number(chatId) } });
    }
  }

  async start(): Promise<void> {
    await this.bot.init();
    this.me = this.bot.botInfo;
    await this.registerCommandMenus()
      .then(() => console.log("[telegram] command menu registered"))
      .catch((e) => console.error("[telegram] setMyCommands failed:", e.message));
    if (!this.allowed.size && !this.openWhenEmpty) {
      console.warn(`[telegram] no allowlist configured — closed by default (pairing mode). Set TELEGRAM_ALLOWED_CHATS=<chatId> or PIBOT_TELEGRAM_OPEN=1 to allow all.`);
    }
    void this.bot
      .start({
        onStart: (me) => {
          const allowInfo = this.allowed.size ? [...this.allowed].join(",") : this.openWhenEmpty ? "any (open)" : "none (pairing mode — closed)";
          console.log(`[telegram] polling as @${me.username} · allowed chats: ${allowInfo}`);
        },
      })
      .catch((e) =>
        // grammy stops polling on source errors (409 conflict, auth, network death) and
        // settles its start() promise SILENTLY — surfacing it here is the only way a
        // dead poller is ever visible from the outside.
        console.error(`[telegram] POLLING STOPPED for bot ${this.name}:`, (e as Error).message)
      );
  }

  async stop(): Promise<void> {
    for (const timer of this.workTimers.values()) clearInterval(timer);
    this.workTimers.clear();
    await this.bot.stop();
  }

  private keyboardSent = new Set<string>();
  /** recent bot-sent card messages per chat, for stale-button sweeping */
  private cardRing = new Map<string, Array<{ messageId: number; at: number; swept?: boolean }>>();
  /** how long an untapped inline card keeps its buttons */
  private cardTtlMs: number;

  private static QUICK_KEYBOARD = {
    keyboard: [
      [{ text: "😴 Snooze 1h" }, { text: "😴 Until morning" }],
      [{ text: "☀️ Wake" }, { text: "📋 Status" }],
    ],
    resize_keyboard: true,
    // not persistent: an always-expanded keyboard pinned above the input reads as
    // clutter ("buttons always open") — non-persistent collapses when the user
    // taps the text field and stays reachable via the chevron.
    is_persistent: false,
  };

  async push(chatId: string, opts: PushOptions): Promise<TelegramReceipt | void> {
    if (this.name === "telegram:lab" && this.boundAgentId === "lab") {
      // Origin-tagged proactive output may only reach an allowlisted owner DM.
      if (/\[heartbeat\]/i.test(opts.text) && (!/^[1-9]\d*$/.test(chatId) || !this.allowed.has(chatId))) return;
      if (chatId.startsWith("-")) {
        const text = labGroupReply(opts.text);
        if (!text) return;
        opts = { ...opts, text, ...(opts.card ? { card: { ...opts.card, text: labGroupReply(opts.card.text) } } : {}) };
      }
    }
    return this.enqueue(chatId, async (): Promise<TelegramReceipt | void> => {
      const raw = stripAcpLeak(opts.text);
      // Long texts (Bot API 10.1+): rich messages carry 32k chars — well past the
      // classic 4k, so a multi-paragraph push needs no truncation or splitting as
      // long as it fits the rich limit and we can route it through sendRichMessage.
      const longFit = raw.length > TG_LIMIT;
      const text = truncate(raw, longFit ? RICH_TEXT_LIMIT : TG_LIMIT) + (raw.length > (longFit ? RICH_TEXT_LIMIT : TG_LIMIT) ? "\n\n…(truncated)" : "");
      const payload = JSON.stringify({ text, card: opts.card ?? null });
      // Dedupe key: a reply to a user turn carries its turn identity, so two identical
      // answers to two different messages both go out. A proactive push has no turn
      // and falls back to payload equality — repeated unchanged proactive output is
      // exactly the case this backstop exists for (and the only one ever observed).
      const dedupeKey = opts.dedupeKey ?? payload;
      // Durable claim BEFORE any API call: after a crash the row proves the message
      // was owed. `suppress` = already delivered (survives restarts); `review` = a
      // previous process died mid-send, so nobody knows whether it landed — that is
      // surfaced, never silently resent (bd pibot-qy88).
      const claim = this.deliveries.claim({ transport: this.name, chatId, dedupeKey, text });
      if (claim.action !== "send") {
        console.warn(
          `[telegram] (${this.name}) ${claim.action === "suppress" ? "suppressed duplicate" : "ambiguous earlier send — not resending"} to chat ${chatId}: ${payload.slice(0, 140)}`,
        );
        if (claim.action === "suppress") await this.settleIncoming(chatId); // the identical earlier copy was delivered
        return;
      }
      // first plain message in a chat attaches the persistent quick-action keyboard —
      // only the main bot; subbot chats keep their own clean slate
      let sent: unknown;
      let sentId: number | undefined;
      try {
        sent = await this.sendPushBody(chatId, text, opts, () => this.deliveries.beginAttempt(claim.id));
        sentId = messageIdOf(sent);
      } catch (e) {
        // The 👍 must never claim a delivery that did not happen: it is settled
        // BEFORE the send precisely so a wedged outbox cannot block it, which also
        // means a failed send used to leave "answered" on the user's message.
        await this.settleIncoming(chatId, "👎");
        // A definitive refusal is recorded as failed (reported at boot, never
        // resent); an ambiguous outcome stays pending so the boot replay sees it.
        if (isDefinitiveSendRefusal(e)) this.deliveries.markFailed(claim.id, errorText(e));
        throw e;
      }
      await this.settleIncoming(chatId);
      this.recordCardMessage(chatId, sentId, Boolean(opts.card) && !opts.card?.persistent);
      await this.sweepStaleCards(chatId);
      this.deliveries.markDelivered(claim.id, sentId);
      // delivery receipt for task records (bd pibot-zy70), destination-aware (bd pibot-cida);
      // nothing observable when suppressed
      return sentId !== undefined ? this.receiptFor(chatId, sent) : undefined;
    });
  }

  /** Push body: rich/legacy routing, quick-action keyboard, reply threading.
   *  Returns the raw Bot API message so the caller can derive a receipt from the ACTUAL response. */
  private async sendPushBody(chatId: string, text: string, opts: PushOptions, beforeAttempt?: () => void): Promise<unknown> {
      // Every network attempt is recorded durably BEFORE it starts: a crash from
      // here on leaves an ambiguous row for the boot report, never silence.
      const onAttempt = beforeAttempt ?? (() => {});
      // reply threading: a push can answer a specific incoming message
      const replyParams = opts.replyToMessageId
        ? { reply_parameters: { message_id: opts.replyToMessageId, allow_sending_without_reply: true } }
        : {};
      // Rich content (tables, headings) and long multi-paragraph texts route through
      // sendRichMessage (Bot API 10.1+). Legacy/self-hosted servers that 404 the
      // method fall back to classic entities — but a >4k body then cannot travel as
      // one classic message at all, so re-truncate to the classic limit in that branch.
      if (isRichTelegramContent(text) || text.length > TG_LIMIT) {
        try {
          return await this.sendTelegram(chatId, () => this.bot.api.sendRichMessage(chatId, { markdown: text }, {
            reply_markup: keyboard(opts.card),
            ...replyParams,
          }), onAttempt);
        } catch (e) {
          // 404 → legacy server (classic entities below); markup rejection → same
          // degrade as the classic path, so a formatting bug never eats a reply.
          if (!isRichUnsupported(e) && !isEntityParseError(e)) throw e;
          return await this.sendClassicMessage(chatId, text.length > TG_LIMIT ? truncate(text, TG_LIMIT) + "\n\n…(truncated)" : text, {
            reply_markup: keyboard(opts.card),
            ...replyParams,
          }, onAttempt);
        }
      } else if (!this.keyboardSent.has(chatId) && !opts.card && !this.boundAgentId && process.env.PIBOT_QUICK_KEYBOARD !== "0") {
        const sent = await this.sendClassicMessage(chatId, text, {
          reply_markup: TelegramTransport.QUICK_KEYBOARD,
          ...replyParams,
        }, onAttempt);
        this.keyboardSent.add(chatId);
        return sent;
      } else {
        return await this.sendClassicMessage(chatId, text, {
          reply_markup: keyboard(opts.card),
          ...replyParams,
        }, onAttempt);
      }
  }

  /**
   * Classic entity path with a safety net: send the converted HTML, and when
   * Telegram rejects the markup (`can't parse entities`) resend the very same
   * text with no parse_mode. Formatting is cosmetic — a dropped reply is not.
   * Real 400s (chat not found, blocked bot) still surface.
   */
  private async sendClassicMessage(chatId: string, text: string, extra: SendMessageExtra, onAttempt?: () => void): Promise<unknown> {
    try {
      return await this.sendTelegram(chatId, () => this.bot.api.sendMessage(chatId, toTelegramHtml(text), { parse_mode: "HTML", ...extra }), onAttempt);
    } catch (e) {
      if (!isEntityParseError(e)) throw e;
      console.warn(`[telegram] (${this.name}) markup rejected for chat ${chatId} — resending as plain text`);
      return await this.sendTelegram(chatId, () => this.bot.api.sendMessage(chatId, text, extra), onAttempt);
    }
  }

  private recordCardMessage(chatId: string, messageId: number | undefined, isCard: boolean): void {
    if (!messageId) return;
    const ring = this.cardRing.get(chatId) ?? [];
    ring.push({ messageId, at: Date.now(), swept: !isCard });
    while (ring.length > 24) ring.shift();
    this.cardRing.set(chatId, ring);
  }

  /** Untapped inline cards keep their buttons forever in Telegram — strip them after the TTL. */
  private async sweepStaleCards(chatId: string): Promise<void> {
    const ring = this.cardRing.get(chatId) ?? [];
    const now = Date.now();
    let cleared = 0;
    for (const entry of ring) {
      if (entry.swept) continue;
      if (now - entry.at < this.cardTtlMs) continue;
      if (cleared >= 3) break; // at most a few edits per push
      entry.swept = true;
      cleared += 1;
      try {
        await this.sendTelegram(chatId, () => this.bot.api.editMessageReplyMarkup(chatId, entry.messageId, { reply_markup: { inline_keyboard: [] } }).catch(() => {}));
      } catch { /* best effort */ }
    }
  }

  async notifyError(chatId: string, message: string): Promise<void> {
    return this.enqueue(chatId, async () => {
      const text = `⚠︎ ${truncate(message, 500)}`;
      // Notices are best effort and carry no caller dedupeKey: the durable ledger
      // keys them by their own text, which is exactly the repeat-suppression the
      // old in-memory guard provided — now surviving a restart too (bd pibot-qy88).
      const claim = this.deliveries.claim({ transport: this.name, chatId, dedupeKey: `error:${text}`, text });
      if (claim.action !== "send") return;
      try {
        await this.sendTelegram(chatId, () => this.bot.api.sendMessage(chatId, text), () => this.deliveries.beginAttempt(claim.id));
        await this.settleIncoming(chatId, "👎");
        this.deliveries.markDelivered(claim.id);
      } catch {
        // Error notices are best effort; an unconfirmed attempt stays pending so
        // the boot replay can decide, and never poisons the notice channel.
      }
    });
  }

  /**
   * Boot recovery for outbound messages (bd pibot-qy88).
   *
   * `owes()` returns messages a previous process accepted and never sent — the ones
   * that used to evaporate. `ambiguous()` returns sends whose outcome is unknown (the
   * process died mid-call) plus definitive API refusals: those are REPORTED, never
   * auto-resent, because a duplicate outbound message is worse than one human review.
   */
  deliveryRecovery(): { owed: DeliveryRow[]; ambiguous: DeliveryRow[] } {
    return { owed: this.deliveries.owed(), ambiguous: this.deliveries.ambiguous() };
  }

  /** Re-send one owed message. Only ever called on a row the ledger knows was never sent. */
  async replayOwed(row: DeliveryRow): Promise<boolean> {
    return this.enqueue(row.chatId, async () => {
      const claim = this.deliveries.claim({ transport: this.name, chatId: row.chatId, dedupeKey: row.dedupeKey, text: row.text });
      if (claim.action !== "send") return false;
      try {
        const sent = await this.sendPushBody(row.chatId, row.text, { text: row.text }, () => this.deliveries.beginAttempt(claim.id));
        this.deliveries.markDelivered(claim.id, messageIdOf(sent));
        return true;
      } catch (e) {
        if (isDefinitiveSendRefusal(e)) this.deliveries.markFailed(claim.id, errorText(e));
        else this.deliveries.markUnconfirmed(claim.id, errorText(e));
        return false;
      }
    });
  }

  private enqueue<T>(chatId: string, send: () => Promise<T>): Promise<T> {
    const previous = this.outboxByChat.get(chatId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(send);
    this.outboxByChat.set(chatId, current);
    void current.finally(() => {
      if (this.outboxByChat.get(chatId) === current) this.outboxByChat.delete(chatId);
    }).then(() => undefined, () => undefined);
    return current;
  }

  private async sendTelegram(chatId: string, send: () => Promise<unknown>, onAttempt?: () => void): Promise<unknown> {
    const waitMs = MIN_CHAT_SEND_GAP_MS - (Date.now() - (this.lastSentAtByChat.get(chatId) ?? 0));
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    for (let attempt = 0; attempt < 3; attempt++) {
      // A hung HTTP request (black-holed connection, VPN flap) must not wedge this
      // chat's outbox queue forever: each attempt is raced against a hard timeout,
      // then fails loudly so callers and logs see it.
      const limit = sendTimeoutMs();
      onAttempt?.();
      const sendP = send();
      sendP.catch(() => {}); // a call we already abandoned must not raise unhandled rejections later
      try {
        const result = await Promise.race([
          sendP,
          new Promise<never>((_, reject) => {
            const timer = setTimeout(() => reject(new Error(`telegram api call timed out after ${limit}ms (chat ${chatId})`)), limit);
            (timer as NodeJS.Timeout).unref?.();
          }),
        ]);
        this.lastSentAtByChat.set(chatId, Date.now());
        return result;
      } catch (error) {
        this.lastSentAtByChat.set(chatId, Date.now());
        const retryAfterMs = telegramRetryAfterMs(error);
        const netRetry = retryAfterMs == null && isPreConnectionNetworkError(error);
        if (retryAfterMs == null && !netRetry) throw error;
        if (attempt === 2) throw error;
        const backoff = retryAfterMs ?? NETWORK_RETRY_BACKOFF_MS[Math.min(attempt, NETWORK_RETRY_BACKOFF_MS.length - 1)]!;
        console.warn(`[telegram] (${this.name}) ${netRetry ? "network failure" : "rate limit"} sending to chat ${chatId} — retry ${attempt + 1}/2 in ${backoff}ms`);
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }
    throw new Error("telegram send exhausted retries");
  }

  /** While a turn runs: cycle the processing reaction + refresh the typing indicator. */
  setWorking(chatId: string, on: boolean): void {
    const existing = this.workTimers.get(chatId);
    if (existing) { clearInterval(existing); this.workTimers.delete(chatId); }
    if (!on || !this.reactions) return;
    const started = Date.now();
    const list = this.processingIds.get(chatId) ?? [];
    const lastId = list[list.length - 1];
    if (!lastId) return;
    let i = 0;
    const timer = setInterval(() => {
      if (!this.processingIds.get(chatId)?.length || Date.now() - started > TelegramTransport.WORK_MAX_MS) {
        clearInterval(timer);
        this.workTimers.delete(chatId);
        return;
      }
      i = (i + 1) % TelegramTransport.WORK_CYCLE.length;
      void this.setReaction(chatId, lastId, TelegramTransport.WORK_CYCLE[i]);
      void this.bot.api.sendChatAction(chatId, "typing").catch(() => {});
    }, 6_000);
    this.workTimers.set(chatId, timer);
  }

  /** Stable work badge on the last incoming message — no interval, no cycling.
   *  Dev-turn confirmation: 👀 received → 🛠 developing → 👍 answered / 👎 failed. */
  setWorkBadge(chatId: string, emoji: string): void {
    const list = this.processingIds.get(chatId) ?? [];
    const lastId = list[list.length - 1];
    if (!lastId) return;
    void this.setReaction(chatId, lastId, emoji);
  }

  setTyping(chatId: string, on: boolean): void {
    if (on) void this.bot.api.sendChatAction(chatId, "typing").catch(() => {});
  }
}
