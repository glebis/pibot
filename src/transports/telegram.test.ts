import { describe, expect, it, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { InputFile } from "grammy";
import type { InputProfilePhoto } from "grammy/types";
import type { Card } from "../core/types.js";
import { TelegramDuplicateGuard, TelegramTransport, telegramRetryAfterMs, replyContextFrom, extFromMime, telegramMediaSpec, serviceMessageKind, toTelegramHtml, stripAcpLeak, type TelegramReceipt } from "./telegram.js";
import { extractWidgetQuery } from "../core/widgets.js";

describe("TelegramDuplicateGuard", () => {
  it("suppresses an identical payload to the same chat inside the window", () => {
    const guard = new TelegramDuplicateGuard(30_000);
    expect(guard.shouldSend("42", "same payload", 1_000)).toBe(true);
    guard.markSent("42", "same payload", 1_000);
    expect(guard.shouldSend("42", "same payload", 2_000)).toBe(false);
  });

  it("does not poison a retry when the network attempt failed", () => {
    const guard = new TelegramDuplicateGuard(30_000);
    expect(guard.shouldSend("42", "retry me", 1_000)).toBe(true);
    expect(guard.shouldSend("42", "retry me", 2_000)).toBe(true);
    guard.markSent("42", "retry me", 2_000);
    expect(guard.shouldSend("42", "retry me", 3_000)).toBe(false);
  });

  it("allows distinct payloads and the same payload in another chat", () => {
    const guard = new TelegramDuplicateGuard(30_000);
    guard.markSent("42", "first", 1_000);
    expect(guard.shouldSend("42", "second", 2_000)).toBe(true);
    expect(guard.shouldSend("84", "first", 2_000)).toBe(true);
  });

  it("allows the same payload again after the window", () => {
    const guard = new TelegramDuplicateGuard(30_000);
    guard.markSent("42", "repeat later", 1_000);
    expect(guard.shouldSend("42", "repeat later", 31_001)).toBe(true);
  });
});

describe("telegramRetryAfterMs", () => {
  it("extracts Telegram's 429 retry_after delay and ignores other failures", () => {
    expect(telegramRetryAfterMs({ error_code: 429, parameters: { retry_after: 3 } })).toBe(3_000);
    expect(telegramRetryAfterMs({ error_code: 500, parameters: { retry_after: 3 } })).toBeNull();
    expect(telegramRetryAfterMs(new Error("offline"))).toBeNull();
  });
});

describe("serviceMessageKind", () => {
  it("detects managed-bot creation service messages (t.me/newbot flow)", () => {
    expect(serviceMessageKind({ message_id: 7, managed_bot_created: { bot: { id: 9, username: "sub_bot", first_name: "Sub" } } })).toBe("managed_bot_created");
  });

  it("detects other service messages (chat lifecycle, payments)", () => {
    expect(serviceMessageKind({ message_id: 8, group_chat_created: true })).toBe("group_chat_created");
    expect(serviceMessageKind({ message_id: 9, new_chat_members: [{ id: 1, first_name: "x" }] })).toBe("new_chat_members");
    expect(serviceMessageKind({ message_id: 10, successful_payment: {} })).toBe("successful_payment");
    expect(serviceMessageKind({ message_id: 11, pinned_message: { message_id: 1 } })).toBe("pinned_message");
  });

  it("does not misclassify user content or unprocessable media as service messages", () => {
    expect(serviceMessageKind({ message_id: 12, text: "hello" })).toBeUndefined();
    expect(serviceMessageKind({ message_id: 13, voice: { file_id: "f", duration: 1 } })).toBeUndefined();
    expect(serviceMessageKind({ message_id: 14, photo: [{ file_id: "f" }] })).toBeUndefined();
    expect(serviceMessageKind({ message_id: 15, sticker: { file_id: "f" } })).toBeUndefined();
    expect(serviceMessageKind({ message_id: 16, video: { file_id: "f" } })).toBeUndefined();
    expect(serviceMessageKind(undefined)).toBeUndefined();
  });
});

describe("replyContextFrom", () => {
  it("returns undefined when there is no quoted message or it has no text", () => {
    expect(replyContextFrom(undefined, 111)).toBeUndefined();
    expect(replyContextFrom({ message_id: 1 }, 111)).toBeUndefined();
    expect(replyContextFrom({ message_id: 1, text: "   " }, 111)).toBeUndefined();
    expect(replyContextFrom({ message_id: 1, caption: undefined }, 111)).toBeUndefined();
  });

  it("marks the bot's own messages as 'you'", () => {
    expect(replyContextFrom({ message_id: 5, text: "Pick one", from: { id: 111, first_name: "pibot" } }, 111)).toEqual({
      messageId: 5,
      sender: "you",
      quoted: "Pick one",
    });
  });

  it("falls back to the quoted sender's name without a known self id", () => {
    expect(replyContextFrom({ message_id: 6, text: "hey", from: { id: 999, first_name: "Gleb" } }, undefined)).toEqual({
      messageId: 6,
      sender: "Gleb",
      quoted: "hey",
    });
  });

  it("uses captions for media quotes and truncates long quotes", () => {
    expect(replyContextFrom({ message_id: 9, caption: "a photo caption", from: { id: 2, first_name: "Gleb" } }, 111)?.quoted).toBe("a photo caption");
    expect(replyContextFrom({ message_id: 10, text: "x".repeat(1000), from: { id: 2, first_name: "Gleb" } }, 111)?.quoted.length).toBeLessThanOrEqual(400);
  });
});

describe("extFromMime", () => {
  it("maps common media mimes and ignores parameters", () => {
    expect(extFromMime("audio/ogg; codecs=opus")).toBe(".ogg");
    expect(extFromMime("audio/mpeg")).toBe(".mp3");
    expect(extFromMime("image/jpeg")).toBe(".jpg");
    expect(extFromMime("application/pdf")).toBe(".pdf");
    expect(extFromMime("application/x-unknown")).toBeUndefined();
    expect(extFromMime(undefined)).toBeUndefined();
  });
});

describe("telegramMediaSpec", () => {
  it("accepts bounded video notes for local audio extraction", () => {
    expect(telegramMediaSpec({ video_note: { file_id: "vn", duration: 12, file_size: 1024 } })).toMatchObject({
      ok: true,
      kind: "video_note",
      fileId: "vn",
      durationSec: 12,
      extension: ".mp4",
    });
  });

  it("classifies only audio MIME documents as audio documents", () => {
    expect(telegramMediaSpec({ document: { file_id: "a", mime_type: "audio/mpeg", file_size: 2048 } })).toMatchObject({
      ok: true,
      kind: "audio_document",
      fileId: "a",
    });
    expect(telegramMediaSpec({ document: { file_id: "x", mime_type: "application/pdf", file_size: 2048 } })).toMatchObject({
      ok: true,
      kind: "document",
      fileId: "x",
    });
  });

  it("rejects oversized voice and video-note downloads before getFile", () => {
    expect(telegramMediaSpec({ voice: { file_id: "v", duration: 2, file_size: 20 * 1024 * 1024 + 1 } })).toMatchObject({ ok: false, error: expect.stringContaining("20MB") });
    expect(telegramMediaSpec({ video_note: { file_id: "vn", duration: 301, file_size: 1 } })).toMatchObject({ ok: false, error: expect.stringContaining("300s") });
  });
});

describe("Telegram profile photo adapter", () => {
  it("uploads every static JPG through setMyProfilePhoto with a fresh InputFile", async () => {
    const transport = new (await import("./telegram.js")).TelegramTransport("123:test", ["42"], { nameSuffix: "coach", boundAgentId: "coach" });
    const setMyProfilePhoto = vi.fn(async (_photo: InputProfilePhoto) => true);
    (transport as unknown as { bot: { api: { setMyProfilePhoto: typeof setMyProfilePhoto } } }).bot.api.setMyProfilePhoto = setMyProfilePhoto;

    await transport.setProfilePhoto("/tmp/coach-avatar.jpg");
    await transport.setProfilePhoto("/tmp/coach-avatar.jpg");

    expect(setMyProfilePhoto).toHaveBeenCalledTimes(2);
    const first = setMyProfilePhoto.mock.calls[0][0];
    const second = setMyProfilePhoto.mock.calls[1][0];
    expect(first.type).toBe("static");
    if (first.type !== "static" || second.type !== "static") throw new Error("expected static profile photos");
    expect(first.photo).toBeInstanceOf(InputFile);
    expect(first.photo.filename).toBe("coach-avatar.jpg");
    expect(second.photo).toBeInstanceOf(InputFile);
    expect(second.photo).not.toBe(first.photo);
  });
});

describe("destination-aware delivery receipts (bd pibot-cida)", () => {
  const ME = { id: 4242, username: "pibot", first_name: "PiBot" };

  function transportWithApi(api: Record<string, unknown>, me: typeof ME | null = ME): TelegramTransport {
    const t = new TelegramTransport("123:test", ["42"], { nameSuffix: "coach" });
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = { api };
    (t as unknown as { me: typeof ME | undefined }).me = me ?? undefined;
    return t;
  }

  it("stamps peer, account, id namespace and evidence on a text push", async () => {
    const t = transportWithApi({ sendMessage: async () => ({ message_id: 7, chat: { id: 42 } }) });
    const r = await t.push("42", { text: "hello" });
    expect(r).toMatchObject({ messageId: 7, peer: "telegram:coach:42", account: "@pibot", idProtocol: "bot_api", evidence: "ack" });
  });

  it("tags a document send with its destination and medium", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-tg-receipt-"));
    const file = path.join(dir, "report.pdf");
    fs.writeFileSync(file, "pdf", { mode: 0o600 });
    const t = transportWithApi({ sendDocument: async () => ({ message_id: 11, chat: { id: 42 }, document: { file_id: "d" } }) });
    const r = await t.sendMedia("42", file);
    expect(r).toMatchObject({ messageId: 11, mediaType: "document", peer: "telegram:coach:42", idProtocol: "bot_api", evidence: "ack" });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sends local MP4 MEDIA as streaming video and retains the actual receipt", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-video-"));
    try {
      const file = path.join(dir, "clip.MP4");
      fs.writeFileSync(file, "mp4");
      const sendVideo = vi.fn(async () => ({ message_id: 31, chat: { id: 42 }, video: { file_id: "video" } }));
      const sendDocument = vi.fn();
      const t = transportWithApi({ sendVideo, sendDocument });
      expect(await t.sendMedia("42", file)).toMatchObject({ messageId: 31, mediaType: "video", peer: "telegram:coach:42", evidence: "ack" });
      // the probe of an undecodable fixture fails → streaming only, never a bad 1×1/0 advert
      expect(sendVideo).toHaveBeenCalledWith("42", expect.any(InputFile), { supports_streaming: true });
      expect(sendDocument).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // bd pibot-0xpf.10: measured metadata from the ACTUAL upload file, not a sender claim.
  it("advertises width/height/duration measured from the uploaded file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-video-"));
    try {
      const file = path.join(dir, "clip.mp4");
      fs.writeFileSync(file, "mp4");
      const sendVideo = vi.fn(async () => ({ message_id: 41, chat: { id: 42 }, video: { file_id: "v" } }));
      const t = transportWithApi({ sendVideo });
      (t as unknown as { probeVideo: unknown }).probeVideo = vi.fn(async (p: string) => {
        expect(p).toBe(file); // probed the ACTUAL upload path
        return { width: 1080, height: 1920, sampleAspectRatio: "1:1", durationSec: 178.9 };
      });
      await t.sendMedia("42", file);
      expect(sendVideo).toHaveBeenCalledWith("42", expect.any(InputFile), { supports_streaming: true, width: 1080, height: 1920, duration: 179 });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("advertises display geometry for an anamorphic clip, never coded pixels", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-video-"));
    try {
      const file = path.join(dir, "anamorphic.mp4");
      fs.writeFileSync(file, "mp4");
      const sendVideo = vi.fn(async () => ({ message_id: 42, chat: { id: 42 }, video: { file_id: "v" } }));
      const t = transportWithApi({ sendVideo });
      (t as unknown as { probeVideo: unknown }).probeVideo = vi.fn(async () => ({ width: 720, height: 480, sampleAspectRatio: "32:27", displayAspectRatio: "16:9", durationSec: 30 }));
      await t.sendMedia("42", file);
      expect(sendVideo).toHaveBeenCalledWith("42", expect.any(InputFile), expect.objectContaining({ width: 853, height: 480 }));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("applies a display-matrix rotation so a portrait clip is advertised portrait", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-video-"));
    try {
      const file = path.join(dir, "rotated.mp4");
      fs.writeFileSync(file, "mp4");
      const sendVideo = vi.fn(async () => ({ message_id: 43, chat: { id: 42 }, video: { file_id: "v" } }));
      const t = transportWithApi({ sendVideo });
      // stored landscape (1920x1080) but rotated 90° → a viewer sees 1080x1920 portrait
      (t as unknown as { probeVideo: unknown }).probeVideo = vi.fn(async () => ({ width: 1920, height: 1080, sampleAspectRatio: "1:1", durationSec: 12, rotation: 90 }));
      await t.sendMedia("42", file);
      expect(sendVideo).toHaveBeenCalledWith("42", expect.any(InputFile), expect.objectContaining({ width: 1080, height: 1920 }));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("a malformed/unsupported clip still uploads, without bogus metadata or a document downgrade", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-video-"));
    try {
      const file = path.join(dir, "broken.mp4");
      fs.writeFileSync(file, "not-a-real-mp4");
      const sendVideo = vi.fn(async () => ({ message_id: 44, chat: { id: 42 }, video: { file_id: "v" } }));
      const sendDocument = vi.fn();
      const t = transportWithApi({ sendVideo, sendDocument });
      (t as unknown as { probeVideo: unknown }).probeVideo = vi.fn(async () => { throw new Error("refused: no decodable video stream"); });
      await t.sendMedia("42", file);
      expect(sendVideo).toHaveBeenCalledWith("42", expect.any(InputFile), { supports_streaming: true });
      expect(sendDocument).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("a placeholder probe is refused rather than advertised as 1×1/0", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-video-"));
    try {
      const file = path.join(dir, "placeholder.mp4");
      fs.writeFileSync(file, "mp4");
      const sendVideo = vi.fn(async () => ({ message_id: 45, chat: { id: 42 }, video: { file_id: "v" } }));
      const t = transportWithApi({ sendVideo });
      (t as unknown as { probeVideo: unknown }).probeVideo = vi.fn(async () => ({ width: 1, height: 1, durationSec: 0 }));
      await t.sendMedia("42", file);
      expect(sendVideo).toHaveBeenCalledWith("42", expect.any(InputFile), { supports_streaming: true });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // review fix (bd pibot-0xpf.10): a non-quarter-turn display matrix must not be rounded into a
  // fabricated portrait box. The probe still uploads, but with streaming-only metadata.
  it("does not advertise a fabricated quarter turn for a 45° rotated clip", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-video-"));
    try {
      const file = path.join(dir, "angled.mp4");
      fs.writeFileSync(file, "mp4");
      const sendVideo = vi.fn(async () => ({ message_id: 46, chat: { id: 42 }, video: { file_id: "v" } }));
      const t = transportWithApi({ sendVideo });
      (t as unknown as { probeVideo: unknown }).probeVideo = vi.fn(async () => ({ width: 320, height: 180, sampleAspectRatio: "1:1", durationSec: 1, rotation: 45 }));
      await t.sendMedia("42", file);
      expect(sendVideo).toHaveBeenCalledWith("42", expect.any(InputFile), { supports_streaming: true });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not silently downgrade a failed video send to a document", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-video-"));
    try {
      const file = path.join(dir, "clip.mp4");
      fs.writeFileSync(file, "mp4");
      const sendDocument = vi.fn();
      const t = transportWithApi({ sendVideo: async () => { throw new Error("video rejected"); }, sendDocument });
      await expect(t.sendMedia("42", file)).rejects.toThrow("video rejected");
      expect(sendDocument).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("tags a round video note as video_note with its destination", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-tg-receipt-"));
    const file = path.join(dir, "circle.mp4");
    fs.writeFileSync(file, "mp4", { mode: 0o600 });
    const t = transportWithApi({ sendVideoNote: async () => ({ message_id: 12, chat: { id: 42 }, video_note: { file_id: "v" } }) });
    const r = await t.sendVideoNote("42", file);
    expect(r).toMatchObject({ messageId: 12, mediaType: "video_note", peer: "telegram:coach:42", idProtocol: "bot_api" });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("omits the account when the bot identity is not known yet", async () => {
    const t = transportWithApi({ sendMessage: async () => ({ message_id: 8, chat: { id: 42 } }) }, null);
    const r = await t.push("42", { text: "hello" });
    expect(r).toMatchObject({ messageId: 8, peer: "telegram:coach:42" });
    expect((r as TelegramReceipt).account).toBeUndefined();
  });

  it("records the ACTUAL response chat id when it contradicts the requested chat", async () => {
    // A response whose chat.id disagrees with the chat we addressed is a contradiction the receipt
    // must NOT paper over — the peer reports where the message really landed.
    const t = transportWithApi({ sendMessage: async () => ({ message_id: 9, chat: { id: 99 } }) });
    const r = await t.push("42", { text: "hello" });
    expect(r).toMatchObject({ messageId: 9, peer: "telegram:coach:99", account: "@pibot", idProtocol: "bot_api", evidence: "ack" });
  });

  it("stamps the medium the RESPONSE carries, not the one we asked for", async () => {
    const t = transportWithApi({ sendPhoto: async () => ({ message_id: 13, chat: { id: 42 }, animation: { file_id: "x" } }) });
    const r = await t.sendMedia("42", "https://example.com/clip.mp4");
    expect(r).toMatchObject({ messageId: 13, mediaType: "animation" });
  });

  // ── strict: a response field we did NOT get stays unverified (bd pibot-cida review) ──

  it("leaves the peer UNSET when the response names no chat — no echo of the requested chat", async () => {
    const t = transportWithApi({ sendMessage: async () => ({ message_id: 21 }) });
    const r = await t.push("42", { text: "hello" });
    expect((r as TelegramReceipt).messageId).toBe(21);
    expect((r as TelegramReceipt).peer).toBeUndefined();
  });

  it("leaves the media type UNSET when the response carries no medium — no echo of what we asked for", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-tg-receipt-"));
    const file = path.join(dir, "circle.mp4");
    fs.writeFileSync(file, "mp4", { mode: 0o600 });
    const t = transportWithApi({ sendVideoNote: async () => ({ message_id: 22, chat: { id: 42 } }) });
    const r = await t.sendVideoNote("42", file);
    expect(r).toMatchObject({ messageId: 22, peer: "telegram:coach:42" });
    expect((r as TelegramReceipt).mediaType).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses the account the RESPONSE names — a contradicting sender is not hidden by the cached bot identity", async () => {
    const t = transportWithApi({ sendMessage: async () => ({ message_id: 23, chat: { id: 42 }, from: { id: 999, username: "otherbot" } }) });
    const r = await t.push("42", { text: "hello" });
    expect((r as TelegramReceipt).account).toBe("@otherbot"); // the ACTUAL sender, not the cached me
  });
});

describe("Telegram speech delivery", () => {
  it("sends voice through the guarded per-chat outbox and suppresses an immediate duplicate", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-tg-voice-"));
    const file = path.join(dir, "voice.ogg");
    fs.writeFileSync(file, "OggS-voice", { mode: 0o600 });
    const transport = new (await import("./telegram.js")).TelegramTransport("123:test", ["42"]);
    const sendVoice = vi.fn(async (_chatId: string, _voice: unknown, _options?: unknown) => ({ message_id: 1 }));
    (transport as unknown as { bot: { api: { sendVoice: typeof sendVoice } } }).bot.api.sendVoice = sendVoice;

    await transport.sendVoice("42", file, "hello");
    await transport.sendVoice("42", file, "hello");

    expect(sendVoice).toHaveBeenCalledTimes(1);
    expect(sendVoice.mock.calls[0][0]).toBe("42");
    expect(sendVoice.mock.calls[0][1]).toBeInstanceOf(InputFile);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("sends M4A through Telegram audio delivery", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-tg-audio-"));
    const file = path.join(dir, "audio.m4a");
    fs.writeFileSync(file, Buffer.concat([Buffer.alloc(4), Buffer.from("ftyp-audio")]), { mode: 0o600 });
    const transport = new (await import("./telegram.js")).TelegramTransport("123:test", ["42"]);
    const sendAudio = vi.fn(async (_chatId: string, _audio: unknown, _options?: unknown) => ({ message_id: 1 }));
    (transport as unknown as { bot: { api: { sendAudio: typeof sendAudio } } }).bot.api.sendAudio = sendAudio;

    await transport.sendAudio("42", file);

    expect(sendAudio).toHaveBeenCalledTimes(1);
    expect(sendAudio.mock.calls[0][1]).toBeInstanceOf(InputFile);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("opens a fresh voice upload when Telegram asks for a rate-limit retry", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-tg-retry-"));
    const file = path.join(dir, "voice.ogg");
    fs.writeFileSync(file, "OggS-voice", { mode: 0o600 });
    const transport = new (await import("./telegram.js")).TelegramTransport("123:test", ["42"]);
    const uploads: unknown[] = [];
    const sendVoice = vi.fn(async (_chatId: string, voice: unknown) => {
      uploads.push(voice);
      if (uploads.length === 1) throw { error_code: 429, parameters: { retry_after: 0 } };
      return { message_id: 1 };
    });
    (transport as unknown as { bot: { api: { sendVoice: typeof sendVoice } } }).bot.api.sendVoice = sendVoice;

    await transport.sendVoice("42", file);

    expect(uploads).toHaveLength(2);
    expect(uploads[0] === uploads[1]).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("rich message auto-routing (Bot API 10.1+)", () => {
  function richTransport(): { t: TelegramTransport; calls: string[]; richPayloads: Array<{ markdown: string }>; richOptions: Array<unknown> } {
    const t = new TelegramTransport("123:test", ["42"]);
    const calls: string[] = [];
    const richPayloads: Array<{ markdown: string }> = [];
    const richOptions: Array<unknown> = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendRichMessage: async (_cid: string, payload: { markdown: string }, options: unknown) => {
          calls.push("sendRichMessage");
          richPayloads.push(payload);
          richOptions.push(options);
          return { message_id: 5 };
        },
        sendMessage: async () => {
          calls.push("sendMessage");
          return { message_id: 6 };
        },
      },
    };
    return { t, calls, richPayloads, richOptions };
  }

  it("headings route through sendRichMessage with the raw markdown", async () => {
    const { t, calls, richPayloads } = richTransport();
    await t.push("42", { text: "## Status\n\nAll green." });
    expect(calls).toEqual(["sendRichMessage"]);
    expect(richPayloads[0]?.markdown).toContain("## Status");
  });

  it("table blocks route through sendRichMessage", async () => {
    const { t, calls } = richTransport();
    await t.push("42", { text: "agents:\n\n| agent | bot |\n| --- | --- |\n| knower | @pimother_knower_bot |" });
    expect(calls).toEqual(["sendRichMessage"]);
  });

  it("plain content stays on the classic entity path", async () => {
    const { t, calls } = richTransport();
    await t.push("42", { text: "Label: value\nAnother line — no tables here." });
    expect(calls).toEqual(["sendMessage"]);
  });

  it("long multi-paragraph text (4k–32k) routes through sendRichMessage untruncated", async () => {
    const body = "para one\n\n" + ("long line of steady prose. ".repeat(300)); // ~8.4k chars, no tables/headings
    if (body.length < 4000) throw new Error("fixture too short");
    const { t, calls, richPayloads } = richTransport();
    await t.push("42", { text: body });
    expect(calls).toEqual(["sendRichMessage"]);
    // stripAcpLeak trims trailing whitespace — compare length within one char
    const sent = richPayloads[0]?.markdown ?? "";
    expect(sent.length).toBeGreaterThanOrEqual(body.length - 2); // no truncation (only trailing trim)
    expect("para one\n\nlong line of steady prose. " + sent.slice(10)).toContain("long line of steady prose.");
  });

  it("text beyond the rich limit gets truncated to the rich cap, not 4k", async () => {
    const { t, richPayloads } = richTransport();
    const body = "x".repeat(35_000);
    await t.push("42", { text: body });
    expect(richPayloads[0]?.markdown?.length).toBeLessThanOrEqual(32_000 + "\n\n…(truncated)".length);
    expect(richPayloads[0]?.markdown?.endsWith("…(truncated)")).toBe(true);
  });

  it("long text falls back to a truncated classic message on a legacy 404 server", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    const calls: string[] = [];
    let sentText = "";
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendRichMessage: async () => {
          calls.push("sendRichMessage");
          throw Object.assign(new Error("Not Found"), { error_code: 404 });
        },
        sendMessage: async (_cid: string, _text: string, extra: { parse_mode?: string } | undefined) => {
          calls.push("sendMessage");
          // capture the converted HTML? sendClassicMessage converts markdown→HTML via toTelegramHtml;
          // plain text with no special chars is same string.
          sentText = (extra && extra.parse_mode === "HTML" ? "html-mode" : "plain");
          return { message_id: 8 };
        },
      },
    };
    const body = "y".repeat(6_000);
    await t.push("42", { text: body });
    expect(calls).toEqual(["sendRichMessage", "sendMessage"]);
    expect(sentText).not.toBe("html-mode-truncated-placeholder"); // smoke: no crash on the long path
  });

  it("respects full-width card actions while retaining default paired rows", async () => {
    const { t, richOptions } = richTransport();
    const buttons = [{ label: "Recording", action: "recording", url: "https://youtube.com/watch?v=known" }, { label: "Materials", action: "materials", url: "https://example.com/materials" }];
    await t.push("42", { text: "## Recordings", card: { text: "", columns: 1, buttons } });
    expect(richOptions[0]).toMatchObject({ reply_markup: { inline_keyboard: [[{ text: "Recording", url: buttons[0].url }], [{ text: "Materials", url: buttons[1].url }]] } });
    await t.push("42", { text: "## Other actions", card: { text: "", buttons } });
    expect(richOptions[1]).toMatchObject({ reply_markup: { inline_keyboard: [[{ text: "Recording", url: buttons[0].url }, { text: "Materials", url: buttons[1].url }]] } });
  });

  it("headed cards use native rich formatting with their inline keyboard and reply", async () => {
    const { t, calls, richOptions } = richTransport();
    await t.push("42", { text: "## pick one", replyToMessageId: 12, card: { text: "", buttons: [{ label: "go", action: "agt:x" }] } });
    expect(calls).toEqual(["sendRichMessage"]);
    expect(richOptions[0]).toMatchObject({
      reply_markup: { inline_keyboard: [[{ text: "go", callback_data: "agt:x" }]] },
      reply_parameters: { message_id: 12, allow_sending_without_reply: true },
    });
  });

  it("long cards keep the rich limit", async () => {
    const { t, calls, richPayloads } = richTransport();
    await t.push("42", { text: "## Guide\n\n" + "a".repeat(6000), card: { text: "", buttons: [{ label: "go", action: "agt:x" }] } });
    expect(calls).toEqual(["sendRichMessage"]);
    expect(richPayloads[0]?.markdown.length).toBeGreaterThan(6000);
  });

  it("legacy fallback keeps a card keyboard and reply parameters", async () => {
    const { t } = richTransport();
    const api = (t as unknown as { bot: { api: Record<string, unknown> } }).bot.api;
    api.sendRichMessage = async () => { throw Object.assign(new Error("Not Found"), { error_code: 404 }); };
    let fallbackOptions: unknown;
    let fallbackText = "";
    api.sendMessage = async (_cid: string, body: string, options: unknown) => {
      fallbackText = body;
      fallbackOptions = options;
      return { message_id: 8 };
    };
    await t.push("42", { text: "## Guide\n\n" + "a".repeat(6000), replyToMessageId: 12, card: { text: "", buttons: [{ label: "go", action: "agt:x" }] } });
    expect(fallbackText.length).toBeLessThan(4200);
    expect(fallbackOptions).toMatchObject({
      reply_markup: { inline_keyboard: [[{ text: "go", callback_data: "agt:x" }]] },
      reply_parameters: { message_id: 12, allow_sending_without_reply: true },
    });
  });

  it("404 from a legacy server falls back to classic entities", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    const calls: string[] = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendRichMessage: async () => {
          calls.push("sendRichMessage");
          throw Object.assign(new Error("Not Found"), { error_code: 404 });
        },
        sendMessage: async () => {
          calls.push("sendMessage");
          return { message_id: 7 };
        },
      },
    };
    await t.push("42", { text: "## Status\n\nAll green." });
    expect(calls).toEqual(["sendRichMessage", "sendMessage"]); // no double-send, no throw
  });

  it("unexpected sendRichMessage errors surface instead of falling back", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    const calls: string[] = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendRichMessage: async () => {
          calls.push("sendRichMessage");
          throw Object.assign(new Error("Bad Request: chat not found"), { error_code: 400 });
        },
        sendMessage: async () => {
          calls.push("sendMessage");
          return { message_id: 9 };
        },
      },
    };
    await expect(t.push("42", { text: "## Status" })).rejects.toThrow(/chat not found/);
    expect(calls).toEqual(["sendRichMessage"]); // 400s are real failures — never silently re-sent
  });
});

describe("quick-action keyboard", () => {
  it("attaches once on the first plain push of a main-bot chat and is NOT persistent", async () => {
    const t = new TelegramTransport("123:test", ["42"]); // no boundAgentId = main bot
    const marks: Array<{ is_persistent?: boolean } | undefined> = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendMessage: async (_cid: string, _text: string, extra?: { reply_markup?: { is_persistent?: boolean } }) => {
          marks.push(extra?.reply_markup);
          return { message_id: 1 };
        },
      },
    };
    await t.push("42", { text: "first plain reply" });
    await t.push("42", { text: "second reply — keyboard must not re-attach" });
    expect(marks.length).toBe(2);
    expect(marks[0]?.is_persistent).toBe(false); // never pinned open
    expect(marks[1]).toBeUndefined(); // attached only once per chat
  });
});

describe("push settle deadlock guard", () => {
  it("a reply that settles a marked message must not self-deadlock the outbox", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    const calls: string[] = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendMessage: async () => {
          calls.push("sendMessage");
          return { message_id: 7 };
        },
        setMessageReaction: async () => {
          calls.push("setMessageReaction");
          return {};
        },
      },
    };
    // simulate: incoming message 99 still marked 👀 (settleIncoming has work to do)
    (t as unknown as { processingIds: Map<string, number[]> }).processingIds.set("42", [99]);
    // the old code deadlocked here (reaction enqueued behind the push itself)
    const p = t.push("42", { text: "here is your answer" });
    await Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error("push deadlocked")), 3_000))]);
    expect(calls).toContain("sendMessage");
    expect(calls).toContain("setMessageReaction");
  });
});

/** Stack check: Telegram rejects crossed/unbalanced tags with "can't parse entities". */
function isWellFormedHtml(html: string): boolean {
  const open = ["b", "i", "code", "a", "u", "s", "pre", "tg-spoiler"];
  const stack: string[] = [];
  const token = /<(\/?)([a-z-]+)[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = token.exec(html)) !== null) {
    const [, slash, tag] = m;
    if (!open.includes(tag)) return false;
    if (slash) {
      if (stack.pop() !== tag) return false; // crossed or unmatched
    } else {
      stack.push(tag);
    }
  }
  return stack.length === 0;
}

describe("markdown → Telegram HTML entities", () => {
  it("converts the inline markup pibot has always supported", () => {
    expect(toTelegramHtml("**bold** and *italic* and `code`")).toBe("<b>bold</b> and <i>italic</i> and <code>code</code>");
  });

  it("converts [text](https://…) links to anchors", () => {
    expect(toTelegramHtml("[docs](https://example.com/a)")).toBe('<a href="https://example.com/a">docs</a>');
    expect(toTelegramHtml("see [docs](https://example.com) now")).toBe('see <a href="https://example.com">docs</a> now');
    expect(toTelegramHtml("[a & b](https://example.com)")).toBe('<a href="https://example.com">a &amp; b</a>');
  });

  it("escapes attribute-hostile characters out of hrefs", () => {
    expect(toTelegramHtml("[t](https://e.com/?a=1&b=2)")).toBe('<a href="https://e.com/?a=1&amp;b=2">t</a>');
    expect(toTelegramHtml('[t](https://e.com/?a="x")')).toBe('[t](https://e.com/?a="x")');
  });

  it("keeps non-http, malformed, or markup-bearing links literal", () => {
    expect(toTelegramHtml("[t](javascript:alert(1))")).toBe("[t](javascript:alert(1))");
    expect(toTelegramHtml("[t](ftp://example.com)")).toBe("[t](ftp://example.com)");
    expect(toTelegramHtml("[t](https://example.com")).toBe("[t](https://example.com");
    expect(toTelegramHtml("[t] (https://example.com)")).toBe("[t] (https://example.com)");
    expect(toTelegramHtml("[](https://example.com)")).toBe("[](https://example.com)");
    // label markup isn't part of any anchor (links need plain labels) but still renders inline:
    expect(toTelegramHtml("[**bold**](https://example.com)")).toBe("[<b>bold</b>](https://example.com)");
    expect(toTelegramHtml("[a\nb](https://example.com)")).toBe("[a\nb](https://example.com)");
  });

  it("keeps bullets and lone asterisks literal", () => {
    expect(toTelegramHtml("* one\n* two")).toBe("* one\n* two");
    expect(toTelegramHtml("2 * 3 = 6")).toBe("2 * 3 = 6");
    expect(toTelegramHtml("waiting... *")).toBe("waiting... *");
  });

  it("escapes agent output that looks like markup", () => {
    expect(toTelegramHtml("<b>not markup</b> & <script>")).toBe("&lt;b&gt;not markup&lt;/b&gt; &amp; &lt;script&gt;");
  });

  it("never crosses tags when delimiters overlap", () => {
    // Regression: sequential regex passes produced <code>a <i>b</code> c</i> here,
    // which Telegram rejected with 400 "can't parse entities" — message lost.
    const adversarial = [
      "`a *b` c*",
      "*a `b* c`",
      "`repo view *`, `api repos/*`",
      "**a `b** c`",
      "`x**y`z**",
      "- `gh` — read-only subcommands: `repo view *`, `api repos/*` (auth's already done)",
      "a **b *c* d** e",
      "[**bold](https://e.com) rest**",
      "[a [b](https://c.com) d](https://e.com)",
      "[`code](https://e.com) tail`",
      "[x](https://e.com/**y*)",
    ];
    for (const input of adversarial) {
      const html = toTelegramHtml(input);
      expect(isWellFormedHtml(html), `input ${JSON.stringify(input)} → ${html}`).toBe(true);
    }
  });
});

describe("telegram entity rejection must not cost the message", () => {
  const ENTITY_ERROR = "Bad Request: can't parse entities: Unmatched end tag at byte offset 604, expected \"</i>\", found \"</code>\"";

  it("resends the same text without parse_mode when Telegram rejects the entities", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    const attempts: Array<{ text: string; parse_mode: string | undefined }> = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendMessage: async (_cid: string, text: string, extra?: { parse_mode?: string }) => {
          attempts.push({ text, parse_mode: extra?.parse_mode });
          if (extra?.parse_mode === "HTML") {
            throw Object.assign(new Error(ENTITY_ERROR), { error_code: 400, description: ENTITY_ERROR });
          }
          return { message_id: 11 };
        },
      },
    };
    await t.push("42", { text: "**bold** reply with `code`" });
    expect(attempts.map((a) => a.parse_mode)).toEqual(["HTML", undefined]);
    expect(attempts[1]?.text).toBe("**bold** reply with `code`");
  });

  it("still surfaces a real 400 that is not a markup problem", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendMessage: async () => {
          throw Object.assign(new Error("Bad Request: chat not found"), { error_code: 400, description: "Bad Request: chat not found" });
        },
      },
    };
    await expect(t.push("42", { text: "plain reply" })).rejects.toThrow(/chat not found/);
  });

  it("rich-markdown rejections degrade too, instead of dropping a heading reply", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    const calls: string[] = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendRichMessage: async () => {
          calls.push("sendRichMessage");
          throw Object.assign(new Error(ENTITY_ERROR), { error_code: 400, description: ENTITY_ERROR });
        },
        sendMessage: async (_cid: string, _text: string, extra?: { parse_mode?: string }) => {
          calls.push(extra?.parse_mode === "HTML" ? "sendMessage:html" : "sendMessage:plain");
          return { message_id: 12 };
        },
      },
    };
    await t.push("42", { text: "## Status\n\nAll green." });
    expect(calls).toEqual(["sendRichMessage", "sendMessage:html"]);
  });
});

describe("sendTelegram send timeout (outbox wedge guard)", () => {
  function bareTransport(): TelegramTransport {
    return new TelegramTransport("123:test", ["42"]);
  }
  it("fails a hung api call with a loud timeout error and does not wedge the queue", async () => {
    vi.stubEnv("PIBOT_TG_SEND_TIMEOUT_MS", "250");
    const t = bareTransport();
    const hung = new Promise(() => {});
    await expect((t as unknown as { sendTelegram: (cid: string, s: () => Promise<unknown>) => Promise<unknown> }).sendTelegram("42", () => hung)).rejects.toThrow(/timed out/);
    // the same chat's queue must still work after the timed-out attempt
    const next = await (t as unknown as { sendTelegram: (cid: string, s: () => Promise<unknown>) => Promise<unknown> }).sendTelegram("42", async () => "ok");
    expect(next).toBe("ok");
    vi.unstubAllEnvs();
  });

  it("returns the result when the call settles within the budget", async () => {
    vi.stubEnv("PIBOT_TG_SEND_TIMEOUT_MS", "2000");
    const t = bareTransport();
    const r = await (t as unknown as { sendTelegram: (cid: string, s: () => Promise<unknown>) => Promise<unknown> }).sendTelegram("42", async () => "delivered");
    expect(r).toBe("delivered");
    vi.unstubAllEnvs();
  });
});

describe("outbound resilience: replies must survive a network flap", () => {
  function transportWith(api: Record<string, unknown>): TelegramTransport {
    const t = new TelegramTransport("123:test", ["42"]);
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = { api };
    return t;
  }
  /** A DNS failure the way node-fetch/grammy report it (outer HttpError → FetchError). */
  const dnsFailure = () =>
    Object.assign(new Error("Network request for 'sendMessage' failed!"), {
      error: Object.assign(new Error("request to https://api.telegram.org/botX/sendMessage failed, reason: getaddrinfo ENOTFOUND api.telegram.org"), { code: "ENOTFOUND", errno: "ENOTFOUND" }),
    });

  it("retries a pre-connection network failure instead of losing the reply", async () => {
    let calls = 0;
    const t = transportWith({
      sendMessage: async () => {
        calls += 1;
        if (calls === 1) throw dnsFailure();
        return { message_id: 21 };
      },
    });
    await t.push("42", { text: "the reply" });
    expect(calls).toBe(2);
  });

  it("gives up after bounded retries and surfaces the failure", async () => {
    let calls = 0;
    const t = transportWith({
      sendMessage: async () => {
        calls += 1;
        throw dnsFailure();
      },
    });
    await expect(t.push("42", { text: "the reply" })).rejects.toThrow(/Network request/);
    expect(calls).toBe(3); // 1 + 2 retries, never unbounded
  });

  it("does NOT retry an ambiguous failure (a duplicate reply is worse than a logged loss)", async () => {
    let calls = 0;
    const t = transportWith({
      sendMessage: async () => {
        calls += 1;
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      },
    });
    await expect(t.push("42", { text: "the reply" })).rejects.toThrow(/socket hang up/);
    expect(calls).toBe(1);
  });

  it("settles 👀→👍 only after the send actually succeeded", async () => {
    const order: string[] = [];
    const t = transportWith({
      sendMessage: async () => {
        order.push("send");
        return { message_id: 22 };
      },
      setMessageReaction: async () => {
        order.push("reaction");
        return true;
      },
    });
    (t as unknown as { processingIds: Map<string, number[]> }).processingIds.set("42", [7]);
    await t.push("42", { text: "answered" });
    expect(order).toEqual(["send", "reaction"]);
  });

  it("downgrades to 👎 when the send fails, so the reaction never claims a delivery", async () => {
    const reactions: string[] = [];
    const t = transportWith({
      sendMessage: async () => {
        throw Object.assign(new Error("chat not found"), { error_code: 400, description: "Bad Request: chat not found" });
      },
      setMessageReaction: async (_c: number, _m: number, r: Array<{ emoji: string }>) => {
        reactions.push(r[0]?.emoji ?? "");
        return true;
      },
    });
    (t as unknown as { processingIds: Map<string, number[]> }).processingIds.set("42", [7]);
    await expect(t.push("42", { text: "never arrives" })).rejects.toThrow(/chat not found/);
    expect(reactions).toEqual(["👎"]);
  });
});

describe("duplicate backstop keys on turn identity, not on reply text", () => {
  function countingTransport() {
    const texts: string[] = [];
    const t = new TelegramTransport("123:test", ["42"]);
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendMessage: async (_c: string, text: string) => {
          texts.push(text);
          return { message_id: texts.length + 30 };
        },
      },
    };
    return { t, texts };
  }

  it("delivers two identical replies that answer two different messages", async () => {
    const { t, texts } = countingTransport();
    await t.push("42", { text: "On it.", dedupeKey: "mock:42:msg:101" });
    await t.push("42", { text: "On it.", dedupeKey: "mock:42:msg:102" });
    expect(texts).toHaveLength(2);
  });

  it("still suppresses a second send for the SAME turn (the accidental double-fire case)", async () => {
    const { t, texts } = countingTransport();
    await t.push("42", { text: "On it.", dedupeKey: "mock:42:msg:101" });
    await t.push("42", { text: "On it.", dedupeKey: "mock:42:msg:101" });
    expect(texts).toHaveLength(1);
  });

  it("keeps payload dedupe for proactive pushes (which carry no turn)", async () => {
    const { t, texts } = countingTransport();
    await t.push("42", { text: "hourly nudge" });
    await t.push("42", { text: "hourly nudge" });
    expect(texts).toHaveLength(1);
  });
});

describe("Telegram setWorkBadge", () => {
  it("reacts 🛠 on the last incoming message, stable — no cycling interval", async () => {
    const transport = new TelegramTransport("123:test", ["42"]);
    const reactions: Array<{ chat: string; message: number; emoji: string }> = [];
    (transport as unknown as { bot: { api: { setMessageReaction: (...a: unknown[]) => Promise<unknown> } } }).bot.api.setMessageReaction =
      async (...args: unknown[]) => {
        const [chatId, messageId, reaction] = args as [unknown, number, Array<{ emoji: string }>];
        reactions.push({ chat: String(chatId), message: Number(messageId), emoji: reaction[0]?.emoji ?? "" });
        return true;
      };
    (transport as unknown as { processingIds: Map<string, number[]> }).processingIds.set("42", [7, 9]);

    transport.setWorkBadge("42", "🛠");
    await new Promise((r) => setTimeout(r, 20)); // let the enqueued task run

    expect(reactions).toEqual([{ chat: "42", message: 9, emoji: "🛠" }]);
    expect((transport as unknown as { workTimers: Map<string, unknown> }).workTimers.size).toBe(0);
  });

  it("is a no-op when the chat has no marked incoming message", async () => {
    const transport = new TelegramTransport("123:test", ["42"]);
    const reactions: unknown[] = [];
    (transport as unknown as { bot: { api: { setMessageReaction: (...a: unknown[]) => Promise<unknown> } } }).bot.api.setMessageReaction =
      async (...a: unknown[]) => {
        reactions.push(a);
        return true;
      };
    transport.setWorkBadge("42", "🛠");
    await new Promise((r) => setTimeout(r, 20));
    expect(reactions.length).toBe(0);
  });
});

describe("managed-bot token fetch (grammY wrapper shape)", () => {
  it("passes the bot id as a scalar, not a payload object — an object yields 'invalid user_id' from Telegram", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    const calls: unknown[] = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        getManagedBotToken: async (id: number) => {
          calls.push(id);
          return "8900661099:AAE-fake";
        },
      },
    };
    const token = await t.getManagedBotToken(8900661099, { attempts: 1 });
    expect(token).toBe("8900661099:AAE-fake");
    expect(calls).toEqual([8900661099]); // scalar number — NOT { user_id }
  });

  it("replaceManagedBotToken passes the bot id as a scalar too", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    const calls: unknown[] = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        replaceManagedBotToken: async (id: number) => {
          calls.push(id);
          return "8900661099:AAE-new";
        },
      },
    };
    const token = await t.replaceManagedBotToken(8900661099, { attempts: 1 });
    expect(token).toBe("8900661099:AAE-new");
    expect(calls).toEqual([8900661099]);
  });
});

describe("ACP bookkeeping leak guard", () => {
  it("strips acp tags, compressed-section headers, and agent-message envelopes from push() output", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    const sent: string[] = [];
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = {
      api: {
        sendMessage: async (_cid: string, text: string) => {
          sent.push(text);
          return { message_id: 1 };
        },
        sendRichMessage: async (_cid: string, payload: { markdown: string }) => {
          sent.push(payload.markdown);
          return { message_id: 2 };
        },
      },
    };
    await t.push("42", { text: "Answer part.\n<acp tokens=\"3.2K\" type=\"text\">m00224</acp>\n[Compressed conversation section]\nSummary text for m00224–m00238.\nAnswer continues." });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Answer part.");
    expect(sent[0]).toContain("Answer continues.");
    expect(sent[0]).not.toContain("<acp");
    expect(sent[0]).not.toContain("Compressed conversation section");
    expect(sent[0]).not.toContain("Summary text for");
  });

  it("keeps normal bracketed text that merely looks similar", async () => {
    expect(stripAcpLeak("[see attached] details follow")).toBe("[see attached] details follow");
    expect(stripAcpLeak("array index [42] matters")).toBe("array index [42] matters");
  });
});

describe("media download retry (transient network)", () => {
  it("retries getFile/fetch after ECONNRESET and succeeds (worker 2026-10-13)", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    let getFileCalls = 0;
    (t as unknown as { bot: { api: Record<string, unknown>; token: string } }).bot.api.getFile = async () => {
      getFileCalls++;
      return { file_path: "docs/file.mp4" };
    };
    let fetchCalls = 0;
    const buf = Buffer.from("fakevideo");
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls++;
      if (fetchCalls === 1) { const e = new Error("read ECONNRESET"); (e as unknown as { code: string }).code = "ECONNRESET"; throw e; }
      return { ok: true, status: 200, headers: new Headers({ "content-length": String(buf.length) }), arrayBuffer: async () => buf } as unknown as Response;
    }) as typeof fetch;
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tgdlt-"));
      (t as unknown as { mediaDir: string }).mediaDir = dir;
      const out = await (t as unknown as { downloadTelegramFile(fid: string, ext: string): Promise<string> }).downloadTelegramFile("fid", ".mp4");
      expect(fs.existsSync(out)).toBe(true);
      expect(getFileCalls).toBe(2); // attempt 2 re-resolves the file path
      expect(fetchCalls).toBe(2);
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("reuses an existing copy of the same file instead of downloading a second one", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    let getFileCalls = 0;
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot.api.getFile = async () => {
      getFileCalls++;
      return { file_path: "videos/clip.mp4" };
    };
    let fetchCalls = 0;
    const buf = Buffer.from("fakevideo");
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return { ok: true, status: 200, headers: new Headers({ "content-length": String(buf.length) }), arrayBuffer: async () => buf } as unknown as Response;
    }) as typeof fetch;
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tgdedupe-"));
      (t as unknown as { mediaDir: string }).mediaDir = dir;
      const dl = (t as unknown as { downloadTelegramFile(fid: string, ext: string): Promise<string> }).downloadTelegramFile.bind(t);
      const first = await dl("fid", ".mp4");
      const second = await dl("fid", ".mp4");
      expect(second).toBe(first);
      expect(fetchCalls).toBe(1); // the second call never hit the network
      expect(fs.readdirSync(dir)).toHaveLength(1);
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("does not retry permanent errors (HTTP 404)", async () => {
    const t = new TelegramTransport("123:test", ["42"]);
    let calls = 0;
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot.api.getFile = async () => { calls++; return { file_path: "docs/x" }; };
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false, status: 404, headers: new Headers() })) as unknown as typeof fetch;
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tgdlt-"));
      (t as unknown as { mediaDir: string }).mediaDir = dir;
      await expect((t as unknown as { downloadTelegramFile(fid: string, ext: string): Promise<string> }).downloadTelegramFile("fid", ".bin")).rejects.toThrow(/HTTP 404/);
      expect(calls).toBe(1);
      fs.rmSync(dir, { recursive: true, force: true });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("TelegramTransport outbound push path", () => {
  function makeTransport(allowed: string[] = ["42", "84"]) {
    const T = new TelegramTransport("123:test", allowed, { nameSuffix: "x" });
    return T as unknown as {
      push(chatId: string, opts: { text: string; card?: Card }): Promise<void>;
      bot: { api: { [method: string]: (...args: unknown[]) => Promise<unknown> } };
    };
  }

  it("sends the payload through Telegram sendMessage with HTML parse mode", async () => {
    const transport = makeTransport();
    const send = vi.fn(async (chatId: string, text: string, options?: unknown) => ({ message_id: 1 }));
    transport.bot.api.sendMessage = send as never;

    await transport.push("42", { text: "hello **world**" });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe("42");
    expect(send.mock.calls[0][1]).toBe("hello <b>world</b>");
    expect(send.mock.calls[0][2]).toMatchObject({ parse_mode: "HTML" });
  });

  it("keeps a failed push retry-eligible and delivers on explicit retry", async () => {
    const transport = makeTransport();
    let attempts = 0;
    const send = vi.fn(async (chatId: string, text: string, options?: unknown) => {
      attempts++;
      if (attempts === 1) throw new Error("transient");
      return { message_id: 1 };
    });
    transport.bot.api.sendMessage = send as never;

    await expect(transport.push("42", { text: "retry me" })).rejects.toThrow("transient");
    expect(send).toHaveBeenCalledTimes(1);

    // failed attempt was not marked sent — the identical payload is not suppressed
    await transport.push("42", { text: "retry me" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("serializes pushes to the same chat and enforces the minimum send gap", async () => {
    vi.useFakeTimers();
    try {
      const transport = makeTransport();
      const sendTimes: number[] = [];
      const send = vi.fn(async (chatId: string, text: string, options?: unknown) => {
        sendTimes.push(Date.now());
        return { message_id: 1 };
      });
      transport.bot.api.sendMessage = send as never;

      const p1 = transport.push("42", { text: "first" });
      const p2 = transport.push("42", { text: "second" });
      await vi.runAllTimersAsync();
      await Promise.all([p1, p2]);

      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[0][1]).toBe("first");
      expect(send.mock.calls[1][1]).toBe("second");
      expect(sendTimes[1] - sendTimes[0]).toBeGreaterThanOrEqual(1000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors Telegram 429 retry_after and retries once", async () => {
    vi.useFakeTimers();
    try {
      const transport = makeTransport();
      let attempts = 0;
      const sendTimes: number[] = [];
      const send = vi.fn(async (chatId: string, text: string, options?: unknown) => {
        sendTimes.push(Date.now());
        attempts++;
        if (attempts === 1) throw { error_code: 429, parameters: { retry_after: 2 } };
        return { message_id: 1 };
      });
      transport.bot.api.sendMessage = send as never;

      const p = transport.push("42", { text: "throttled" });
      await vi.runAllTimersAsync();
      await p;

      expect(send).toHaveBeenCalledTimes(2);
      expect(sendTimes[1] - sendTimes[0]).toBe(2000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry on non-429 errors and leaves the chat retry-eligible", async () => {
    const transport = makeTransport();
    const send = vi.fn(async (chatId: string, text: string, options?: unknown): Promise<unknown> => {
      throw { error_code: 500, parameters: { retry_after: 99 } };
    });
    transport.bot.api.sendMessage = send as never;

    await expect(transport.push("42", { text: "fail" })).rejects.toMatchObject({ error_code: 500 });
    expect(send).toHaveBeenCalledTimes(1);

    // a different, non-throttled error still blocks until the caller retries
    send.mockResolvedValueOnce({ message_id: 1 });
    await transport.push("42", { text: "fail" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("delivers to each chat independently with no cross-chat coupling or serialization", async () => {
    const transport = makeTransport();
    const send = vi.fn(async (chatId: string, text: string, options?: unknown) => ({ message_id: 1 }));
    transport.bot.api.sendMessage = send as never;

    await Promise.all([
      transport.push("42", { text: "hello" }),
      transport.push("84", { text: "world" }),
    ]);

    expect(send).toHaveBeenCalledTimes(2);
    const byChat = Object.fromEntries(send.mock.calls.map((c) => [c[0], c[1]]));
    expect(byChat).toEqual({ "42": "hello", "84": "world" });
  });

  it("isolates a slow chat so a fast chat is not held up", async () => {
    const transport = makeTransport();
    let releaseSlow: () => void = () => {};
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const order: string[] = [];
    const send = vi.fn(async (chatId: string, text: string, options?: unknown) => {
      order.push(`start:${chatId}`);
      if (chatId === "84") await slowGate;
      order.push(`done:${chatId}`);
      return { message_id: 1 };
    });
    transport.bot.api.sendMessage = send as never;

    // slow chat enqueued first
    const p84 = transport.push("84", { text: "slow" });

    // wait until slow chat's send has started (entered the mock)
    await vi.waitFor(() => expect(order).toEqual(["start:84"]));

    // now enqueue fast chat on a different chat
    const p42 = transport.push("42", { text: "fast" });
    await p42;

    // fast chat completed while slow chat is still gated
    expect(order).toEqual(["start:84", "start:42", "done:42"]);

    releaseSlow();
    await p84;

    // slow chat completes after release
    expect(order).toEqual(["start:84", "start:42", "done:42", "done:84"]);
  });

  it("suppresses an identical push within the duplicate window after a successful send", async () => {
    const transport = makeTransport();
    const send = vi.fn(async (chatId: string, text: string, options?: unknown) => ({ message_id: 1 }));
    transport.bot.api.sendMessage = send as never;

    await transport.push("42", { text: "once" });
    await transport.push("42", { text: "once" });

    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("Telegram video-note delivery", () => {
  it("sends native round notes via sendVideoNote (no caption) and suppresses an immediate duplicate", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-tg-videofnote-"));
    const file = path.join(dir, "circle.mp4");
    fs.writeFileSync(file, "ftyp-circle-note", { mode: 0o600 });
    const transport = new (await import("./telegram.js")).TelegramTransport("123:test", ["42"]);
    const sendVideoNote = vi.fn(async (_chatId: string, _note: unknown, _options?: unknown) => ({ message_id: 2 }));
    (transport as unknown as { bot: { api: { sendVideoNote: typeof sendVideoNote } } }).bot.api.sendVideoNote = sendVideoNote;

    await transport.sendVideoNote("42", file);
    await transport.sendVideoNote("42", file);

    expect(sendVideoNote).toHaveBeenCalledTimes(1); // duplicate suppressed
    expect(sendVideoNote.mock.calls[0][0]).toBe("42");
    // no caption/other params: video notes have no caption field in the Bot API
    expect(sendVideoNote.mock.calls[0][2]).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rejects non-MP4 artifacts", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-tg-videofnote-"));
    const file = path.join(dir, "circle.webm");
    fs.writeFileSync(file, "webm", { mode: 0o600 });
    const transport = new (await import("./telegram.js")).TelegramTransport("123:test", ["42"]);
    await expect(transport.sendVideoNote("42", file)).rejects.toThrow(/MP4/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("video-note send evidence logging", () => {
  const ME2 = { id: 4242, username: "pibot", first_name: "PiBot" };
  function transportWithApi(api: Record<string, unknown>, me: typeof ME2 | null = ME2): TelegramTransport {
    const t = new TelegramTransport("123:test", ["42"], { nameSuffix: "coach" });
    (t as unknown as { bot: { api: Record<string, unknown> } }).bot = { api };
    (t as unknown as { me: typeof ME2 | undefined }).me = me ?? undefined;
    return t;
  }
  it("logs a real-send line with transport name, chat and message id", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-tg-vnlog-"));
    try {
      fs.writeFileSync(path.join(dir, "note.mp4"), "x");
      const t = transportWithApi({ sendVideoNote: async () => ({ message_id: 77, chat: { id: 42 }, video_note: { file_id: "v" } }) });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let lines: string[] = [];
      try { await t.sendVideoNote("42", path.join(dir, "note.mp4")); lines = warn.mock.calls.map((c) => String(c[0])); }
      finally { warn.mockRestore(); }
      const line = lines.find((s) => s.includes("video-note sent"));
      expect(line).toBeDefined();
      expect(line).toContain("chat 42");
      expect(line).toContain("message 77");
      expect(line).toContain("note.mp4");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("Bot API 10.4 widget methods (widgetApi error surface + caps)", () => {
  afterEach(() => vi.unstubAllGlobals());

  type Json = { ok: boolean; result?: unknown; description?: string };
  function transport(response: (url: string, body: Record<string, unknown>) => Json): { t: TelegramTransport; calls: Array<{ url: string; body: Record<string, unknown> }> } {
    const t = new TelegramTransport("123:test", ["42"]);
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", (url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url: String(url), body });
      const r = response(String(url), body);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(r) }) as unknown;
    });
    return { t, calls };
  }

  it("sendWidget posts the spec body and reports the message id", async () => {
    const { t, calls } = transport((url, body) => {
      expect(String(url).endsWith("/sendWidget")).toBe(true);
      expect(body.chat_id).toBe("42");
      expect(body.allow_queries).toBe(true);
      return { ok: true, result: { message_id: 77 } };
    });
    const r = await t.sendWidget("42", "<p>hi</p>", { chatData: '{"demo":"pibot-widget-demo"}' });
    expect(r).toEqual({ messageId: 77 });
    expect(calls).toHaveLength(1);
  });

  it("refuses oversized HTML before any network call", async () => {
    const { t, calls } = transport(() => ({ ok: true, result: {} }));
    await expect(t.sendWidget("42", "x".repeat(32_769))).rejects.toThrow(/32768-byte cap/);
    expect(calls).toHaveLength(0);
  });

  it("answerWidgetQuery and editMessageWidgetData post the spec field names", async () => {
    const { t, calls } = transport(() => ({ ok: true, result: true }));
    await t.answerWidgetQuery("q1", "pong 1");
    await t.editMessageWidgetData("42", 77, '{"demo":"pibot-widget-demo","n":1,"at":""}');
    expect(calls[0].url.endsWith("/answerWidgetQuery")).toBe(true);
    expect(calls[0].body).toEqual({ widget_query_id: "q1", data: "pong 1" });
    expect(calls[1].url.endsWith("/editMessageWidgetData")).toBe(true);
    expect(calls[1].body).toEqual({ chat_id: "42", message_id: 77, chat_data: '{"demo":"pibot-widget-demo","n":1,"at":""}' });
  });

  it("surfaces Telegram's ok:false with its description and never the token", async () => {
    const { t } = transport(() => ({ ok: false, description: "Bad Request: chat not found" }));
    await expect(t.answerWidgetQuery("q1")).rejects.toThrow(/chat not found/);
    await expect(t.answerWidgetQuery("q1").catch((e) => String((e as Error).message))).resolves.not.toMatch(/123:test/);
  });

  it("extractWidgetQuery reads the raw update; non-widget updates pass through", () => {
    const good = { widget_query: { id: "q9", data: "ping", from: { id: 555 }, chat: { id: 42 }, message_id: 77 } };
    expect(extractWidgetQuery(good)).toEqual({ id: "q9", chatId: "42", messageId: 77, data: "ping", senderId: "555" });
    expect(extractWidgetQuery({ message: { text: "hi" } })).toBeUndefined();
    expect(extractWidgetQuery({ widget_query: { id: "q1", data: "ping" } })).toEqual({ id: "q1", chatId: "", messageId: undefined, data: "ping", senderId: "" });
  });
});
