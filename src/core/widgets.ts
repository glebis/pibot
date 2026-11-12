import * as zlib from "node:zlib";

/**
 * Bot API 10.4 HTML widgets (Nov 9 2026 changelog + /bots/widgets guide; spec copy kept at
 * agents/pibot-dev/materials/telegram-widgets-2026-11.md). Ground rules from the spec:
 * - a widget is ONE self-contained HTML document (inline CSS/JS, images only as data:/SVG),
 *   ≤32768 bytes raw and ≤4096 bytes after zlib level-9 compression, with NO network access;
 * - the widget never writes state: it reads TelegramWidget.chatData / .publicData and asks the
 *   bot with TelegramWidget.request(data) (≤64 bytes) → a widget_query update;
 * - the bot answers with answerWidgetQuery (≤1024 bytes) and changes state ONLY through
 *   editMessageWidgetData — an answer never changes the widget's state;
 * - production bots can currently send widgets to PRIVATE chats only;
 * - unknown/foreign widgets must never be touched: every mutation is gated on our demo marker.
 */

export const WIDGET_HTML_MAX_BYTES = 32_768;
export const WIDGET_HTML_COMPRESSED_MAX_BYTES = 4_096;
export const WIDGET_STATE_MAX_BYTES = 1_024;
export const WIDGET_REQUEST_MAX_BYTES = 64;
/** One live probe card per chat per window — repeated demo requests must not stack identical cards. */
export const WIDGET_DEMO_COOLDOWN_MS = 10 * 60_000;

/** Marker inside the chat_data of every demo card the bot sends. A widget_query is handled
 *  only when the stored state for that message carries this marker — foreign widgets (including
 *  anything another bot sent or data the client invented) are never mutated or answered. */
export const WIDGET_DEMO_MARKER = "pibot-widget-demo";

/** What the transport hands to core when a raw Bot API update carries widget_query (flat fields
 *  per the WidgetQuery type; chat/message_id are optional — inline-mode queries have neither). */
export interface WidgetQueryEvent {
  id: string;
  chatId: string;
  messageId?: number;
  data: string;
  senderId: string;
}

/** Pull the widget_query payload out of a raw (untyped) Bot API update. Undefined otherwise. */
export function extractWidgetQuery(u: unknown): WidgetQueryEvent | undefined {
  const wq = (u as { widget_query?: { id?: string; data?: string; from?: { id?: number }; chat?: { id?: number }; message_id?: number } }).widget_query;
  if (!wq || (wq.id === undefined && wq.data === undefined)) return undefined;
  const chatId = wq.chat?.id;
  return {
    id: String(wq.id ?? ""),
    chatId: chatId === undefined || chatId === null ? "" : String(chatId),
    messageId: typeof wq.message_id === "number" ? wq.message_id : undefined,
    data: typeof wq.data === "string" ? wq.data : "",
    senderId: String(wq.from?.id ?? ""),
  };
}

export interface WidgetDemoState {
  demo: string;
  /** pings so far */
  n: number;
  /** ISO timestamp of the last handled ping */
  at: string;
}

export function initialWidgetDemoState(): string {
  return JSON.stringify({ demo: WIDGET_DEMO_MARKER, n: 0, at: "" } satisfies WidgetDemoState);
}

/** Parse chat_data into a demo state — undefined unless it is exactly one of ours. */
export function parseWidgetDemoState(chatData: string | null | undefined): WidgetDemoState | undefined {
  if (!chatData) return undefined;
  try {
    const s = JSON.parse(chatData) as Partial<WidgetDemoState>;
    if (s.demo !== WIDGET_DEMO_MARKER) return undefined;
    if (typeof s.n !== "number" || !Number.isInteger(s.n) || s.n < 0 || s.n > 1_000_000) return undefined;
    if (s.at !== "" && typeof s.at !== "string") return undefined;
    return { demo: WIDGET_DEMO_MARKER, n: s.n, at: s.at };
  } catch {
    return undefined;
  }
}

/** Bump the demo state (bot handles one "ping"). Never overflows the 1 KiB state cap. */
export function bumpWidgetDemoState(chatData: string | null | undefined, atIso: string): { state: WidgetDemoState | undefined; next: string | undefined } {
  const state = parseWidgetDemoState(chatData);
  if (!state) return { state: undefined, next: undefined };
  const next = JSON.stringify({ ...state, n: state.n + 1, at: atIso } satisfies WidgetDemoState);
  if (Buffer.byteLength(next, "utf8") > WIDGET_STATE_MAX_BYTES) return { state, next: undefined };
  return { state, next: next ? next : undefined };
}

/** Accept a widget request only if it is a byte-legal demo request. */
export function widgetRequestOk(data: string): boolean {
  return typeof data === "string" && data.length > 0 && Buffer.byteLength(data, "utf8") <= WIDGET_REQUEST_MAX_BYTES;
}

/**
 * The demo card: one self-contained HTML document (inline CSS/JS only, no network). Reads its
 * chat state, renders a ping counter, and asks the bot with request("ping") from the tap — the
 * answer promise is resolved by the bot, while the state change arrives as chatDataChanged.
 */
export function buildWidgetDemoHtml(): string {
  return `<h3>Widget probe</h3>
<p>A live card the bot can update in place.</p>
<p id="v">loading…</p>
<p id="t" style="color:var(--tg-theme-hint-color);"></p>
<button id="ping">Ping the bot</button>
<script>
var W = TelegramWidget;
function render() {
  var v = document.getElementById("v"), t = document.getElementById("t");
  var d = null;
  try { d = JSON.parse(W.chatData || ""); } catch (e) {}
  if (d && typeof d.n === "number") {
    v.textContent = "Pings handled: " + d.n;
    t.textContent = d.at ? "last: " + (new Date(d.at)).toLocaleString() : "not pinged yet";
  } else { v.textContent = "waiting for state…"; t.textContent = ""; }
}
render();
W.onEvent("chatDataChanged", render);
document.getElementById("ping").addEventListener("click", function () {
  W.request("ping").then(function () {},
    function (e) { document.getElementById("v").textContent = "ask failed: " + (e && e.code ? e.code : "?"); });
});
</script>`;
}

/** True when the demo card stays inside both spec caps (raw bytes and zlib level-9). */
export function widgetHtmlWithinCaps(html: string): boolean {
  if (Buffer.byteLength(html, "utf8") > WIDGET_HTML_MAX_BYTES) return false;
  return zlib.deflateSync(Buffer.from(html, "utf8"), { level: 9 }).length <= WIDGET_HTML_COMPRESSED_MAX_BYTES;
}
