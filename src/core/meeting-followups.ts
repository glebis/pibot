import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";
import type { Card, CardButton, PushOptions } from "./types.js";

/**
 * Meeting follow-ups (replaces the vault's frozen Approval Queue).
 *
 * The vault script `scripts/followups/followups.py` owns ALL state and actions: it parses
 * `## Proposed follow-ups` from Meetings/*-analysis.md, keeps the SQLite decision log, runs
 * Linear / Calendar / vault edits, ticks the note line and lapses untapped items after 7 days.
 * PiBot only delivers: one card per meeting from the script's outbox through ONE agent's own
 * Telegram identity (default focuscoach) to the owner's DM, and routes `fu:<id>:<verb>` taps back.
 */

export const FOLLOWUP_PREFIX = "fu:";
const LAPSE_EVERY_MS = 3600_000;

export interface FollowupMessage {
  meeting_note: string;
  text_md: string;
  keyboard: Array<Array<{ text: string; data: string }>>;
  open_items?: number;
}

export interface DecideResult {
  ok: boolean;
  reply: string;
  meeting_note: string | null;
}

export type RunScript = (args: string[]) => Promise<unknown>;

export interface FollowupsConfig {
  script: string;
  agentId: string;
  python: string;
}

/** Opt-out with PIBOT_FOLLOWUPS=0; script/agent overridable. Undefined when the script is absent. */
export function followupsConfig(env: NodeJS.ProcessEnv = process.env): FollowupsConfig | undefined {
  if (env.PIBOT_FOLLOWUPS === "0") return undefined;
  const script = env.PIBOT_FOLLOWUPS_SCRIPT || path.join(os.homedir(), "Brains/brain/scripts/followups/followups.py");
  if (!existsSync(script)) return undefined;
  return { script, agentId: env.PIBOT_FOLLOWUPS_AGENT || "focuscoach", python: env.PIBOT_FOLLOWUPS_PYTHON || "/usr/bin/python3" };
}

export function scriptRunner(cfg: FollowupsConfig): RunScript {
  const vault = path.resolve(path.dirname(cfg.script), "..", "..");
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(cfg.python, [cfg.script, ...args], {
        cwd: vault, timeout: 150_000, maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, VAULT: vault, PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH ?? ""}` },
      }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`followups.py ${args[0]}: ${(stderr || err.message).slice(-300)}`));
        try { resolve(JSON.parse(stdout || "null")); } catch (e) { reject(e); }
      });
    });
}

/** Script keyboard → PiBot card. Buttons flow two per row: "n Linear | n Calendar", "n Do it | n Skip". */
export function toCard(msg: FollowupMessage): Card | undefined {
  const buttons: CardButton[] = msg.keyboard.flat().map((b) => ({ label: b.text, action: b.data }));
  return buttons.length ? { text: msg.text_md, buttons, columns: 2, persistent: true } : undefined;
}

export type Push = (opts: PushOptions) => Promise<{ messageId?: number } | void>;

/** Send every unsent meeting in the outbox; record the Telegram message id. */
export async function sendOutbox(run: RunScript, push: Push, chatId: string): Promise<number> {
  const out = ((await run(["outbox"])) as FollowupMessage[] | null) ?? [];
  let sent = 0;
  for (const msg of out) {
    const receipt = await push({ text: msg.text_md, card: toCard(msg) });
    await run(["mark-sent", msg.meeting_note, chatId, String(receipt?.messageId ?? "")]);
    sent += 1;
  }
  return sent;
}

/**
 * A tap on `fu:<id>:<verb>`. The transport has already stripped the tapped card's buttons, so the
 * reply carries the result AND a fresh card with the meeting's still-open items (no edits needed).
 * Returns the toast text.
 */
export async function handleFollowupTap(run: RunScript, push: Push, action: string): Promise<string> {
  const [, id, verb] = action.split(":");
  if (!id || !verb) return "Bad button.";
  let res: DecideResult;
  try {
    res = (await run(["decide", id, verb])) as DecideResult;
  } catch (e) {
    res = { ok: false, reply: `Failed: ${e instanceof Error ? e.message : String(e)}`, meeting_note: null };
  }
  let card: Card | undefined;
  if (verb === "calendar" && res.ok) {
    card = { text: res.reply, columns: 2, persistent: true, buttons: [
      { label: "Confirm event", action: `${FOLLOWUP_PREFIX}${id}:calok` },
      { label: "Cancel", action: `${FOLLOWUP_PREFIX}${id}:calno` },
    ] };
  }
  let text = res.reply || "(no reply)";
  if (!card && res.meeting_note) {
    try {
      const msg = (await run(["render", res.meeting_note])) as FollowupMessage;
      const rest = msg && toCard(msg);
      if (rest) {
        text = `${text}\n\n${msg.text_md}`;
        card = { ...rest, text };
      }
    } catch { /* result still goes out */ }
  }
  await push({ text, card });
  return res.ok ? "Done" : "See reply";
}

/** 60 s tick: send the outbox; hourly: lapse 7-day-old items (silently — no reminder messages). */
export function startFollowupsLoop(run: RunScript, push: Push, chatId: string): ReturnType<typeof setInterval> {
  let running = false;
  let lastLapse = 0;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await sendOutbox(run, push, chatId);
      if (Date.now() - lastLapse >= LAPSE_EVERY_MS) {
        await run(["lapse"]);
        lastLapse = Date.now();
      }
    } catch (e) {
      console.error(`[followups] tick failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), 60_000);
  timer.unref();
  setTimeout(() => void tick(), 15_000).unref(); // first pass once sub-bots are up
  return timer;
}
