import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, ExtensionAPI, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { PiBot } from "./bot.js";
import type { AgentManager } from "./agent-manager.js";
import type { EventLog } from "./events.js";
import type { HeartbeatEngine } from "./heartbeat.js";
import type { Scheduler } from "./scheduler.js";
import type { Config } from "../config.js";
import type { ModelCascade } from "./cascade.js";
import type { PushOptions, ReplyContext, Schedule, Transport, IncomingMedia, DeliveryReceipt } from "./types.js";
import type { QuestionAnswer, QuestionSpec } from "./questions.js";
import { draftReviewPlugin } from "../plugins/draft-review-plugin.js";
import { ScheduledOutcomeRegistry } from "./scheduled-outcome.js";
import { scheduledOutcomePlugin } from "../plugins/scheduled-outcome-plugin.js";
import { OWNER_CHAT_ID, ownerChatKey } from "../test-fixtures.js";
import { testTmpDir } from "../test-temp.js";
import { transcriptionPolicyMarker } from "./transcription-policy.js";
import type { CommsHooks } from "../plugins/agent-comms-plugin.js";
import { TaskDeadlineError, taskDecisionKey } from "../durable/task-ledger.js";

/** Extract the `draft_review` tool from the plugin the same way the session registers it. */
function toolOf(ext: InlineExtension): ToolDefinition<any, any> {
  const factory = typeof ext === "function" ? ext : ext.factory;
  const tools = new Map<string, ToolDefinition<any, any>>();
  factory({ registerTool: (tool: ToolDefinition<any, any>) => tools.set(tool.name, tool), registerCommand: vi.fn(), on: vi.fn() } as unknown as ExtensionAPI);
  return tools.get("draft_review")!;
}

// The /newagent wizard runs the LLM-backed ambiguity gate before creating the
// agent. With no modelRuntime stub the SDK falls back to the machine's real
// providers — the test then depends on live model latency (vi.waitFor 1s). The
// gate itself is covered in agent-factory.test.ts; stub it deterministically here.
vi.mock("./ambiguity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ambiguity.js")>();
  return {
    ...actual,
    scorePersonaAmbiguity: vi.fn(async () => ({
      score: 0,
      questions: [],
      dimensions: { goal: 1, constraints: 1, success: 1 },
    })),
  };
});

// model cascade stub — chain empty, everything healthy
function makeCascadeStub() {
  return {
    chainFor: vi.fn(() => ["ollama/test"] as string[]),
    permittedSpecs: vi.fn(() => ["ollama/test"] as string[]),
    isPermitted: vi.fn((_manifest: unknown, spec: string) => spec === "ollama/test"),
    firstHealthy: vi.fn(() => "ollama/test"),
    nextCandidate: vi.fn(() => undefined),
    resolveModel: vi.fn(() => undefined),
    isOpen: vi.fn(() => false),
    noteFailure: vi.fn(() => "unknown" as const),
    noteSuccess: vi.fn(),
    creditBlockedProviders: vi.fn(() => [] as string[]),
    queueDead: vi.fn((dl: Record<string, unknown>) => ({ id: "dl_test", ...dl })),
    deadLetterCount: vi.fn(() => 0),
    deadLetters: vi.fn(() => [] as never[]),
    takeOneDead: vi.fn(() => undefined),
    unshiftDead: vi.fn(),
    clearBreakers: vi.fn(() => 0),
    needsRecoveryProbe: vi.fn(() => false),
    probeAlive: vi.fn(async () => []),
    statusLines: vi.fn(() => [] as string[]),
  } as unknown as ModelCascade;
}

// ─── fakes ──────────────────────────────────────────────────────────────────

class MockTransport implements Transport {
  readonly name: string;
  readonly boundAgentId?: string;
  readonly chatId = "42";
  pushed: Array<{ chatId: string; opts: PushOptions }> = [];
  typing: Array<[string, boolean]> = [];
  working: Array<[string, boolean]> = [];
  workBadges: Array<[string, string]> = [];
  messageCb: ((text: string, chatId: string, reply?: ReplyContext, messageId?: number) => Promise<void>) | null = null;
  actionCb: ((action: string, chatId: string) => Promise<void>) | null = null;
  mediaCb: ((media: import("./types.js").IncomingMedia) => Promise<void>) | null = null;
  mediaSeen: import("./types.js").IncomingMedia[] = [];
  speechSeen: Array<{ kind: "voice" | "audio"; chatId: string; filePath: string; caption?: string }> = [];
  videoNoteSeen: Array<{ chatId: string; filePath: string }> = [];

  constructor(name = "mock", boundAgentId?: string) {
    this.name = name;
    this.boundAgentId = boundAgentId;
  }

  async start() {}
  async stop() {}
  async push(chatId: string, opts: PushOptions): Promise<void> {
    this.pushed.push({ chatId, opts });
  }
  async notifyError(chatId: string, message: string): Promise<void> {
    this.pushed.push({ chatId, opts: { text: `⚠︎ ${message}` } });
  }
  async sendVoice(chatId: string, filePath: string, caption?: string): Promise<void> {
    this.speechSeen.push({ kind: "voice", chatId, filePath, caption });
  }
  async sendAudio(chatId: string, filePath: string, caption?: string): Promise<void> {
    this.speechSeen.push({ kind: "audio", chatId, filePath, caption });
  }
  mediaSends: Array<{ chatId: string; source: string }> = [];
  /** override the attested destination for negative tests (bd pibot-cida) */
  receiptPeer?: string;
  /** the delivery tuple a real transport attests: the peer it actually posted to, the bot account and
   *  the id namespace (bd pibot-cida). `receiptPeer` overrides the peer to simulate a response whose
   *  chat.id disagrees with the requested chat. */
  private receipt(chatId: string, extra: { messageId: number; mediaType: string }): DeliveryReceipt {
    return { ...extra, account: "@mockbot", idProtocol: "bot_api", peer: this.receiptPeer ?? `${this.name}:${chatId}` };
  }
  async sendMedia(chatId: string, source: string): Promise<DeliveryReceipt> {
    this.mediaSends.push({ chatId, source });
    const image = /\.(jpe?g|png|webp|gif|heic)$/i.test(source) || /^https?:/.test(source);
    return this.receipt(chatId, { messageId: 77, mediaType: image ? "photo" : "document" });
  }
  async sendVideoNote(chatId: string, filePath: string): Promise<DeliveryReceipt> {
    this.videoNoteSeen.push({ chatId, filePath });
    return this.receipt(chatId, { messageId: 66, mediaType: "video_note" });
  }
  onMessage(cb: (text: string, chatId: string, reply?: ReplyContext, messageId?: number) => Promise<void>): void {
    this.messageCb = cb;
  }
  onMedia(cb: (media: import("./types.js").IncomingMedia) => Promise<void>): void {
    this.mediaCb = cb;
  }
  onAction(cb: (action: string, chatId: string) => Promise<void>): void {
    this.actionCb = cb;
  }
  setTyping(chatId: string, on: boolean): void {
    this.typing.push([chatId, on]);
  }
  setWorking(chatId: string, on: boolean): void {
    this.working.push([chatId, on]);
  }
  setWorkBadge(chatId: string, emoji: string): void {
    this.workBadges.push([chatId, emoji]);
  }
  lastText(): string {
    return this.pushed.at(-1)?.opts.text ?? "";
  }
  lastCard(): { label: string; action: string }[] | undefined {
    return this.pushed.at(-1)?.opts.card?.buttons;
  }
  async say(text: string, messageId?: number): Promise<void> {
    await this.messageCb?.(text, this.chatId, undefined, messageId);
  }
  async sayReply(text: string, reply: ReplyContext): Promise<void> {
    await this.messageCb?.(text, this.chatId, reply);
  }
  async sayMedia(media: Partial<import("./types.js").IncomingMedia>): Promise<void> {
    const full = { kind: "voice", chatId: this.chatId, filePath: "/tmp/x.ogg", fileId: "f1", ...media } as import("./types.js").IncomingMedia;
    this.mediaSeen.push(full);
    await this.mediaCb?.(full);
  }
  async act(action: string): Promise<string | void> {
    return await this.actionCb?.(action, this.chatId);
  }
}

function fakeAgentManager(promptSpy = vi.fn()) {
  const sessionListeners: Array<(event: unknown) => void> = [];
  const fakeSession = {
    agent: { state: { messages: [] } },
    prompt: promptSpy.mockResolvedValue(undefined),
    setModel: vi.fn(async () => {}),
    subscribe: vi.fn((listener: (event: unknown) => void) => {
      sessionListeners.push(listener);
      return () => {};
    }),
  } as unknown as AgentSession;
  const agents = {
    sessions: new Map<string, AgentSession>(),
    // Production AgentManager exposes this shared registry (bd pibot-lv77); the bot's delivery
    // gate reads it, so the fake must carry a REAL one for the integrated tests.
    scheduledOutcomes: new ScheduledOutcomeRegistry(),
    createAgent: vi.fn(() => undefined),
    resetSession: vi.fn(async () => {}),
    discover: vi.fn(async () => {}),
    isSessionStale: vi.fn(() => false),
    getOrCreateSession: vi.fn(async (..._args: unknown[]) => fakeSession),
    resolveModel: vi.fn(() => undefined),
    getAgent: vi.fn((id: string) =>
      id === "pibot-dev"
        ? { id, dir: `/tmp/fake-${id}`, manifest: { name: id, description: "d", workspace: "repo" } }
        : id === "assistant" || id === "fitness"
        ? { id, dir: `/tmp/fake-${id}`, manifest: { name: id, description: "d", heartbeat: { enabled: true, interval: "45m" }, evolution: { enabled: true, interval: "6h" } } }
        : undefined
    ),
    list: vi.fn(() => [{ id: "assistant", dir: "/x", manifest: { name: "assistant" } }]),
    defaultAgentId: () => "assistant",
    // Field-level, compare-and-swap manifest write — mirrors AgentManager.updateManifest
    // (bd pibot-4wq1) so /model and the wizard exercise the real one-field patch path.
    updateManifest: vi.fn((agentId: string, patch: Record<string, unknown>) => {
      const agent = (agents.getAgent as (id: string) => { dir: string; manifest: Record<string, unknown> } | undefined)(agentId);
      if (!agent) return { ok: false, error: `Unknown agent "${agentId}"` };
      const file = path.join(agent.dir, "agent.json");
      let current: Record<string, unknown>;
      try {
        current = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      } catch {
        current = { ...agent.manifest };
      }
      current.name = current.name || agentId;
      const next: Record<string, unknown> = { ...current };
      for (const key of Object.keys(patch)) {
        const value = patch[key];
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
      fs.mkdirSync(agent.dir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(next, null, 2));
      return { ok: true, manifest: next };
    }),
  } as unknown as AgentManager;
  return { agents, emitSessionEvent: (event: unknown) => sessionListeners.forEach((listener) => listener(event)) };
}

export function makeBot(evolution?: unknown, configPatch?: Partial<Config>) {
  // registered with test-temp: every makeBot() dir is removed after its test, so a
  // full suite run cannot leave thousands of pibot-bot-* orphans in the system temp dir
  const dir = testTmpDir("pibot-bot-");
  const config: Config = {
    transport: "cli",
    dataDir: dir,
    agentsDir: dir,
    vaultDir: path.join(dir, "vault"),
    defaultAgentId: "assistant",
    allowedChats: [],
    telegramOpen: false,
    ...configPatch,
  };
  const promptSpy = vi.fn();
  const { agents, emitSessionEvent } = fakeAgentManager(promptSpy);
  const heartbeat = { tick: vi.fn(async () => {}) } as unknown as HeartbeatEngine;
  const events = { log: vi.fn(), tail: vi.fn(() => []) } as unknown as EventLog;
  const scheduler = {
    create: vi.fn((job: Omit<Schedule, "id"> & { id?: string }) => ({ id: job.id ?? "sc_x", ...job }) as Schedule),
    ensure: vi.fn(),
    get: vi.fn(),
    cancel: vi.fn(),
    reschedule: vi.fn(),
    list: vi.fn(() => [] as Schedule[]),
    snooze: vi.fn(() => ({ until: Date.now() + 3600e3, reason: "manual" })),
    unsnooze: vi.fn(() => true),
    unsnoozeAll: vi.fn(() => ["assistant"]),
    snoozeState: vi.fn(() => null),
    takePendingCards: vi.fn(() => [] as Schedule[]),
  } as unknown as Scheduler;

  const transport = new MockTransport();
  const cascade = makeCascadeStub();
  const stt = {
    configured: vi.fn(() => true),
    transcribe: vi.fn(async () => ({ ok: true, text: "spoken words", provider: "groq" })),
  };
  const audioMedia = {
    prepare: vi.fn(async (media: IncomingMedia) => ({ ok: true, filePath: media.filePath, durationSec: media.durationSec ?? 1, cleanup: vi.fn(async () => {}) })),
  };
  const runBd = vi.fn(async () => "✓ Created issue: pibot-test (P2)");
  const bot = new PiBot({ config, agents, scheduler, heartbeat, events, transports: [transport], secrets: { get: () => ({}), save: async () => {} } as never, cascade, stt: stt as never, audioMedia: audioMedia as never, runBd: runBd as never, evolution: evolution as never });
  // tests never call bot.start(); durable-task runners gate on it — arm the gate as production would
  (bot as unknown as { resolveStarted?: () => void }).resolveStarted?.();
  return { bot, transport, agents, scheduler, heartbeat, events, promptSpy, cascade, dir, stt, audioMedia, emitSessionEvent, resetSession: agents.resetSession, runBd };
}

describe("PiBot commands", () => {
  let t: ReturnType<typeof makeBot>;

  beforeEach(() => {
    t = makeBot();
  });

  afterEach(() => {
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("answers /help", async () => {
    await t.transport.say("/help");
    expect(t.transport.lastText()).toContain("/agents");
  });

  it("delivers host messages through a sub-bot transport whose name contains colons", async () => {
    const subBot = new MockTransport("telegram:assistant", "assistant");
    t.bot.addTransport(subBot);
    await subBot.say("remember this chat");
    subBot.pushed = [];
    await t.bot.deliverToAgent("assistant", "hello");
    expect(subBot.pushed).toEqual([{ chatId: "42", opts: { text: "hello" } }]);
  });

  it("prefers an agent's dedicated bot for proactive delivery", async () => {
    const subBot = new MockTransport("telegram:assistant", "assistant");
    t.bot.addTransport(subBot);
    await t.transport.say("remember the main bot chat");
    await subBot.say("remember the dedicated bot chat");
    t.transport.pushed = [];
    subBot.pushed = [];

    await t.bot.deliverToAgent("assistant", "one proactive message");

    expect(t.transport.pushed).toHaveLength(0);
    expect(subBot.pushed).toEqual([{ chatId: "42", opts: { text: "one proactive message" } }]);
  });

  it("surfaces a missing reminder transport so the scheduler can retry", async () => {
    await expect(t.bot.deliverFire({
      id: "sc_retry", agentId: "assistant", chat: { transport: "offline", chatId: "42" },
      title: "retry me", kind: "reminder", dueAt: Date.now(), wake: "normal",
      delivery: "direct", status: "pending", createdAt: Date.now(), firedCount: 0,
    }, false)).rejects.toThrow("offline");
  });

  it("replies to unknown commands", async () => {
    await t.transport.say("/frobnicate");
    expect(t.transport.lastText()).toContain("Unknown /frobnicate");
  });

  it("/evolve status renders staged candidates with accept/reject buttons that act on them", async () => {
    const evolution = {
      stagedDetail: vi.fn((agentId: string) =>
        agentId === "assistant"
          ? [{
              name: "morning-brief", mode: "create" as const,
              description: "Use when mornings start.",
              preview: "# Morning brief\n- greet\n- list schedule",
              content: "---\nname: morning-brief\ndescription: Use when mornings start.\n---\n\n# Morning brief",
              closesBacklog: ["bl-1"], scores: [3, 4], stagedAt: Date.now() - 7200e3,
            }]
          : []
      ),
      reviewToken: vi.fn(() => "tok_abc"),
      resolveReviewToken: vi.fn((tok: string) => (tok === "tok_abc" ? { agentId: "assistant", skillName: "morning-brief" } : undefined)),
      promote: vi.fn(() => true),
      reject: vi.fn(() => true),
      stagedContent: vi.fn(() => "# Morning brief\n\n- greet"),
    };
    const ev = makeBot(evolution);
    await ev.transport.say("/evolve status");
    expect(evolution.stagedDetail).toHaveBeenCalledWith("assistant");
    const cardMsg = ev.transport.pushed.find((p) => p.opts.card);
    expect(cardMsg?.opts.text).toContain("morning-brief");
    expect(cardMsg?.opts.text).toContain("assistant");
    expect(cardMsg?.opts.text).toContain("probes 3, 4");
    expect(cardMsg?.opts.text).toContain("closes bl-1");
    expect(cardMsg?.opts.card?.buttons.map((b) => b.action)).toEqual(["evo:tok_abc:y", "evo:tok_abc:n", "evo:tok_abc:peek"]);

    // ✅ Accept via card → promote (toasts come back as the callback answer)
    await ev.transport.act("evo:tok_abc:y");
    expect(evolution.promote).toHaveBeenCalledWith("assistant", "morning-brief");

    // ✖ Reject via card → reject
    await ev.transport.act("evo:tok_abc:n");
    expect(evolution.reject).toHaveBeenCalledWith("assistant", "morning-brief");

    // 📄 Peek → pushes the full candidate text
    await ev.transport.act("evo:tok_abc:peek");
    expect(ev.transport.lastText()).toContain("Morning brief");

    // stale/unknown token → gentle expired toast, no crash
    expect(await ev.transport.act("evo:gone:n")).toContain("expired");
  });

  it("/evolve status with nothing staged says so", async () => {
    const evolution = { stagedDetail: vi.fn(() => []) };
    const ev = makeBot(evolution);
    await ev.transport.say("/evolve status");
    expect(ev.transport.lastText()).toContain("Nothing staged");
  });

  it("/evolve status caps the review batch — 10 cards max, then a batch note", async () => {
    const mk = (name: string) => ({
      name, mode: "create" as const,
      description: "d",
      preview: "# preview",
      content: `---\nname: ${name}\n---\n\n# preview`,
      closesBacklog: [], scores: [4], stagedAt: Date.now(),
    });
    const evolution = {
      stagedDetail: vi.fn((agentId: string) => (agentId === "assistant"
        ? Array.from({ length: 8 }, (_, i) => mk(`skill-${i + 1}`))
        : Array.from({ length: 5 }, (_, i) => mk(`fit-${i + 1}`)))),
      reviewToken: vi.fn((_agentId: string, name: string) => `tok_${name}`),
    };
    const ev = makeBot(evolution);
    (ev.agents.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "assistant", dir: "/x", manifest: { name: "assistant" } },
      { id: "fitness", dir: "/y", manifest: { name: "fitness" } },
    ]);
    await ev.transport.say("/evolve status");
    const cards = ev.transport.pushed.filter((p) => p.opts.card);
    expect(cards).toHaveLength(10);
    // only shown candidates get tokens minted (unshown ones would expire unused)
    expect(evolution.reviewToken).toHaveBeenCalledTimes(10);
    // closing note points at the remainder and the re-run command
    expect(ev.transport.lastText()).toContain("3 more staged");
    expect(ev.transport.lastText()).toContain("/evolve status");
  });

  it("/model lists candidates, switches via tap and typed spec, and auto resets", async () => {
    const agentDir = testTmpDir("pibot-model-");
    const manifestPath = path.join(agentDir, "agent.json");
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => {
      if (id !== "assistant") return undefined;
      const manifest = fs.existsSync(manifestPath)
        ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
        : { name: "assistant", description: "d", heartbeat: { enabled: true, interval: "45m" }, evolution: { enabled: true, interval: "6h" } };
      return { id, dir: agentDir, manifest };
    });
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/a:cloud", "ollama/b:cloud"]);
    (t.cascade.permittedSpecs as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/a:cloud", "ollama/b:cloud"]);
    (t.cascade.isPermitted as ReturnType<typeof vi.fn>).mockImplementation((_m: unknown, s: string) => ["ollama/a:cloud", "ollama/b:cloud"].includes(s));
    (t.cascade.resolveModel as ReturnType<typeof vi.fn>).mockReturnValue({ id: "a" } as never);
    (t.cascade.isOpen as ReturnType<typeof vi.fn>).mockReturnValue(false);

    // picker: current is auto, one button per candidate
    await t.transport.say("/model");
    expect(t.transport.lastText()).toContain("auto — first healthy");
    const card = t.transport.lastCard();
    expect(card?.map((b) => b.label)).toEqual(["ollama/a:cloud", "ollama/b:cloud"]);

    // tap a candidate → persisted to agent.json, toast AND a persistent chat confirmation
    let pushes = t.transport.pushed.length;
    const switchToast = await t.transport.act(card![0].action);
    expect(switchToast).toContain("ollama/a:cloud");
    expect(switchToast).toContain("Current model");
    expect(t.transport.pushed.length - pushes).toBe(1); // exactly one message — no double reply
    expect(t.transport.lastText()).toContain("ollama/a:cloud");
    expect(t.transport.lastText()).toContain("Current model: `ollama/a:cloud`");
    expect(JSON.parse(fs.readFileSync(manifestPath, "utf8")).model).toBe("ollama/a:cloud");

    // picker marks current, offers auto
    await t.transport.say("/model");
    expect(t.transport.lastText()).toContain("`ollama/a:cloud`");
    expect(t.transport.lastCard()?.some((b) => b.label === "↺ auto")).toBe(true);

    // auto reset — names auto and the head the cascade resolves after the manifest reload
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/a:cloud");
    const autoBtn = t.transport.lastCard()!.find((b) => b.label === "↺ auto")!;
    pushes = t.transport.pushed.length;
    const autoToast = await t.transport.act(autoBtn.action);
    expect(autoToast).toContain("back to **auto**");
    expect(autoToast).toContain("ollama/a:cloud");
    expect(t.transport.pushed.length - pushes).toBe(1);
    expect(t.transport.lastText()).toContain("back to **auto**");
    expect(t.transport.lastText()).toContain("Current model: auto → `ollama/a:cloud`");
    expect(JSON.parse(fs.readFileSync(manifestPath, "utf8")).model).toBeUndefined();

    // typed spec still replies exactly once (switchModel itself never pushes)
    pushes = t.transport.pushed.length;
    await t.transport.say("/model ollama/b:cloud");
    expect(t.transport.pushed.length - pushes).toBe(1);
    expect(t.transport.lastText()).toContain("Current model: `ollama/b:cloud`");

    // typed spec outside the permitted chain is refused — message only, no confirmation push
    pushes = t.transport.pushed.length;
    await t.transport.say("/model openai/gpt-x");
    expect(t.transport.lastText()).toContain("isn't permitted for assistant");
    expect(t.transport.pushed.length - pushes).toBe(1); // just the refusal

    // stale picker token → gentle expired toast, nothing pushed
    pushes = t.transport.pushed.length;
    expect(await t.transport.act("mdl:m_deadbeef")).toContain("expired");
    expect(t.transport.pushed.length - pushes).toBe(0);

    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("/model surfaces permitted models past the cascade walk and switches to them", async () => {
    const agentDir = testTmpDir("pibot-model-past-walk-");
    const manifestPath = path.join(agentDir, "agent.json");
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => {
      if (id !== "assistant") return undefined;
      const manifest = fs.existsSync(manifestPath)
        ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
        : { name: "assistant", description: "d", providers: ["ollama", "openai-codex"] };
      return { id, dir: agentDir, manifest };
    });
    // the runtime walk stays short: the ollama cloud models never make it into it
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["openai-codex/gpt-6.1-sol"]);
    const permitted = [
      "openai-codex/gpt-6.1-sol",
      "ollama/glm-5.3-flash:cloud",
      "ollama/deepseek-v4.1-flash:cloud",
      ...Array.from({ length: 25 }, (_, i) => `ollama/extra-${i}:cloud`),
    ];
    (t.cascade.permittedSpecs as ReturnType<typeof vi.fn>).mockReturnValue(permitted);
    (t.cascade.isPermitted as ReturnType<typeof vi.fn>).mockImplementation((_m: unknown, s: string) => permitted.includes(s));
    (t.cascade.resolveModel as ReturnType<typeof vi.fn>).mockReturnValue({ id: "a" } as never);

    await t.transport.say("/model");
    const card = t.transport.lastCard()!;
    expect(card.map((b) => b.label)).toContain("ollama/glm-5.3-flash:cloud");
    expect(card.map((b) => b.label)).toContain("ollama/deepseek-v4.1-flash:cloud");
    expect(card).toHaveLength(20); // bounded, even though the permitted set is larger

    // a permitted model outside the runtime walk is switchable and becomes the head
    const deepseek = card.find((b) => b.label === "ollama/deepseek-v4.1-flash:cloud")!;
    expect(await t.transport.act(deepseek.action)).toContain("ollama/deepseek-v4.1-flash:cloud");
    expect(JSON.parse(fs.readFileSync(manifestPath, "utf8")).model).toBe("ollama/deepseek-v4.1-flash:cloud");

    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("staging via the evolution job delivers a review card automatically", async () => {
    const evolution = {
      evolve: vi.fn(async () => ({ agentId: "assistant", ok: true, summary: "Staged \"morning-brief\" for review", skill: "morning-brief", staged: true })),
      reviewToken: vi.fn(() => "tok_job"),
    };
    const ev = makeBot(evolution);
    await ev.transport.say("remember this chat"); // bind mock:42 → assistant so proactive delivery lands
    ev.transport.pushed = [];
    await ev.bot.deliverFire({
      id: "ev:assistant", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
      title: "evolution", kind: "evolution", dueAt: Date.now(), wake: "normal",
      delivery: "direct", status: "pending", createdAt: Date.now(), firedCount: 0,
    }, false);
    expect(evolution.reviewToken).toHaveBeenCalledWith("assistant", "morning-brief");
    const cardMsg = ev.transport.pushed.find((p) => p.opts.card);
    expect(cardMsg?.opts.text).toContain("staged **morning-brief**");
    expect(cardMsg?.opts.card?.buttons.map((b) => b.action)).toEqual(["evo:tok_job:y", "evo:tok_job:n", "evo:tok_job:peek"]);
  });

  it("/snooze snoozes the current agent and /wake resumes", async () => {
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "assistant" ? { id: "assistant", dir: "/x", manifest: { name: "assistant", heartbeat: { enabled: true, interval: "45m" } } } : undefined
    );
    await t.transport.say("/snooze 2h");
    expect(t.scheduler.snooze).toHaveBeenCalledWith("assistant", expect.any(Number), "manual", undefined);
    expect(t.transport.lastText()).toContain("paused");

    await t.transport.say("/wake");
    expect(t.scheduler.unsnoozeAll).toHaveBeenCalled();
    expect(t.transport.lastText()).toContain("resumed");
  });

  it("/snooze rejects unparseable durations", async () => {
    await t.transport.say("/snooze a while");
    expect(t.transport.lastText()).toContain("Couldn't parse");
    expect(t.scheduler.snooze).not.toHaveBeenCalled();
  });

  it("/schedules lists pending items", async () => {
    (t.scheduler.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "sc1", agentId: "assistant", chat: { transport: "mock", chatId: "42" }, title: "stretch", kind: "reminder", dueAt: Date.now() + 60e3, wake: "normal", delivery: "direct", status: "pending", createdAt: 0, firedCount: 0 },
    ]);
    await t.transport.say("/schedules");
    expect(t.transport.lastText()).toContain("sc1");
    expect(t.transport.lastText()).toContain("stretch");
  });

  it("routes plain messages to the agent with a time envelope", async () => {
    await t.transport.say("hello there");
    expect(t.promptSpy).toHaveBeenCalledTimes(1);
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg.startsWith("[")).toBe(true);
    expect(arg).toContain("hello there");
  });

  it("prefixes prompts with reply-quote context when the user replies to a message", async () => {
    // replying to the bot's own earlier message
    await t.transport.sayReply("yes do that", { messageId: 7, sender: "you", quoted: "Want me to open the spike?" });
    let arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).toContain("↩ replying to your message \"Want me to open the spike?\"");
    expect(arg).toContain("yes do that");
    expect(arg.startsWith("[")).toBe(true); // envelope still wraps the whole prompt

    // replying to the user's own earlier message in a DM
    await t.transport.sayReply("and this one", { messageId: 8, sender: "Gleb", quoted: "earlier thought" });
    arg = t.promptSpy.mock.calls[1][0] as string;
    expect(arg).toContain("↩ replying to Gleb's message \"earlier thought\"");
  });

  it("passes inter-agent communication hooks into chat sessions", async () => {
    await t.transport.say("hello");
    const hooks = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls[0][5];
    expect(hooks).toMatchObject({
      askAgent: expect.any(Function),
      handoffContext: expect.any(Function),
      listAgents: expect.any(Function),
    });
    expect(hooks.listAgents()).toEqual([{ id: "assistant", description: undefined }]);
  });

  it("binds speech delivery to the exact invoking transport and chat", async () => {
    await t.transport.say("hello");
    const sendSpeech = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls[0][7] as (
      transport: string,
      chatId: string,
      kind: "voice" | "audio",
      filePath: string,
      caption?: string,
    ) => Promise<void>;

    expect(sendSpeech).toBeTypeOf("function");
    await sendSpeech("mock", "42", "voice", "/tmp/generated.ogg", "requested");
    expect(t.transport.speechSeen).toEqual([{ kind: "voice", chatId: "42", filePath: "/tmp/generated.ogg", caption: "requested" }]);
    await expect(sendSpeech("mock", "different", "voice", "/tmp/generated.ogg")).rejects.toThrow(/invoking chat/i);
  });

  it("transcribes voice notes and routes them like typed text", async () => {
    await t.transport.sayMedia({ kind: "voice", durationSec: 12 });
    expect(t.promptSpy).toHaveBeenCalledTimes(1);
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).toContain("spoken words");
    expect(arg).not.toContain("🎙"); // bare transcript IS the prompt — no transcript-object framing
    expect(arg).not.toContain("transcribed via");
  });

  it.each([true, false])("retains the original video only after successful transcription (%s)", async (success) => {
    const retainVideo = vi.fn(() => "/private/media/original.mp4");
    const cleanup = vi.fn(async () => {});
    t.audioMedia.prepare.mockResolvedValueOnce({ ok: true, filePath: "/private/media/audio.wav", durationSec: 9, retainVideo, cleanup } as never);
    if (!success) t.stt.transcribe.mockRejectedValueOnce(new Error("failed"));
    await t.transport.sayMedia({ kind: "video_note", durationSec: 9, filePath: "/private/media/original.mp4" });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(retainVideo).toHaveBeenCalledTimes(success ? 1 : 0);
    if (success) {
      expect(t.promptSpy.mock.calls[0][0]).toContain("spoken words");
      expect(t.promptSpy.mock.calls[0][0]).toContain("/private/media/original.mp4");
      expect(t.promptSpy.mock.calls[0][0]).toContain("only when requested");
      expect(t.transport.pushed.some((p) => p.opts.text.includes("/private/media/"))).toBe(false);
    }
  });

  it("uses the resolved agent speech policy for video-note transcription", async () => {
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => id === "assistant"
      ? { id, dir: "/tmp/fake-assistant", manifest: { name: id, speech: { sttProviders: ["whisperkit", "groq"], allowExternalStt: true } } }
      : undefined);

    await t.transport.sayMedia({ kind: "video_note", durationSec: 9, filePath: "/tmp/note.mp4" });

    expect(t.stt.configured).toHaveBeenCalledWith({ providers: ["whisperkit", "groq"], allowExternal: true });
    expect(t.stt.transcribe).toHaveBeenCalledWith("/tmp/note.mp4", { providers: ["whisperkit", "groq"], allowExternal: true });
    expect(t.promptSpy.mock.calls[0][0]).toContain("spoken words");
    expect(t.promptSpy.mock.calls[0][0]).not.toContain("video note");
  });

  it("does not expose private media paths when validation fails", async () => {
    t.audioMedia.prepare.mockResolvedValueOnce({ ok: false, error: "ffprobe failed for /private/media/secret-chat-id.ogg" } as never);

    await t.transport.sayMedia({ kind: "voice", filePath: "/private/media/secret-chat-id.ogg" });

    expect(t.transport.lastText()).toContain("Audio validation failed");
    expect(t.transport.lastText()).not.toContain("/private/media");
    expect(t.transport.lastText()).not.toContain("secret-chat-id");
  });

  it("answers pending questions from voice transcripts before promoting to the agent", async () => {
    const t2 = makeBot();
    (t2.stt.transcribe as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, text: "personal", provider: "groq" });
    const promise = t2.bot.askUser("assistant", { transport: "mock", chatId: "42" }, { text: "Which account?", options: ["client", "personal", "own-account", "unsure"] });
    await vi.waitFor(() => expect(t2.transport.lastCard()).toBeDefined());
    await t2.transport.sayMedia({ kind: "voice" });
    expect(await promise).toMatchObject({ choice: "personal", via: "text" });
    expect(t2.promptSpy).not.toHaveBeenCalled();
    fs.rmSync(t2.dir, { recursive: true, force: true });
  });

  it("references photo files with caption in the prompt", async () => {
    await t.transport.sayMedia({ kind: "photo", filePath: "/tmp/42-7-photo.jpg", caption: "the whiteboard" });
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).toContain("📎 photo: 42-7-photo.jpg attached");
    expect(arg).toContain("[file stored at /tmp/42-7-photo.jpg — read tool]");
    expect(arg).toContain("caption: the whiteboard");
    expect(arg).toContain("read tool");
  });

  it("applies custom-dictionary corrections to voice transcripts", async () => {
    fs.writeFileSync(path.join(t.dir, "dictionary.json"), JSON.stringify({ entries: [{ from: "west", to: "WhisperKit" }] }));
    (t.stt.transcribe as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, text: "I tested west today", provider: "whisperkit" });
    await t.transport.sayMedia({ kind: "voice", durationSec: 4 });
    // bias reached the STT call…
    const args = (t.stt.transcribe as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(String(args[2]?.bias)).toContain("WhisperKit");
    // …and the transcript was corrected before the agent saw it
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).not.toContain("tested west");
    expect(arg).toContain("I tested WhisperKit today");
  });

  it("notifies instead of prompting when transcription fails", async () => {
    t.stt.transcribe.mockRejectedValueOnce(new Error("network down"));
    await t.transport.sayMedia({ kind: "voice" });
    expect(t.promptSpy).not.toHaveBeenCalled();
    expect(t.transport.lastText()).toContain("Transcription failed");
    expect(t.transport.lastText()).toContain("network down");
  });

  it.each([
    { status: 401, category: "auth", action: "rotate-credential", rotation: "warranted" },
    { status: 429, category: "quota", action: "wait", rotation: "not-warranted" },
    { status: 403, category: "access-refused", action: "investigate", rotation: "not-warranted" },
    { status: 0, category: "network", action: "investigate", rotation: "not-warranted" },
  ])("pushes the complete scoped STT decision for $category after local failures", async ({ status, category, action, rotation }) => {
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => id === "assistant"
      ? { id, dir: "/tmp/fake-assistant", manifest: { name: id, speech: { sttProviders: ["whisperkit", "groq"], allowExternalStt: true } } }
      : undefined);
    (t.stt as unknown as { hostProviderIds: string[] }).hostProviderIds = ["whisperkit", "groq"];
    const privatePayload = "PROVIDER_PRIVATE_PAYLOAD_TOKEN";
    t.stt.transcribe.mockResolvedValueOnce({
      ok: false, text: "", provider: "none",
      error: `all STT providers failed — whisperkit: ${"local failure ".repeat(30)}; groq: HTTP ${status} ${privatePayload}`,
      diagnostic: { service: "groq-stt-host", executor: "host-stt-daemon", source: "host-env", category },
    } as never);

    await t.transport.sayMedia({ kind: "voice", durationSec: 5 });

    const pushed = t.transport.pushed.at(-1);
    expect(pushed?.chatId).toBe("42");
    const message = pushed?.opts.text ?? "";
    expect(message).toContain("Transcription failed");
    for (const field of [
      "service=groq-stt-host", "executor=host-stt-daemon", "source=host-env",
      `category=${category}`, `action=${action}`, `rotation=${rotation}`,
    ]) expect(message).toContain(field);
    expect(message).not.toContain(privatePayload);
    expect(message).not.toContain("local failure");
    expect(message.length).toBeLessThan(240);
    expect(t.promptSpy).not.toHaveBeenCalled();
  });

  it("switches agents with /agent", async () => {
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "coach" ? { id: "coach", dir: "/y", manifest: { name: "coach" } } : undefined
    );
    await t.transport.say("/agent coach");
    expect(t.transport.lastText()).toContain("Switched to");

    // subsequent messages go to the new agent
    await t.transport.say("hi");
    expect((t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe("coach");
  });

  it("rejects switching to unknown agents", async () => {
    await t.transport.say("/agent ghost");
    expect(t.transport.lastText()).toContain("No agent");
  });

  it("/agent switch wins over a dedicated sub-bot's binding (pibot-z09)", async () => {
    const t = makeBot(undefined, { allowedChats: ["42"] }); // owner chat passes the dedicated-bot gate
    const subBot = new MockTransport("telegram:fitness", "fitness");
    t.bot.addTransport(subBot);
    await subBot.say("hi"); // registers the chat with the bound agent
    await subBot.say("/agent assistant");
    expect(subBot.lastText()).toContain("Switched to");
    await subBot.say("who am I talking to");
    expect((t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]).toBe("assistant");
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("hands the conversation to another agent with /handoff", async () => {
    await t.transport.say("we are planning the tax report");
    await t.transport.say("/handoff fitness deadline is friday");
    expect(t.transport.lastText()).toContain("Handed to **fitness**");
    // the target's chat session received the handoff envelope with a brief section
    const handoffPrompt = t.promptSpy.mock.calls.map((c) => String(c[0])).find((p) => p.includes('[handoff from "assistant"]'));
    expect(handoffPrompt).toBeTruthy();
    expect(handoffPrompt).toContain("# Handoff brief");
    expect(handoffPrompt).toContain("deadline is friday");
    // the chat is rebound: the next plain message goes to the target agent
    await t.transport.say("continue");
    const lastCall = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.at(-1)!;
    expect(lastCall[0]).toBe("fitness");
    expect(lastCall[1]).toBe("mock:42");
  });

  it("/handoff rejects self and unknown targets", async () => {
    await t.transport.say("/handoff assistant");
    expect(t.transport.lastText()).toContain("already talking");
    await t.transport.say("/handoff ghost");
    expect(t.transport.lastText()).toContain('No agent "ghost"');
  });

  it("agent-initiated handoff moves the chat to the target", async () => {
    await t.transport.say("hello"); // create the sender's chat session (carries the comms hooks)
    const hookCall = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[5] && typeof (c[5] as { handoffContext?: unknown }).handoffContext === "function"
    );
    expect(hookCall).toBeTruthy();
    const hooks = hookCall![5] as { handoffContext: (from: string, to: string, note?: string) => Promise<string> };
    const ack = await hooks.handoffContext("assistant", "fitness", "take over the thread");
    expect(ack).toBe("Ready.");
    // the target's chat session received the brief + the chat rebound
    const handoffPrompt = t.promptSpy.mock.calls.map((c) => String(c[0])).find((p) => p.includes('[handoff from "assistant"]'));
    expect(handoffPrompt).toContain("take over the thread");
    expect((t.bot as unknown as { chatAgent: Map<string, string> }).chatAgent.get("mock:42")).toBe("fitness");
  });

  it("agent-initiated handoff falls back to the pair session for sub-bot chats", async () => {
    const subBot = new MockTransport("telegram:assistant", "assistant");
    t.bot.addTransport(subBot);
    await subBot.say("hello"); // create the sender's sub-bot chat session
    const hookCall = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => c[5] && typeof (c[5] as { handoffContext?: unknown }).handoffContext === "function"
    );
    expect(hookCall).toBeTruthy();
    const hooks = hookCall![5] as { handoffContext: (from: string, to: string, note?: string) => Promise<string> };
    await hooks.handoffContext("assistant", "fitness");
    // the target was prompted in its pair session (agent::…), not the user's chat
    const pairPrompt = t.promptSpy.mock.calls.map((c) => String(c[0])).find((p) => p.includes("[agent-message from") && p.includes("handoff"));
    expect(pairPrompt).toBeTruthy();
    // the user's sub-bot chat stays with the bound agent
    expect((t.bot as unknown as { chatAgent: Map<string, string> }).chatAgent.get("telegram:assistant:42")).toBe("assistant");
  });

  it("switches agents via the born-card action and confirms in the toast", async () => {
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => {
      const known = { fitness: { id: "fitness", dir: "/tmp/fake-fitness", manifest: { name: "fitness" } } } as Record<string, unknown>;
      const fallback = { id: "assistant", dir: "/tmp/fake-assistant", manifest: { name: "assistant" } };
      return (known as Record<string, unknown>)[id] ?? (id === "assistant" ? fallback : undefined);
    });
    // switch away, then back via the card action
    await t.transport.say("/agent fitness");
    await t.transport.act("agt:assistant");
    await t.transport.say("hello again");
    expect((t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0]).toBe("assistant");
    // unknown agent handled gracefully — toast, not a push
    const toast = await t.transport.act("agt:ghost");
    expect(String(toast)).toContain("doesn't exist");
  });

  it("/issue walks the standard questionnaire and files a bd issue", async () => {
    void t.transport.say("/issue Buttons flicker when tapped twice"); // title from arg — the wizard chain blocks this promise
    // pain (free text)
    await vi.waitFor(() => expect(t.transport.lastCard()).toBeDefined());
    await t.transport.say("it flickers when I tap fast");
    // scope
    await vi.waitFor(() => expect(t.transport.lastCard()).toBeDefined());
    await t.transport.say("this bot");
    // priority — buttons
    await vi.waitFor(() => expect(t.transport.lastCard()).toBeDefined());
    await t.transport.act(t.transport.lastCard()![0].action); // P1 — now
    // done-when
    await vi.waitFor(() => expect(t.transport.lastCard()).toBeDefined());
    await t.transport.say("no flicker");
    await vi.waitFor(() => expect(t.runBd).toHaveBeenCalled());
    const args = (t.runBd.mock.calls[0] as unknown as string[][])?.[0] ?? [];
    expect(args[0]).toBe("create");
    expect(args.map((a) => a.toLowerCase())).toContain("buttons flicker when tapped twice");
    expect(t.transport.lastText()).toContain("Filed as **pibot-test**");
  });

  it("/new starts a fresh session for the chat's agent and keeps state", async () => {
    await t.transport.say("/new");
    expect(t.resetSession).toHaveBeenCalledWith("assistant", "mock:42", { transport: "mock", chatId: "42" }, expect.anything());
    expect(t.transport.lastText()).toContain("Fresh session for **assistant**");
    await t.transport.say("/newagent ghost persona"); // unrelated commands unaffected
    expect(t.resetSession).toHaveBeenCalledTimes(1);
  });

  it("posts an interactive card on agent creation (direct path)", async () => {
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({ id, dir: `/tmp/fake-${id}`, manifest: { name: id, heartbeat: { enabled: true, interval: "45m" } } }));
    await t.transport.say("/newagent runner Run with me every morning");
    const card = t.transport.lastCard();
    expect(card).toBeDefined();
    const actions = card!.map((b) => b.action);
    expect(actions).toContain("agt:runner");
    expect(actions).toContain("subbot:runner");
  });
});

describe("PiBot card actions", () => {
  it("reschedules +10m / cancels / acks", async () => {
    const t = makeBot();
    const job = { id: "sc1", agentId: "assistant", title: "stretch", kind: "reminder", status: "pending" } as Schedule;

    (t.scheduler.get as ReturnType<typeof vi.fn>).mockReturnValue(job);
    (t.scheduler.reschedule as ReturnType<typeof vi.fn>).mockReturnValue({ ...job, dueAt: Date.now() + 600e3 });

    await t.transport.act("scd:sc1:+10m");
    expect(t.scheduler.reschedule).toHaveBeenCalledWith("sc1", expect.any(Number));
    expect(t.transport.lastText()).toContain("stretch");
    // fmtWhen floors to whole minutes — the render can land 1ms past the mock's
    // dueAt snapshot and legitimately show 9 instead of 10
    expect(t.transport.lastText()).toMatch(/in (9|10) min/);

    await t.transport.act("scd:sc1:ok");
    expect(t.transport.lastText()).toContain("Locked in");

    (t.scheduler.cancel as ReturnType<typeof vi.fn>).mockReturnValue(job);
    await t.transport.act("scd:sc1:cancel");
    expect(t.scheduler.cancel).toHaveBeenCalledWith("sc1");
    expect(t.transport.lastText()).toContain("Cancelled");
  });

  it("says so when the item is gone", async () => {
    const t = makeBot();
    (t.scheduler.get as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    await t.transport.act("scd:gone:ok");
    expect(t.transport.lastText()).toContain("already gone");
  });
});

describe("PiBot fire delivery", () => {
  it("direct delivery pushes a formatted card, sender-attributed on a shared transport", async () => {
    const t = makeBot();
    await t.bot.deliverFire(
      {
        id: "sc1", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "stretch", kind: "reminder", dueAt: Date.now(), wake: "normal",
        delivery: "direct", status: "pending", createdAt: 0, firedCount: 1,
      },
      false
    );
    expect(t.transport.lastText()).toContain("**[assistant]** ⏰ **stretch**");
    expect(t.transport.lastCard()?.map((b) => b.label)).toEqual(["⏰ +10m", "🕒 +1h", "🗑 Done"]);
  });

  it("direct delivery on the agent's own bot skips the sender prefix", async () => {
    const t = makeBot();
    const own = new MockTransport("telegram:assistant", "assistant");
    t.bot.addTransport(own);
    await t.bot.deliverFire(
      {
        id: "sc1b", agentId: "assistant", chat: { transport: "telegram:assistant", chatId: "42" },
        title: "stretch", kind: "reminder", dueAt: Date.now(), wake: "normal",
        delivery: "direct", status: "pending", createdAt: 0, firedCount: 1,
      },
      false
    );
    expect(own.lastText()).toContain("⏰ **stretch**");
    expect(own.lastText()).not.toContain("[assistant]");
  });

  it("agent delivery prompts the agent instead", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat"); // bind mock:42 → assistant (delivery needs an owned chat)
    t.promptSpy.mockClear();
    await t.bot.deliverFire(
      {
        id: "sc2", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "compose me", kind: "subject", dueAt: Date.now(), wake: "normal",
        delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
      },
      false
    );
    expect(t.promptSpy).toHaveBeenCalledTimes(1);
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).toContain("[scheduler]");
    expect(arg).toContain("compose me");
  });

  it("work-item wakes lead with EXECUTE and demand an outcome; reminders keep the compose wake", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat");
    t.promptSpy.mockClear();
    // workflow task: EXECUTE directive, no announce-only imperative
    await t.bot.deliverFire(
      {
        id: "sc20", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "research digest", detail: "TOKEN-SMALL. delegate scoped search, max 5 links",
        kind: "task", dueAt: Date.now(), wake: "normal",
        delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
      },
      false
    );
    const workArg = t.promptSpy.mock.calls[0][0] as string;
    expect(workArg).toContain("[scheduler] EXECUTE now:");
    expect(workArg).toContain("research digest");
    expect(workArg).toContain("Do NOT merely announce that the item is due");
    // bd pibot-lv77: the work item declares a STRUCTURED outcome so a successful no-op can
    // stay internal, instead of a prose "push completed / blocked / failed".
    expect(workArg).toContain("scheduled_outcome");
    expect(workArg).toContain("unchanged");
    expect(workArg).not.toContain("Compose a short, natural message");
    // reminder kind: compose-a-message wake preserved
    t.promptSpy.mockClear();
    await t.bot.deliverFire(
      {
        id: "sc21", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "stretch", kind: "reminder", dueAt: Date.now(), wake: "normal",
        delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
      },
      false
    );
    expect(t.promptSpy.mock.calls[0][0] as string).toContain("Compose a short, natural message telling the user this is due now");
    // explicit wake:"notify" on a task kind forces the compose wake
    t.promptSpy.mockClear();
    await t.bot.deliverFire(
      {
        id: "sc22", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "scorecard", detail: "proactive scorecard stats", kind: "task",
        dueAt: Date.now(), wake: "notify", delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
      },
      false
    );
    expect(t.promptSpy.mock.calls[0][0] as string).toContain("Compose a short, natural message telling the user this is due now");
  });

  it("forwards a scheduled digest contract to the fired turn without rewriting it", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat");
    t.promptSpy.mockClear();
    const cutoff = Date.UTC(2026, 10, 15, 7, 8);
    await t.bot.deliverFire(
      {
        id: "scdigest", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "daily research digest", kind: "task", dueAt: Date.UTC(2026, 10, 15, 6, 0),
        wake: "normal", delivery: "agent", status: "pending", createdAt: 0, firedCount: 0,
        digest: {
          scope: ["ai-agents", "local-llms"],
          exclusions: ["crypto-noise"],
          cutoffAt: cutoff,
          timeZone: "Europe/Berlin",
        },
      },
      false
    );
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).toContain("[scheduler] EXECUTE now:");
    expect(arg).toContain("[digest-contract]");
    expect(arg).toContain('"workflowId":"scdigest"');
    expect(arg).toContain('"occurrence":"scdigest@2026-11-15"');
    expect(arg).toContain('"scope":["ai-agents","local-llms"]');
    expect(arg).toContain('"exclusions":["crypto-noise"]');
    expect(arg).toContain(`"cutoffAt":${cutoff}`);
    expect(arg).toContain('"timeZone":"Europe/Berlin"');
    expect(arg).toContain("Pass these fields unchanged");
  });

  it("never invents an empty exclusion list for a scheduled digest", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat");
    t.promptSpy.mockClear();
    const cutoff = Date.UTC(2026, 10, 15, 7, 8);
    await t.bot.deliverFire(
      {
        id: "scdigest2", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "daily research digest", kind: "task", dueAt: Date.UTC(2026, 10, 15, 6, 0),
        wake: "normal", delivery: "agent", status: "pending", createdAt: 0, firedCount: 0,
        digest: { scope: ["ai-agents"], cutoffAt: cutoff, timeZone: "Europe/Berlin" },
      },
      false
    );
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).toContain("no-exclusions");
    expect(arg).toContain("do NOT pass exclusions: []");
    expect(arg).not.toContain('"exclusions":[]');
  });

  it("leaves an ordinary task directive unchanged when the schedule has no digest metadata", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat");
    t.promptSpy.mockClear();
    await t.bot.deliverFire(
      {
        id: "scplain", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "plain task", kind: "task", dueAt: Date.now(), wake: "normal",
        delivery: "agent", status: "pending", createdAt: 0, firedCount: 0,
      },
      false
    );
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).toContain("[scheduler] EXECUTE now:");
    expect(arg).not.toContain("[digest-contract]");
  });

  it("derives each recurring fire's deadline from its own occurrence snapshot", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat");
    const nov16Fire = Date.UTC(2026, 10, 16, 6, 0);
    const nov17Fire = Date.UTC(2026, 10, 17, 6, 0);
    const offset = 30 * 60_000;
    const digest = { scope: ["ai-agents"], exclusions: [], cutoffOffsetMs: offset, timeZone: "Europe/Berlin" };
    const base = {
      id: "scdigestrec", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
      title: "daily research digest", kind: "task" as const, wake: "normal" as const,
      delivery: "agent" as const, status: "pending" as const, createdAt: 0, firedCount: 0,
      repeat: { dailyAt: "07:00" },
      digest,
    };
    // The scheduler claims the occurrence and advances dueAt before dispatch, so the
    // second fire arrives with dueAt already pointing at the FOLLOWING occurrence.
    t.promptSpy.mockClear();
    await t.bot.deliverFire(
      { ...base, dueAt: nov16Fire, firing: { claimedAt: nov16Fire, dueAtAtFire: nov16Fire, firedCount: 1, nextDueAt: nov17Fire } },
      false
    );
    await t.bot.deliverFire(
      { ...base, dueAt: nov17Fire, firing: { claimedAt: nov17Fire, dueAtAtFire: nov17Fire, firedCount: 2, nextDueAt: nov17Fire + 86400e3 } },
      false
    );
    const [first, second] = t.promptSpy.mock.calls.map((call) => call[0] as string);
    expect(first).toContain('"occurrence":"scdigestrec@2026-11-16"');
    expect(first).toContain(`"cutoffAt":${nov16Fire + offset}`);
    expect(second).toContain('"occurrence":"scdigestrec@2026-11-17"');
    expect(second).toContain(`"cutoffAt":${nov17Fire + offset}`);
    expect(second).not.toContain(`"cutoffAt":${nov16Fire + offset}`);
  });

  it("fails closed instead of reusing a stale deadline for a recurring digest with no policy", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat");
    t.promptSpy.mockClear();
    const stale = Date.UTC(2026, 10, 16, 6, 30);
    const nov17Fire = Date.UTC(2026, 10, 17, 6, 0);
    await t.bot.deliverFire(
      {
        id: "scdigeststale", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "daily research digest", kind: "task", dueAt: nov17Fire, wake: "normal",
        delivery: "agent", status: "pending", createdAt: 0, firedCount: 0,
        repeat: { dailyAt: "07:00" },
        digest: { scope: ["ai-agents"], exclusions: ["ads"], cutoffAt: stale, timeZone: "Europe/Berlin" },
        firing: { claimedAt: nov17Fire, dueAtAtFire: nov17Fire, firedCount: 1, nextDueAt: nov17Fire + 86400e3 },
      },
      false
    );
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).toContain("no-recurrence-cutoff-policy");
    expect(arg).toContain("INCOMPLETE");
    expect(arg).toContain('"exclusions":["ads"]');
    expect(arg).not.toContain(`"cutoffAt":${stale}`);
  });

  it("scheduled wake with an empty model output emits a missed-run receipt", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat");
    t.promptSpy.mockClear();
    const agents = t.agents as unknown as { getOrCreateSession: (...a: unknown[]) => Promise<unknown> };
    const session = (await agents.getOrCreateSession()) as { agent: { state: { messages: unknown[] } } };
    session.agent.state.messages = []; // no assistant output at all
    await t.bot.deliverFire(
      {
        id: "sc23", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "wedge probe", kind: "task", dueAt: Date.now(), wake: "normal",
        delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
      },
      false
    );
    expect(t.transport.lastText()).toContain("produced no model output");
    expect(t.transport.lastText()).toContain("wedge probe");
    expect(vi.mocked(t.events.log).mock.calls.some(([, kind, msg]) => kind === "system" && String(msg).includes("wedge probe"))).toBe(true);
  });

  it("scheduled wake with real agent output does NOT emit the missed-run receipt", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat");
    t.promptSpy.mockClear();
    const messages = [{ role: "assistant", content: [{ type: "text", text: "Ran the digest — 3 links saved to vault." }], stopReason: "stop" }];
    // The real SDK emits agent_end for the turn; the receipt judges THIS occurrence's terminal
    // output, never older session history (pibot-93y3 finding 2).
    t.promptSpy.mockImplementation(async () => {
      t.emitSessionEvent({ type: "agent_end", messages });
    });
    await t.bot.deliverFire(
      {
        id: "sc24", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
        title: "healthy probe", kind: "task", dueAt: Date.now(), wake: "normal",
        delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
      },
      false
    );
    expect(t.transport.lastText()).toBe("Ran the digest — 3 links saved to vault.");
    expect(t.transport.lastText()).not.toContain("produced no model output");
  });

  // ── pibot-93y3 round 3: non-work (reminder/notify) wakes keep their receipt ──────
  // f565996 moved the missed-run receipt behind the work-item branch, so a reminder or an
  // explicit wake:"notify" that ended with no output silently produced NOTHING. The receipt
  // must still judge THIS occurrence's terminal output, never warm prior history.
  it("a reminder wake with an empty terminal event emits exactly one missed-run warning", async () => {
    const t = makeBot();
    try {
      await t.transport.say("remember this chat");
      t.transport.pushed.length = 0;
      // warm prior assistant history — a receipt reading the session would be fooled by it
      const session = (await (t.agents.getOrCreateSession as unknown as () => Promise<unknown>)()) as {
        agent: { state: { messages: unknown[] } };
      };
      session.agent.state.messages = [{ role: "assistant", content: [{ type: "text", text: "an earlier answer" }] }];
      t.promptSpy.mockImplementation(async () => {
        // genuine fresh terminal event with no assistant output this time
        t.emitSessionEvent({ type: "agent_end", messages: [] });
      });
      await t.bot.deliverFire(
        {
          id: "sc_rem", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
          title: "water the plants", kind: "reminder", dueAt: Date.now(), wake: "normal",
          delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
        },
        false
      );
      const warnings = t.transport.pushed.filter((p) => p.opts.text?.includes("produced no model output"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0].opts.text).toContain("water the plants");
      expect(t.transport.pushed.map((p) => p.opts.text)).not.toContain("an earlier answer");
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("a wake:notify task with an empty terminal event emits exactly one missed-run warning", async () => {
    const t = makeBot();
    try {
      await t.transport.say("remember this chat");
      t.transport.pushed.length = 0;
      const session = (await (t.agents.getOrCreateSession as unknown as () => Promise<unknown>)()) as {
        agent: { state: { messages: unknown[] } };
      };
      session.agent.state.messages = [{ role: "assistant", content: [{ type: "text", text: "yesterday's scorecard" }] }];
      t.promptSpy.mockImplementation(async () => {
        t.emitSessionEvent({ type: "agent_end", messages: [] });
      });
      await t.bot.deliverFire(
        {
          id: "sc_score", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
          title: "scorecard", detail: "proactive scorecard stats", kind: "task", dueAt: Date.now(), wake: "notify",
          delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
        },
        false
      );
      const warnings = t.transport.pushed.filter((p) => p.opts.text?.includes("produced no model output"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0].opts.text).toContain("scorecard");
      expect(t.transport.pushed.map((p) => p.opts.text)).not.toContain("yesterday's scorecard");
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("a reminder wake with a real current reply emits once with no extra warning", async () => {
    const t = makeBot();
    try {
      await t.transport.say("remember this chat");
      t.transport.pushed.length = 0;
      const session = (await (t.agents.getOrCreateSession as unknown as () => Promise<unknown>)()) as {
        agent: { state: { messages: unknown[] } };
      };
      session.agent.state.messages = [{ role: "assistant", content: [{ type: "text", text: "an earlier answer" }] }];
      const reply = "It's 3pm — time for the stretch.";
      t.promptSpy.mockImplementation(async () => {
        t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" }] });
      });
      await t.bot.deliverFire(
        {
          id: "sc_stretch", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
          title: "stretch", kind: "reminder", dueAt: Date.now(), wake: "normal",
          delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
        },
        false
      );
      const texts = t.transport.pushed.map((p) => p.opts.text);
      expect(texts).toEqual([reply]);
      expect(texts.some((x) => x?.includes("produced no model output"))).toBe(false);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("an owner turn queued nearby cannot change a non-work wake's receipt", async () => {
    const t = makeBot();
    try {
      await t.transport.say("remember this chat");
      t.transport.pushed.length = 0;
      let releaseOwner!: () => void;
      const ownerHeld = new Promise<void>((resolve) => { releaseOwner = resolve; });
      let promptN = 0;
      t.promptSpy.mockImplementation(async () => {
        promptN += 1;
        if (promptN === 1) {
          // an ordinary owner turn runs and replies while the reminder fire is queued
          await ownerHeld;
          t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "owner reply" }], stopReason: "stop" }] });
          return;
        }
        // the reminder turn: empty terminal event
        t.emitSessionEvent({ type: "agent_end", messages: [] });
      });
      const ownerTurn = t.bot.promptAgent(t.transport, "42", "assistant", "ordinary question");
      const fire = t.bot.deliverFire(
        {
          id: "sc_rem2", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
          title: "take a breath", kind: "reminder", dueAt: Date.now(), wake: "normal",
          delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
        },
        false
      );
      await new Promise((r) => setTimeout(r, 20));
      releaseOwner();
      await Promise.all([ownerTurn, fire]);
      // the owner's reply lands; the queued reminder still gets exactly its own warning
      const texts = t.transport.pushed.map((p) => p.opts.text);
      expect(texts).toContain("owner reply");
      expect(texts.filter((x) => x?.includes("produced no model output"))).toHaveLength(1);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("a thrown provider failure on a non-work wake gains no duplicate or misleading notice", async () => {
    const t = makeBot();
    try {
      await t.transport.say("remember this chat");
      t.transport.pushed.length = 0;
      // the single-model chain fails: turnWithCascade throws "no permitted model available"
      t.promptSpy.mockRejectedValue(new Error("429 rate limited"));
      await expect(t.bot.deliverFire(
        {
          id: "sc_throw", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
          title: "stretch", kind: "reminder", dueAt: Date.now(), wake: "normal",
          delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
        },
        false
      )).rejects.toThrow();
      // no fabricated "produced no model output" warning on top of the provider failure
      expect(t.transport.pushed).toHaveLength(0);
    } finally {
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("rejects an unresolved synthetic schedule without delivering anywhere", async () => {
    const t = makeBot();
    await expect(t.bot.deliverFire({
      id: "lost", agentId: "pibot-dev", chat: { transport: "agent", chatId: "sender" },
      title: "lost route", kind: "task", dueAt: Date.now(), wake: "normal",
      delivery: "agent", status: "pending", createdAt: 0, firedCount: 0,
    }, false)).rejects.toThrow(/No usable owned chat.*Repair the destination/);
    expect(t.promptSpy).not.toHaveBeenCalled();
    expect(t.transport.pushed).toHaveLength(0);
  });

  it("agent delivery with the synthetic 'agent' transport resolves the agent's remembered chat", async () => {
    const t = makeBot();
    // agent→chat bindings persist in state.json; simulate a restored binding (both maps)
    (t.bot as unknown as { agentChats: Map<string, Set<string>> }).agentChats.set("assistant", new Set(["mock:42"]));
    (t.bot as unknown as { chatAgent: Map<string, string> }).chatAgent.set("mock:42", "assistant");
    await t.bot.deliverFire(
      {
        id: "sc3", agentId: "assistant", chat: { transport: "agent", chatId: "42" },
        title: "wake me to compose", kind: "task", dueAt: Date.now(), wake: "normal",
        delivery: "agent", status: "pending", createdAt: 0, firedCount: 1,
      },
      false
    );
    expect(t.promptSpy).toHaveBeenCalledTimes(1);
    const arg = t.promptSpy.mock.calls[0][0] as string;
    expect(arg).toContain("wake me to compose");
  });

  // ─── scheduled quiet-on-no-change (bd pibot-lv77) ──────────────────────────
  // Dec 5 09:20 / 21:20 CET: a channel-watcher task's "no new posts / closed silently"
  // contract conflicted with deliverFire telling every work item to push its outcome. These
  // tests drive the REAL registered `scheduled_outcome` tool + the REAL deliverFire → agent_end
  // delivery gate (a mocked session emits the agent_end the host would), so the quiet path is
  // proven through the integration, not a helper mirroring the decision function.
  describe("scheduled work-item outcome gate", () => {
    const WORK_JOB = {
      id: "sc_watch", agentId: "assistant", chat: { transport: "mock", chatId: "42" },
      title: "channel watcher", detail: "notify only when a new post appears", kind: "task" as const,
      dueAt: Date.now(), wake: "normal" as const, delivery: "agent" as const,
      status: "pending" as const, createdAt: 0, firedCount: 1,
    };

    /** Register the REAL `scheduled_outcome` tool over the session's shared registry, exactly
     *  as the host-level extension does, so the test drives the actual tool. */
    function outcomeTools(t: ReturnType<typeof makeBot>): Map<string, ToolDefinition<any, any>> {
      const registry = (t.agents as unknown as { scheduledOutcomes: ScheduledOutcomeRegistry }).scheduledOutcomes;
      const tools = new Map<string, ToolDefinition<any, any>>();
      const ext = scheduledOutcomePlugin({ registry, agentId: "assistant", chatKey: "mock:42" });
      const factory = typeof ext === "function" ? ext : ext.factory;
      factory({
        registerTool: (tool: ToolDefinition<any, any>) => tools.set(tool.name, tool),
        registerCommand: vi.fn(), on: vi.fn(),
      } as unknown as ExtensionAPI);
      return tools;
    }

    it("keeps a successful zero-change run internal (no owner message, no wedge receipt)", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        // The scheduled turn declares "unchanged"; even a composed no-op line stays internal.
        const tools = outcomeTools(t);
        const composed = "No new posts — closed silently.";
        (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
          agent: { state: { messages: [{ role: "assistant", content: [{ type: "text", text: composed }], stopReason: "stop" }] } },
          prompt: vi.fn(async () => {
            const r = await tools.get("scheduled_outcome")!.execute("t", { outcome: "unchanged" }, undefined, undefined, {} as never);
            expect((r.details as { ok?: boolean } | undefined)?.ok).toBe(true);
            // Deliver the agent_end the SDK would emit for the turn with that composed text.
            (t.bot as unknown as { onSessionEvent: (tr: unknown, chatId: string, agentId: string, ev: unknown, suppress?: boolean) => void })
              .onSessionEvent(t.transport, "42", "assistant", { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: composed }], stopReason: "stop" }] });
          }),
          setModel: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}), isStreaming: false,
        }));
        await t.bot.deliverFire(WORK_JOB, false);
        // the composed no-op text and the wedge receipt are both suppressed
        expect(t.transport.pushed).toHaveLength(0);
        expect(vi.mocked(t.events.log).mock.calls.some(([, kind, msg]) => kind === "system" && String(msg).includes("scheduled outcome successful no-op"))).toBe(true);
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    it("delivers one useful message when the run declares a meaningful change", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        const tools = outcomeTools(t);
        const composed = "New post: 'Sleep and panic' — saved to the queue.";
        (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
          agent: { state: { messages: [{ role: "assistant", content: [{ type: "text", text: composed }], stopReason: "stop" }] } },
          prompt: vi.fn(async () => {
            await tools.get("scheduled_outcome")!.execute("t", { outcome: "changed", note: "1 new post" }, undefined, undefined, {} as never);
            (t.bot as unknown as { onSessionEvent: (tr: unknown, chatId: string, agentId: string, ev: unknown, suppress?: boolean) => void })
              .onSessionEvent(t.transport, "42", "assistant", { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: composed }], stopReason: "stop" }] });
          }),
          setModel: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}), isStreaming: false,
        }));
        await t.bot.deliverFire(WORK_JOB, false);
        const texts = t.transport.pushed.map((p) => p.opts.text);
        expect(texts).toHaveLength(1);
        expect(texts[0]).toContain("New post: 'Sleep and panic'");
        expect(texts[0]).not.toContain("produced no model output");
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    it("surfaces an actionable failure once, from the declared note when no text is composed", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        const tools = outcomeTools(t);
        (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
          agent: { state: { messages: [] } },
          prompt: vi.fn(async () => {
            await tools.get("scheduled_outcome")!.execute("t", { outcome: "failed", note: "channel fetch returned 503" }, undefined, undefined, {} as never);
            (t.bot as unknown as { onSessionEvent: (tr: unknown, chatId: string, agentId: string, ev: unknown, suppress?: boolean) => void })
              .onSessionEvent(t.transport, "42", "assistant", { type: "agent_end", messages: [] });
          }),
          setModel: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}), isStreaming: false,
        }));
        await t.bot.deliverFire(WORK_JOB, false);
        const texts = t.transport.pushed.map((p) => p.opts.text);
        expect(texts).toHaveLength(1);
        expect(texts[0]).toBe("channel fetch returned 503");
        // a declared outcome is not a wedged run: the "no model output" receipt must not fire
        expect(texts[0]).not.toContain("produced no model output");
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    it("preserves the pre-existing delivery for a turn that declares nothing (no silent swallowing)", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
          agent: { state: { messages: [{ role: "assistant", content: [{ type: "text", text: "Watcher ran; no declaration recorded." }] }] } },
          prompt: vi.fn(async () => {
            (t.bot as unknown as { onSessionEvent: (tr: unknown, chatId: string, agentId: string, ev: unknown, suppress?: boolean) => void })
              .onSessionEvent(t.transport, "42", "assistant", { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "Watcher ran; no declaration recorded." }], stopReason: "stop" }] });
          }),
          setModel: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}), isStreaming: false,
        }));
        await t.bot.deliverFire(WORK_JOB, false);
        // an undeclared turn keeps the old behaviour: its text is delivered
        expect(t.transport.pushed.map((p) => p.opts.text)).toContain("Watcher ran; no declaration recorded.");
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    it("refuses scheduled_outcome outside a scheduled turn (an ordinary chat cannot mute itself)", async () => {
      const registry = new ScheduledOutcomeRegistry();
      const tools = new Map<string, ToolDefinition<any, any>>();
      const ext = scheduledOutcomePlugin({ registry, agentId: "assistant", chatKey: "mock:42" });
      const factory = typeof ext === "function" ? ext : ext.factory;
      factory({
        registerTool: (tool: ToolDefinition<any, any>) => tools.set(tool.name, tool),
        registerCommand: vi.fn(), on: vi.fn(),
      } as unknown as ExtensionAPI);
      const r = await tools.get("scheduled_outcome")!.execute("t", { outcome: "unchanged" }, undefined, undefined, {} as never);
      expect((r.details as { ok?: boolean }).ok).toBe(false);
      expect((r.content[0] as { text: string }).text).toContain("no scheduled work-item turn");
    });

    it("keeps reminders and explicit wake:notify jobs on the compose wake (no outcome tool directive)", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.promptSpy.mockClear();
        await t.bot.deliverFire({ ...WORK_JOB, id: "sc_notify", kind: "task", wake: "notify" }, false);
        expect(t.promptSpy.mock.calls[0][0] as string).not.toContain("scheduled_outcome");
        expect(t.promptSpy.mock.calls[0][0] as string).toContain("Compose a short, natural message");
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    // ── pibot-93y3 finding 1: scope must open inside the serialized lane ─────────────
    it("does not let a queued watcher mute a concurrent ordinary owner turn (finding 1a)", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        const registry = (t.agents as unknown as { scheduledOutcomes: ScheduledOutcomeRegistry }).scheduledOutcomes;
        const tools = outcomeTools(t);
        let releaseOwner!: () => void;
        const ownerHeld = new Promise<void>((resolve) => { releaseOwner = resolve; });
        let releaseWatcher!: () => void;
        const watcherHeld = new Promise<void>((resolve) => { releaseWatcher = resolve; });
        let promptN = 0;
        t.promptSpy.mockImplementation(async () => {
          promptN += 1;
          if (promptN === 1) {
            // Ordinary owner turn: an attempted scheduled_outcome must be REFUSED (no live scope).
            const r = await tools.get("scheduled_outcome")!.execute("t", { outcome: "unchanged" }, undefined, undefined, {} as never);
            expect((r.details as { ok?: boolean }).ok).toBe(false);
            await ownerHeld;
            t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "owner reply" }], stopReason: "stop" }] });
            return;
          }
          // Queued watcher turn: its scope is open only now (after the lane was acquired).
          await tools.get("scheduled_outcome")!.execute("t", { outcome: "changed", note: "new post" }, undefined, undefined, {} as never);
          await watcherHeld;
          t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "watcher found a post" }], stopReason: "stop" }] });
        });
        const ownerTurn = t.bot.promptAgent(t.transport, "42", "assistant", "ordinary question");
        const fire = t.bot.deliverFire(WORK_JOB, false);
        // Let the watcher reach the serialized queue while the owner turn is still mid-flight.
        await new Promise((r) => setTimeout(r, 20));
        expect(registry.activeFor("assistant", "mock:42")).toBeUndefined();
        releaseOwner();
        await ownerTurn;
        // The ordinary reply is delivered (never muted by the queued schedule's scope).
        expect(t.transport.pushed.map((p) => p.opts.text)).toContain("owner reply");
        releaseWatcher();
        await fire;
        // The watcher's own changed result surfaces exactly once, too.
        expect(t.transport.pushed.map((p) => p.opts.text)).toContain("watcher found a post");
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    it("keeps two queued watchers' job identity and results separate (finding 1b)", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        const registry = (t.agents as unknown as { scheduledOutcomes: ScheduledOutcomeRegistry }).scheduledOutcomes;
        const tools = outcomeTools(t);
        let aStarted!: () => void;
        const aRunning = new Promise<void>((resolve) => { aStarted = resolve; });
        let releaseA!: () => void;
        const aHeld = new Promise<void>((resolve) => { releaseA = resolve; });
        // What each watcher's own turn observed as its active job identity.
        let activeDuringA: { jobId?: string; kind?: string } | undefined;
        let activeDuringB: { jobId?: string; kind?: string } | undefined;
        let promptN = 0;
        t.promptSpy.mockImplementation(async () => {
          promptN += 1;
          if (promptN === 1) {
            aStarted();
            await aHeld;
            // Read the live scope AFTER B has been queued (B.begin happened while A held the lane).
            const active = registry.activeFor("assistant", "mock:42");
            activeDuringA = { jobId: active?.jobId, kind: active?.kind };
            // A's own declaration lands in A's own scope (job sc_A), not B's.
            await tools.get("scheduled_outcome")!.execute("t", { outcome: "changed", note: "A result" }, undefined, undefined, {} as never);
            t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "A new post" }], stopReason: "stop" }] });
            return;
          }
          const active = registry.activeFor("assistant", "mock:42");
          activeDuringB = { jobId: active?.jobId, kind: active?.kind };
          await tools.get("scheduled_outcome")!.execute("t", { outcome: "changed", note: "B result" }, undefined, undefined, {} as never);
          t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "B new post" }], stopReason: "stop" }] });
        });
        const fireA = t.bot.deliverFire({ ...WORK_JOB, id: "sc_A" }, false);
        await aRunning;
        const fireB = t.bot.deliverFire({ ...WORK_JOB, id: "sc_B" }, false);
        // Let B's deliverFire call begin (which the old code ran before the lane) overwrite nothing.
        await new Promise((r) => setTimeout(r, 20));
        // While A still holds the lane, the live scope must still be A's own job — B's queued
        // fire must not have clobbered it (the reported defect).
        expect(registry.activeFor("assistant", "mock:42")?.jobId).toBe("sc_A");
        releaseA();
        await Promise.all([fireA, fireB]);
        // Each turn saw its OWN job identity while running.
        expect(activeDuringA).toEqual({ jobId: "sc_A", kind: "task" });
        expect(activeDuringB).toEqual({ jobId: "sc_B", kind: "task" });
        // Both results are delivered (neither watcher muted the other).
        const texts = t.transport.pushed.map((p) => p.opts.text);
        expect(texts).toContain("A new post");
        expect(texts).toContain("B new post");
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    it("a failed model attempt's declaration does not mute the successful retry (finding 1c)", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        const tools = outcomeTools(t);
        let attempt = 0;
        // Two model specs so the cascade genuinely walks to a second attempt.
        const cascade = t.cascade as unknown as Record<string, ReturnType<typeof vi.fn>>;
        cascade.chainFor.mockReturnValue(["ollama/a", "ollama/b"]);
        cascade.firstHealthy.mockReturnValue("ollama/a");
        cascade.nextCandidate.mockReturnValue("ollama/b");
        cascade.resolveModel.mockReturnValue({ id: "m" });
        t.promptSpy.mockImplementation(async () => {
          attempt += 1;
          if (attempt === 1) {
            // Failed attempt declares "unchanged" and then errors — it must not stick.
            await tools.get("scheduled_outcome")!.execute("t", { outcome: "unchanged" }, undefined, undefined, {} as never);
            t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "429 rate limited" }] });
            return;
          }
          // The retry produces a useful result but declares NOTHING. The failed attempt's
          // stale "unchanged" must not mute it.
          t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "recovered result" }], stopReason: "stop" }] });
        });
        await t.bot.deliverFire(WORK_JOB, false);
        expect(attempt).toBeGreaterThanOrEqual(2);
        // The retry's useful output surfaces; the failed attempt's "unchanged" did not mute it.
        expect(t.transport.pushed.map((p) => p.opts.text)).toContain("recovered result");
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    // ── pibot-93y3 finding 2: textless actionable declaration must surface ────────────
    for (const outcome of ["failed", "blocked", "changed", "decision"] as const) {
      it(`surfaces a textless ${outcome} declaration once (no note, no text) (finding 2)`, async () => {
        const t = makeBot();
        try {
          await t.transport.say("remember this chat");
          t.transport.pushed.length = 0;
          const tools = outcomeTools(t);
          t.promptSpy.mockImplementation(async () => {
            const r = await tools.get("scheduled_outcome")!.execute("t", { outcome }, undefined, undefined, {} as never);
            expect((r.details as { ok?: boolean }).ok).toBe(true);
            t.emitSessionEvent({ type: "agent_end", messages: [] }); // no terminal text, no note
          });
          await t.bot.deliverFire(WORK_JOB, false);
          // Exactly one owner-facing message, and it is not a silent swallow.
          const texts = t.transport.pushed.map((p) => p.opts.text);
          expect(texts).toHaveLength(1);
          expect(texts[0]).toContain("produced no model output");
        } finally {
          fs.rmSync(t.dir, { recursive: true, force: true });
        }
      });
    }

    it("an empty/malformed declaration never mutes a useful result (finding 2)", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        const tools = outcomeTools(t);
        t.promptSpy.mockImplementation(async () => {
          // malformed "unchanged" (bad casing is normalised, but an unknown value is refused)
          const bad = await tools.get("scheduled_outcome")!.execute("t", { outcome: "nochange" }, undefined, undefined, {} as never);
          expect((bad.details as { ok?: boolean }).ok).toBe(false);
          t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "real result" }], stopReason: "stop" }] });
        });
        await t.bot.deliverFire(WORK_JOB, false);
        expect(t.transport.pushed.map((p) => p.opts.text)).toContain("real result");
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    it("a media-marker-only declaration is not a usable fallback for an actionable outcome (finding 2)", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        const tools = outcomeTools(t);
        t.promptSpy.mockImplementation(async () => {
          await tools.get("scheduled_outcome")!.execute("t", { outcome: "blocked" }, undefined, undefined, {} as never);
          // Media only, no readable copy and no note.
          t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "MEDIA: /tmp/x.png" }], stopReason: "stop" }] });
        });
        await t.bot.deliverFire(WORK_JOB, false);
        expect(t.transport.pushed.map((p) => p.opts.text).some((x) => x?.includes("produced no model output"))).toBe(true);
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });

    it("an ordinary earlier reply cannot hide a missing current result (finding 2)", async () => {
      const t = makeBot();
      try {
        await t.transport.say("remember this chat");
        t.transport.pushed.length = 0;
        // Seed the SESSION's stored history with an old assistant reply (the real fake session
        // keeps state.messages), then run a scheduled turn that produces nothing this time. A
        // receipt that read stale history would be suppressed by "yesterday's answer"; the
        // receipt must judge THIS occurrence's terminal output instead.
        const session = (await (t.agents.getOrCreateSession as unknown as () => Promise<unknown>)()) as {
          agent: { state: { messages: unknown[] } };
        };
        session.agent.state.messages = [{ role: "assistant", content: [{ type: "text", text: "yesterday's answer" }] }];
        t.promptSpy.mockImplementation(async () => {
          t.emitSessionEvent({ type: "agent_end", messages: [] });
        });
        await t.bot.deliverFire(WORK_JOB, false);
        const texts = t.transport.pushed.map((p) => p.opts.text);
        expect(texts.some((x) => x?.includes("produced no model output"))).toBe(true);
        expect(texts).not.toContain("yesterday's answer");
      } finally {
        fs.rmSync(t.dir, { recursive: true, force: true });
      }
    });
  });


  it("heartbeat jobs tick the heartbeat engine", async () => {
    const t = makeBot();
    await t.bot.deliverFire(
      {
        id: "hb:assistant", agentId: "assistant", chat: { transport: "internal", chatId: "heartbeat" },
        title: "heartbeat", kind: "heartbeat", dueAt: Date.now(), wake: "normal",
        delivery: "direct", status: "pending", createdAt: 0, firedCount: 1, internal: true,
      },
      false
    );
    expect(t.heartbeat.tick).toHaveBeenCalledWith("assistant");
  });

  it("heartbeat jobs adopt an agent-requested adaptive wakeup", async () => {
    const t = makeBot();
    (t.heartbeat as unknown as { takeNextWakeup: ReturnType<typeof vi.fn> }).takeNextWakeup = vi.fn(() => 2 * 3600e3);
    const job = {
      id: "hb:assistant", agentId: "assistant", chat: { transport: "internal", chatId: "heartbeat" },
      title: "heartbeat", kind: "heartbeat" as const, dueAt: Date.now(), wake: "normal" as const,
      delivery: "direct" as const, status: "pending" as const, createdAt: 0, firedCount: 1, internal: true,
      repeat: { everyMs: 45 * 60e3 },
    };
    await t.bot.deliverFire(job, false);
    expect((t.heartbeat as unknown as { takeNextWakeup: ReturnType<typeof vi.fn> }).takeNextWakeup).toHaveBeenCalledWith("assistant");
    expect(job.repeat.everyMs).toBe(2 * 3600e3);
  });

  it("heartbeat jobs without an adaptive request keep their base rhythm", async () => {
    const t = makeBot();
    const job = {
      id: "hb:assistant", agentId: "assistant", chat: { transport: "internal", chatId: "heartbeat" },
      title: "heartbeat", kind: "heartbeat" as const, dueAt: Date.now(), wake: "normal" as const,
      delivery: "direct" as const, status: "pending" as const, createdAt: 0, firedCount: 1, internal: true,
      repeat: { everyMs: 45 * 60e3 },
    };
    await t.bot.deliverFire(job, false);
    expect(job.repeat.everyMs).toBe(45 * 60e3);
  });

  it("suppresses sibling proactive output in chats owned by another agent", async () => {
    const t = makeBot();
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "creator"
        ? { id: "creator", dir: "/tmp/fake-creator", manifest: { name: "creator", heartbeat: { enabled: true, interval: "20m" } } }
        : { id: "assistant", dir: "/tmp/fake-assistant", manifest: { name: "assistant" } }
    );
    // creator carries a stale memory of the main chat (rebind cleanup normally
    // prunes these — this simulates the historical state the guard defends against)
    const b = t.bot as unknown as { agentChats: Map<string, Set<string>>; chatAgent: Map<string, string> };
    b.agentChats.set("creator", new Set(["mock:42"]));
    b.chatAgent.set("mock:42", "assistant"); // main chat owned by assistant now
    t.transport.pushed.length = 0;

    await t.bot.deliverToAgent("creator", "Opinions loaded, red pen ready.");

    expect(t.transport.pushed).toHaveLength(0); // no sibling chatter in the main chat
    expect(t.events.log).toHaveBeenCalledWith("creator", "system", expect.stringContaining("suppressed"));
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("still delivers proactive output via the agent's dedicated subbot transport", async () => {
    const t = makeBot();
    const creatorBot = new MockTransport("telegram:creator", "creator");
    t.bot.addTransport(creatorBot);
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "creator"
        ? { id: "creator", dir: "/tmp/fake-creator", manifest: { name: "creator", heartbeat: { enabled: true, interval: "20m" } } }
        : { id: "assistant", dir: "/tmp/fake-assistant", manifest: { name: "assistant" } }
    );
    await creatorBot.say("creator registers its home chat");
    await t.transport.say("/agent assistant"); // main chat stays the assistant's
    t.transport.pushed.length = 0;

    await t.bot.deliverToAgent("creator", "Draft review nudge");

    expect(creatorBot.pushed).toHaveLength(1);
    expect(t.transport.pushed).toHaveLength(0);
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("heartbeat speak reaches all chats of the agent", async () => {
    const t = makeBot();
    await t.transport.say("ping"); // registers chat
    t.transport.pushed.length = 0;
    await t.bot.deliverToAgent("assistant", "good morning ✨");
    expect(t.transport.lastText()).toBe("**[assistant]** good morning ✨"); // shared transport → sender attribution
  });

  it("heartbeat-originated sends carry an [heartbeat] tag on both transport kinds", async () => {
    const t = makeBot();
    await t.transport.say("ping"); // shared chat
    const own = new MockTransport("telegram:assistant", "assistant");
    t.bot.addTransport(own);
    await own.say("register dedicated chat");

    await t.bot.deliverToAgent("assistant", "check-in from the rhythm", { origin: "heartbeat" });
    expect(own.lastText()).toBe("[heartbeat] check-in from the rhythm");
    // dedicated identity wins: proactive output goes there only, shared bot stays silent
    expect(t.transport.lastText()).toBe("");
  });

  it("heartbeat origin is tagged together with the sender prefix on a shared transport", async () => {
    const t = makeBot();
    await t.transport.say("ping");
    t.transport.pushed.length = 0;
    await t.bot.deliverToAgent("assistant", "quiet tick", { origin: "heartbeat" });
    expect(t.transport.lastText()).toBe("**[assistant]** [heartbeat] quiet tick");
  });

  it("sendAsAgent attributes sends on shared transports and logs them", async () => {
    const t = makeBot();
    const res = await t.bot.sendAsAgent("assistant", "mock:42", "hello from the tool");
    expect(t.transport.lastText()).toBe("**[assistant]** hello from the tool");
    expect(t.events.log).toHaveBeenCalledWith("assistant", "send", expect.stringContaining("mock:42"));
    // the receipt names the destination even when the transport returns no message id
    expect(res.receipts?.[0]).toMatchObject({ peer: "mock:42" });
  });

  it("sendAsAgent skips the prefix on the agent's own bot", async () => {
    const t = makeBot();
    const own = new MockTransport("telegram:assistant", "assistant");
    t.bot.addTransport(own);
    await t.bot.sendAsAgent("assistant", "telegram:assistant:42", "own-identity post");
    expect(own.lastText()).toBe("own-identity post");
  });

  it("sendAsAgent rejects malformed targets and unknown transports", async () => {
    const t = makeBot();
    await expect(t.bot.sendAsAgent("assistant", "nonsense", "x")).rejects.toThrow(/transport:chatId/);
    await expect(t.bot.sendAsAgent("assistant", "nosuch:42", "x")).rejects.toThrow(/no transport/);
  });

  it("resolves per-agent telegram tokens: env overrides manifest overrides persisted settings", async () => {
    const t = makeBot();
    const attach = vi.fn(async () => ({ ok: true, botName: "@pimother_test_bot" }));
    (t.bot as unknown as { attachSubBot: unknown }).attachSubBot = attach;
    (t.agents.list as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: "assistant", dir: "/x", manifest: { name: "assistant", telegram: { token: "111:manifest" } } },
      { id: "coach", dir: "/y", manifest: { name: "coach" } },
      { id: "tax", dir: "/z", manifest: { name: "tax", telegram: { token: "333:manifest-only" } } },
    ]);
    const prev = process.env.PIBOT_TELEGRAM_TOKEN_ASSISTANT;
    process.env.PIBOT_TELEGRAM_TOKEN_ASSISTANT = "222:env";
    try {
      const r = await t.bot.attachConfiguredSubBots({ attempts: 1 });
      expect(attach).toHaveBeenCalledTimes(2);
      expect(attach).toHaveBeenCalledWith("assistant", "222:env"); // env beats manifest
      expect(attach).toHaveBeenCalledWith("tax", "333:manifest-only"); // manifest when no env
      expect(r.attached).toEqual(["assistant", "tax"]);
    } finally {
      if (prev === undefined) delete process.env.PIBOT_TELEGRAM_TOKEN_ASSISTANT;
      else process.env.PIBOT_TELEGRAM_TOKEN_ASSISTANT = prev;
    }
  });

  it("agents without a token stay on the shared bot (no attach attempt)", async () => {
    const t = makeBot();
    const attach = vi.fn(async () => ({ ok: true, botName: "@x" }));
    (t.bot as unknown as { attachSubBot: unknown }).attachSubBot = attach;
    const r = await t.bot.attachConfiguredSubBots({ attempts: 1 });
    expect(attach).not.toHaveBeenCalled();
    expect(r.attached).toEqual([]);
    expect(r.failed).toEqual([]);
  });

  it("suppresses heartbeat escalations for agents that own no chat", async () => {
    const t2 = makeBot();
    (t2.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "creator"
        ? { id: "creator", dir: "/tmp/fake-creator", manifest: { name: "creator", heartbeat: { enabled: true, interval: "20m" } } }
        : { id: "assistant", dir: "/tmp/fake-assistant", manifest: { name: "assistant" } }
    );
    await t2.transport.say("ping"); // main chat owns assistant
    t2.promptSpy.mockClear();

    await t2.bot.escalateToAgent("creator", "MEMORY.md is missing");

    expect(t2.promptSpy).not.toHaveBeenCalled();
    expect(t2.transport.lastText()).toBe(""); // nothing surfaced in someone else's chat
    expect(t2.events.log).toHaveBeenCalledWith("creator", "system", expect.stringContaining("suppressed"));
    fs.rmSync(t2.dir, { recursive: true, force: true });
  });

  it("escalations still work for the chat's own agent", async () => {
    const t2 = makeBot();
    await t2.transport.say("ping"); // assistant owns the main chat
    t2.promptSpy.mockClear();

    await t2.bot.escalateToAgent("assistant", "check in");

    expect(t2.promptSpy).toHaveBeenCalledTimes(1);
    expect(String(t2.promptSpy.mock.calls[0][0])).toContain("[heartbeat]");
    fs.rmSync(t2.dir, { recursive: true, force: true });
  });

  it("escalations route into the main session", async () => {
    const t = makeBot();
    await t.transport.say("ping");
    t.promptSpy.mockClear();
    await t.bot.escalateToAgent("assistant", "the user seems stressed, check in");
    expect(t.promptSpy).toHaveBeenCalledTimes(1);
    expect(String(t.promptSpy.mock.calls[0][0])).toContain("[heartbeat]");
  });
});
describe("PiBot question interception", () => {
  function spec() {
    return { text: "Which account?", options: ["client", "personal", "own-account", "unsure"] };
  }

  it("text answers a pending question instead of prompting the agent", async () => {
    const t = makeBot();
    const promise = t.bot.askUser("assistant", { transport: "mock", chatId: "42" }, spec());
    await vi.waitFor(() => expect(t.transport.lastCard()).toBeDefined());
    t.promptSpy.mockClear();
    await t.transport.say("personal");
    expect(t.promptSpy).not.toHaveBeenCalled();
    expect(await promise).toMatchObject({ choice: "personal", via: "text" });
  });

  it("button taps resolve pending questions", async () => {
    const t = makeBot();
    const promise = t.bot.askUser("assistant", { transport: "mock", chatId: "42" }, spec());
    await vi.waitFor(() => expect(t.transport.lastCard()).toBeDefined());
    const action = t.transport.lastCard()![1].action;
    t.promptSpy.mockClear();
    await t.transport.act(action);
    expect(t.promptSpy).not.toHaveBeenCalled();
    expect(await promise).toMatchObject({ choice: "personal", index: 1, via: "button" });
  });

  it("slash commands still work while a question is pending", async () => {
    const t = makeBot();
    const promise = t.bot.askUser("assistant", { transport: "mock", chatId: "42" }, spec());
    await vi.waitFor(() => expect(t.transport.lastCard()).toBeDefined());
    await t.transport.say("/status");
    expect(t.transport.pushed.some((p) => p.opts.text.includes("assistant"))).toBe(true);
    
    t.promptSpy.mockClear();
    await t.transport.say("unsure");
    expect(await promise).toMatchObject({ choice: "unsure" });
  });
});

describe("PiBot /newagent wizard", () => {
  it("walks name → job → vibe → proactivity and creates the agent", async () => {
    const t = makeBot();
    await t.transport.say("/newagent");

    // step 1: name
    await vi.waitFor(() => expect(t.transport.pushed.some((p) => p.opts.text.includes("What should I call"))).toBe(true));
    await t.transport.say("fitness");
    // step 2: job
    await vi.waitFor(() => expect(t.transport.pushed.some((p) => p.opts.text.includes("main job"))).toBe(true));
    await t.transport.say("Keeps me moving every day.");
    // step 3: vibe (buttons — tap the second option)
    await vi.waitFor(() => expect(t.transport.lastCard()).toBeDefined());
    await t.transport.act(t.transport.lastCard()![1].action);
    // step 4: proactivity
    await vi.waitFor(() => expect(t.transport.pushed.filter((p) => p.opts.text.includes("How proactive")).length).toBeGreaterThan(0));
    await t.transport.say("quiet — a couple of proactive messages a day");

    // creation happened with persona built from answers
    await vi.waitFor(() => expect(t.agents.createAgent).toHaveBeenCalled());
    expect(t.agents.createAgent).toHaveBeenCalledWith("fitness", expect.stringContaining("Keeps me moving every day."));
    await vi.waitFor(() => expect(t.transport.pushed.some((p) => p.opts.text.includes("Born: **fitness**"))).toBe(true));
    expect(t.transport.pushed.some((p) => p.opts.text.includes("Born: **fitness**"))).toBe(true);
  });
});

// ─── cascade dead-letter loop guards (Aug 2026 incident regression) ─────────

describe("cascade dead-letter loop guards", () => {
  let t: ReturnType<typeof makeBot>;

  beforeEach(() => {
    t = makeBot();
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue([]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    t.promptSpy.mockRejectedValue(new Error("402 payment required"));
  });
  afterEach(() => {
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("queues genuine user messages on cascade exhaustion and notifies the chat", async () => {
    await t.transport.say("hello there");
    expect(t.promptSpy).not.toHaveBeenCalled();
    expect(t.cascade.queueDead).toHaveBeenCalledTimes(1);
    expect(t.cascade.queueDead).toHaveBeenCalledWith(expect.objectContaining({ text: "hello there", agentId: "assistant", source: "user" }));
    expect(t.transport.lastText()).toContain("couldn't reach any model");
  });

  it("credit exhaustion produces a deterministic top-up notice naming the provider", async () => {
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["anthropic/claude"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("anthropic/claude");
    (t.cascade.noteFailure as ReturnType<typeof vi.fn>).mockReturnValue("credits");
    await t.transport.say("hello there");
    expect(t.cascade.queueDead).toHaveBeenCalledTimes(1);
    const text = t.transport.lastText();
    expect(text).toContain("ran out of API credits");
    expect(text).toContain("top up at the provider console");
    expect(text).toContain("anthropic");
    expect(text).not.toContain("couldn't reach any model");
  });

  it("auth exhaustion produces a distinct deterministic key/billing notice", async () => {
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["anthropic/claude"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("anthropic/claude");
    (t.cascade.noteFailure as ReturnType<typeof vi.fn>).mockReturnValue("auth");
    await t.transport.say("hello there");
    const text = t.transport.lastText();
    expect(text).toContain("couldn't authenticate with any provider");
    expect(text).toContain("Check the API keys / billing");
    expect(text).not.toContain("ran out of API credits");
  });

  it("credit holds from earlier turns still yield the credits notice when the chain is already down", async () => {
    (t.cascade.creditBlockedProviders as ReturnType<typeof vi.fn>).mockReturnValue(["anthropic"]);
    await t.transport.say("hello there");
    const text = t.transport.lastText();
    expect(text).toContain("ran out of API credits (anthropic)");
  });

  it("never queues host-generated prompts — they re-fire instead of compounding", async () => {
    await expect(t.bot.promptAgent(t.transport, "42", "assistant", "[scheduler] It's time for “stretch”")).rejects.toThrow("permitted model");
    expect(t.cascade.queueDead).not.toHaveBeenCalled();
    expect(t.transport.pushed.filter((p) => p.opts.text.startsWith("⚠︎"))).toHaveLength(0);
  });

  it("never queues a cascade retry note either (the stale [cascade-recover] guard missed the new prefix)", async () => {
    await expect(
      t.bot.promptAgent(
        t.transport,
        "42",
        "assistant",
        "[cascade] Internal: the previous attempt hit a provider error on ollama/glm-5.3-flash:cloud — continue answering the user's last message with the switched model. Do not mention models, errors, or failover."
      )
    ).rejects.toThrow("permitted model");
    expect(t.cascade.queueDead).not.toHaveBeenCalled();
  });

  it("flushDeadLetters drops a dead-lettered cascade retry note (loop guard)", async () => {
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce({
        id: "dl3", agentId: "assistant", transport: "mock", chatId: "42",
        text: "[cascade] Internal: the previous attempt hit a provider error on openai-codex/gpt-5.6-terra — continue answering the user's last message with the switched model. Do not mention models, errors, or failover.",
        createdAt: Date.now(), attempts: [], lastError: "x",
      })
      .mockReturnValue(undefined);
    const n = await t.bot.flushDeadLetters();
    expect(n).toBe(0);
    expect(t.promptSpy).not.toHaveBeenCalled();
  });

  it("flushDeadLetters drops host-sourced entries even without an internal prefix (bd pibot-c38)", async () => {
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce({
        id: "dl-host", agentId: "assistant", transport: "mock", chatId: "42",
        text: "Confirmed the location — saved it to the vault.",
        createdAt: Date.now(), attempts: [], lastError: "x", source: "host",
      })
      .mockReturnValue(undefined);
    const n = await t.bot.flushDeadLetters();
    expect(n).toBe(0);
    expect(t.promptSpy).not.toHaveBeenCalled();
  });

  it("flushDeadLetters replays raw text — no synthetic wrapper", async () => {
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockResolvedValue(undefined);
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce({ id: "dl2", agentId: "assistant", transport: "mock", chatId: "42", text: "stretch in 20m", createdAt: Date.now(), attempts: [], lastError: "x" })
      .mockReturnValue(undefined);
    const n = await t.bot.flushDeadLetters();
    expect(n).toBe(1);
    expect(t.promptSpy).toHaveBeenCalledTimes(1);
    const prompted = t.promptSpy.mock.calls[0][0] as string;
    expect(prompted).toContain("stretch in 20m");
    expect(prompted).not.toContain("[cascade-recover]");
  });

  it("keeps a provider-error replay queued without delivering partial assistant text or auto-retrying it", async () => {
    const original = {
      id: "dl-provider-error", agentId: "assistant", transport: "mock", chatId: "42",
      text: "book the train", createdAt: Date.now(), attempts: ["ollama/test"], lastError: "provider unavailable",
    };
    const queue = [original];
    const failedAssistant = {
      role: "assistant",
      content: [{ type: "text", text: "I booked the train" }],
      api: "openai-completions",
      provider: "ollama",
      model: "test",
      usage: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "error",
      errorMessage: "connection reset after partial response",
      timestamp: Date.now(),
    };
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>).mockImplementation(() => queue.shift());
    (t.cascade.unshiftDead as ReturnType<typeof vi.fn>).mockImplementation((dead) => { queue.unshift(dead); });
    (t.cascade.deadLetters as ReturnType<typeof vi.fn>).mockImplementation(() => queue);
    t.promptSpy.mockImplementation(async () => {
      t.emitSessionEvent({ type: "message_end", message: failedAssistant });
      t.emitSessionEvent({ type: "turn_end", message: failedAssistant, toolResults: [] });
      t.emitSessionEvent({ type: "agent_end", messages: [failedAssistant], willRetry: false });
    });

    const first = await t.bot.flushDeadLetters();
    const second = await t.bot.flushDeadLetters();

    expect({
      recovered: [first, second],
      promptCalls: t.promptSpy.mock.calls.length,
      pushedTexts: t.transport.pushed.map((push) => push.opts.text),
      requeued: (t.cascade.unshiftDead as ReturnType<typeof vi.fn>).mock.calls.length,
      queue,
    }).toEqual({
      recovered: [0, 0],
      promptCalls: 1,
      pushedTexts: [],
      requeued: 1,
      queue: [original],
    });
  });

  it("does not let a removed blocked replay suppress an unrelated later queue head", async () => {
    const blocked = {
      id: "dl-blocked", agentId: "assistant", transport: "mock", chatId: "42",
      text: "book the train", createdAt: Date.now(), attempts: [], lastError: "provider unavailable",
      automaticReplayBlocked: undefined as boolean | undefined,
    };
    const later = {
      id: "dl-later", agentId: "assistant", transport: "mock", chatId: "42",
      text: "tell me the weather", createdAt: Date.now() + 1, attempts: [], lastError: "provider unavailable",
      automaticReplayBlocked: undefined as boolean | undefined,
    };
    const queue = [blocked];
    const failedAssistant = {
      role: "assistant",
      content: [{ type: "text", text: "I booked the train" }],
      stopReason: "aborted",
      timestamp: Date.now(),
    };
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>).mockImplementation(() => queue.shift());
    (t.cascade.unshiftDead as ReturnType<typeof vi.fn>).mockImplementation((dead) => { queue.unshift(dead); });
    (t.cascade.deadLetters as ReturnType<typeof vi.fn>).mockImplementation(() => queue);
    t.promptSpy.mockImplementationOnce(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [failedAssistant], willRetry: false });
    });

    expect(await t.bot.flushDeadLetters()).toBe(0);
    expect(blocked.automaticReplayBlocked).toBe(true);

    queue.shift();
    queue.push(later);
    t.promptSpy.mockResolvedValueOnce(undefined);

    expect(await t.bot.flushDeadLetters()).toBe(1);
    expect(t.promptSpy).toHaveBeenCalledTimes(2);
  });

  it("delivers a successful terminal assistant output after an earlier failed attempt", async () => {
    const failedAssistant = {
      role: "assistant",
      content: [{ type: "text", text: "partial answer" }],
      stopReason: "error",
      errorMessage: "temporary provider failure",
      timestamp: Date.now(),
    };
    const successfulAssistant = {
      role: "assistant",
      content: [{ type: "text", text: "complete fallback answer" }],
      stopReason: "stop",
      timestamp: Date.now(),
    };
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockImplementationOnce(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [failedAssistant], willRetry: true });
      t.emitSessionEvent({ type: "agent_end", messages: [successfulAssistant], willRetry: false });
    });

    await expect(t.bot.promptAgent(t.transport, "42", "assistant", "answer this")).resolves.toBeUndefined();

    expect(t.transport.pushed.map((push) => push.opts.text)).toEqual(["complete fallback answer"]);
    expect(t.cascade.queueDead).not.toHaveBeenCalled();
    expect(t.cascade.noteSuccess).toHaveBeenCalledWith("ollama/test");
  });

  it("notifies the user when a turn is answered on a fallback model (primary down)", async () => {
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["primary/m", "fallback/m"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("fallback/m");
    (t.cascade.resolveModel as ReturnType<typeof vi.fn>).mockReturnValue({ id: "fallback" } as never);
    t.promptSpy.mockResolvedValue(undefined);

    await t.bot.promptAgent(t.transport, "42", "assistant", "hello");

    const notice = t.transport.pushed.map((p) => p.opts.text).find((text) => text.includes("answering on fallback model"));
    expect(notice).toBeTruthy();
    expect(notice).toContain("`fallback/m`");
    expect(notice).toContain("**primary/m**");
  });

  it("reports the fallback notice once, not once per message, while the primary stays down", async () => {
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["primary/m", "fallback/m"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("fallback/m");
    (t.cascade.resolveModel as ReturnType<typeof vi.fn>).mockReturnValue({ id: "fallback" } as never);
    t.promptSpy.mockResolvedValue(undefined);

    await t.bot.promptAgent(t.transport, "42", "assistant", "first");
    await t.bot.promptAgent(t.transport, "42", "assistant", "second");

    const notices = t.transport.pushed.filter((p) => p.opts.text.includes("answering on fallback model"));
    expect(notices).toHaveLength(1);
  });

  it("does not repeat fallback notices after recovery or a different fallback", async () => {
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["primary/m", "fallback/m", "other/m"]);
    (t.cascade.resolveModel as ReturnType<typeof vi.fn>).mockReturnValue({ id: "model" } as never);
    t.promptSpy.mockResolvedValue(undefined);
    for (const model of ["fallback/m", "primary/m", "fallback/m", "other/m"]) {
      await (t.bot as unknown as { maybeNotifyFallback: (...args: unknown[]) => Promise<void> })
        .maybeNotifyFallback(t.transport, "42", "mock::42", "assistant", model, "primary/m", "hello");
    }
    expect(t.transport.pushed.filter((p) => p.opts.text.includes("answering on fallback model"))).toHaveLength(1);
  });

  it("does not mistake historical assistant text for partial output on a terminal error", async () => {
    const original = {
      id: "dl-history", agentId: "assistant", transport: "mock", chatId: "42",
      text: "check the booking", createdAt: Date.now(), attempts: [], lastError: "provider unavailable",
      automaticReplayBlocked: undefined as boolean | undefined,
    };
    const priorAssistant = {
      role: "assistant",
      content: [{ type: "text", text: "an answer from the previous turn" }],
      stopReason: "stop",
      timestamp: Date.now() - 1,
    };
    const failedAssistant = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: "provider unavailable",
      timestamp: Date.now(),
    };
    const queue = [original];
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>).mockImplementation(() => queue.shift());
    (t.cascade.unshiftDead as ReturnType<typeof vi.fn>).mockImplementation((dead) => { queue.unshift(dead); });
    (t.cascade.deadLetters as ReturnType<typeof vi.fn>).mockImplementation(() => queue);
    t.promptSpy.mockImplementationOnce(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [priorAssistant, failedAssistant], willRetry: false });
    });

    expect(await t.bot.flushDeadLetters()).toBe(0);
    expect(original.automaticReplayBlocked).toBeUndefined();
    expect(t.transport.pushed).toEqual([]);
    expect(queue).toEqual([original]);
  });

  it("leaves a stale-route dead letter queued when the agent now prefers a dedicated route", async () => {
    const dedicated = new MockTransport("telegram:assistant", "assistant");
    t.bot.addTransport(dedicated);
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockResolvedValue(undefined);
    await dedicated.say("register the current dedicated route");
    t.promptSpy.mockClear();
    t.transport.pushed = [];
    dedicated.pushed = [];

    const stale = {
      id: "dl-stale-route", agentId: "assistant", transport: "mock", chatId: "42",
      text: "stale route message", createdAt: Date.now(), attempts: [], lastError: "models unavailable",
    };
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>).mockReturnValueOnce(stale).mockReturnValueOnce(undefined);

    expect(await t.bot.flushDeadLetters()).toBe(0);
    expect(t.promptSpy).not.toHaveBeenCalled();
    expect(t.cascade.unshiftDead).toHaveBeenCalledWith(stale);
  });

  it("still replays a dead letter addressed to the agent's current dedicated route", async () => {
    const dedicated = new MockTransport("telegram:assistant", "assistant");
    t.bot.addTransport(dedicated);
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockResolvedValue(undefined);
    await dedicated.say("register the current dedicated route");
    t.promptSpy.mockClear();
    dedicated.pushed = [];

    const current = {
      id: "dl-current-route", agentId: "assistant", transport: "telegram:assistant", chatId: "42",
      text: "current route message", createdAt: Date.now(), attempts: [], lastError: "models unavailable",
    };
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>).mockReturnValueOnce(current).mockReturnValueOnce(undefined);

    expect(await t.bot.flushDeadLetters()).toBe(1);
    expect(t.promptSpy).toHaveBeenCalledTimes(1);
    expect(t.promptSpy.mock.calls[0][0]).toContain("current route message");
    expect(t.cascade.unshiftDead).not.toHaveBeenCalled();
  });

  it("failed dead-letter recovery retains one item without notifying or re-queueing copies", async () => {
    const original = {
      id: "dl-focus", agentId: "assistant", transport: "mock", chatId: "42",
      text: "test", createdAt: Date.now(), attempts: ["ollama/test"], lastError: "402 payment required",
    };
    const queue = [original];
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>).mockImplementation(() => queue.shift());
    (t.cascade.queueDead as ReturnType<typeof vi.fn>).mockImplementation((dl) => {
      const copy = { id: `copy-${queue.length}`, ...dl };
      queue.push(copy);
      return copy;
    });
    (t.cascade.unshiftDead as ReturnType<typeof vi.fn>).mockImplementation((dl) => { queue.unshift(dl); });

    const n = await t.bot.flushDeadLetters();

    expect(n).toBe(0);
    expect(t.promptSpy).toHaveBeenCalledTimes(1);
    expect(t.cascade.queueDead).not.toHaveBeenCalled();
    expect(t.cascade.unshiftDead).toHaveBeenCalledWith(original);
    expect(queue).toEqual([original]);
    expect(t.transport.pushed.filter((p) => p.opts.text.startsWith("⚠︎"))).toHaveLength(0);
  });

  it("flushDeadLetters drops legacy wrapped meta-entries (loop guard)", async () => {
    (t.cascade.takeOneDead as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce({
        id: "dl1", agentId: "focuscoach", transport: "mock", chatId: "42", createdAt: Date.now(), attempts: [], lastError: "x",
        text: "[cascade-recover] (queued while all models were down, 11:06 PM): [cascade-recover] (queued while all models were down, 11:06 PM): [cascade-recover] (que",
      })
      .mockReturnValue(undefined);
    const n = await t.bot.flushDeadLetters();
    expect(n).toBe(0);
    expect(t.promptSpy).not.toHaveBeenCalled();
    expect(t.events.log).toHaveBeenCalledWith("focuscoach", "system", expect.stringContaining("loop guard"));
  });
});

describe("splitMediaLines", () => {
  it("extracts url and local-path media lines, strips them from text, caps at 3", async () => {
    const { splitMediaLines } = await import("./bot.js");
    const text = [
      "Here are the candidates:",
      "MEDIA: /tmp/a.jpg",
      "",
      "MEDIA: https://x.example/b.png",
      "extra note",
      "MEDIA: /tmp/c.jpg",
      "MEDIA: /tmp/d.jpg",
      "MEDIA: /tmp/e.jpg (this one is over the cap)",
    ].join("\n");
    const { text: clean, media } = splitMediaLines(text);
    expect(media).toEqual(["/tmp/a.jpg", "https://x.example/b.png", "/tmp/c.jpg"]);
    expect(clean).not.toContain("MEDIA:");
    expect(clean).toContain("Here are the candidates:");
    expect(clean).toContain("extra note");
expect(clean).not.toContain("/tmp/d.jpg");
  });
});

describe("MEDIA delivery observability", () => {
  const assistantWithMedia = {
    role: "assistant",
    content: [{ type: "text", text: "Files attached.\n\nMEDIA: /tmp/creator/linked.srt" }],
  };
  function primeTurn(t: ReturnType<typeof makeBot>) {
    (t.promptSpy as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      t.emitSessionEvent({ type: "message_end", message: assistantWithMedia });
      t.emitSessionEvent({ type: "turn_end", message: assistantWithMedia, toolResults: [] });
      t.emitSessionEvent({ type: "agent_end", messages: [assistantWithMedia], willRetry: false });
    });
  }

  it("records a dropped-media event when the transport cannot send media", async () => {
    const t = makeBot();
    (t.transport as { sendMedia?: unknown }).sendMedia = undefined; // exercise the no-capability path (the mock now defaults to sending)
    primeTurn(t);
    await t.transport.say("attach test");
    expect(t.transport.pushed.map((p) => p.opts.text)).toEqual(["Files attached."]);
    expect(t.events.log).toHaveBeenCalledWith("assistant", "system", expect.stringContaining("media dropped"));
    expect(t.events.log).toHaveBeenCalledWith("assistant", "system", expect.stringContaining("/tmp/creator/linked.srt"));
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("logs successful media sends with file, transport and chat", async () => {
    const t = makeBot();
    const sendMedia = vi.fn(async () => {});
    (t.transport as unknown as { sendMedia?: unknown }).sendMedia = sendMedia;
    primeTurn(t);
    await t.transport.say("attach test");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sendMedia).toHaveBeenCalledWith("42", "/tmp/creator/linked.srt");
    expect(t.events.log).toHaveBeenCalledWith("assistant", "media", expect.stringContaining("sent /tmp/creator/linked.srt"));
    fs.rmSync(t.dir, { recursive: true, force: true });
  });
});

describe("voice transcript echo", () => {
  it("does not echo by default — the transcript goes to the agent, not back to the chat", async () => {
    const t = makeBot();
    fs.writeFileSync(path.join(t.dir, "dictionary.json"), JSON.stringify({ entries: [{ from: "west", to: "WhisperKit" }] }));
    (t.stt.transcribe as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true, text: "I tested west today", provider: "whisperkit" });
    await t.transport.sayMedia({ kind: "voice", durationSec: 5 });
    expect(t.transport.pushed.some((p) => p.opts.text.startsWith("🎙"))).toBe(false);
    expect(t.promptSpy.mock.calls[0][0]).toContain("I tested WhisperKit today");
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("echoes only with PIBOT_VOICE_ECHO=1 (opt-in)", async () => {
    process.env.PIBOT_VOICE_ECHO = "1";
    try {
      const t2 = makeBot();
      await t2.transport.sayMedia({ kind: "voice", durationSec: 5 });
      expect(t2.transport.pushed.some((p) => p.opts.text.startsWith("🎙 spoken words"))).toBe(true);
      fs.rmSync(t2.dir, { recursive: true, force: true });
    } finally {
      delete process.env.PIBOT_VOICE_ECHO;
    }
  });
});

describe("task ack confirmations", () => {
  function sessionWithReply(text: string) {
    const messages: unknown[] = []; // prompt() appends the reply — fresh-only extraction reads this turn's own output
    return {
      agent: { state: { messages } },
      prompt: vi.fn(async () => {
        messages.push({ role: "assistant", content: [{ type: "text", text }] });
      }),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    };
  }

  it("owner-audience inter-agent task replies surface a passive ack line in the recipient's chat (bd pibot-jq9m)", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sessionWithReply("On it — leave it with me."));
    bBind(t, "assistant", "mock:42");
    await (t.bot as unknown as { agentTurn(a: string, f: string, text: string, timeoutMs?: number, origin?: { transport: string; chatId: string }, correlationId?: string, audience?: string): Promise<string> }).agentTurn(
      "assistant", "knower", "file the Berlin takeaways", undefined, { transport: "mock", chatId: "42" }, undefined, "owner"
    );
    expect(t.transport.pushed.some((p) => p.opts.text.includes("🤝 **assistant** accepted **knower**'s task: “file the Berlin takeaways”"))).toBe(true);
    expect(t.events.log).toHaveBeenCalledWith("assistant", "task-ack", expect.stringContaining("accepted"));
  });

  it("origin-chat routing: delegated work reports back to the chat the owner typed in", async () => {
    const t = makeBot();
    const sess = {
      agent: { state: { messages: [] as unknown[] } },
      prompt: vi.fn(async () => {
        sess.agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "Built and committed. Dashboard is live." }] });
      }),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    };
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sess);
    await (t.bot as unknown as { agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }, correlationId?: string, audience?: string): Promise<string> }).agentAsk(
      "fitness", "assistant", "implement the dashboard", undefined, { transport: "mock", chatId: "42" }, undefined, "owner"
    );
    // final status pushed into the origin chat, sender-attributed (shared transport)
    const status = t.transport.pushed.find((p) => p.opts.text.includes("Built and committed"));
    expect(status).toBeDefined();
    expect(status!.opts.text).toContain("[assistant]");
    // envelope told the target agent where the owner typed
    const promptArg = (sess.prompt as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(promptArg).toContain("Reply-to (owner's chat): mock:42");
    // trail: origin send is event-logged with a bounded preview
    expect(t.events.log).toHaveBeenCalledWith("assistant", "send", expect.stringContaining("mock:42"));
  });

  it("origin-chat routing: long delegated replies survive past the old 900-char cap", async () => {
    const t = makeBot();
    const tail = "TAIL-MARKER-cue-35-37-survive";
    const sess = sessionWithReply("A".repeat(900) + " … " + tail);
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sess);
    await (t.bot as unknown as { agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }, correlationId?: string, audience?: string): Promise<string> }).agentAsk(
      "fitness", "assistant", "long job with a long report", undefined, { transport: "mock", chatId: "42" }, undefined, "owner"
    );
    const status = t.transport.pushed.find((p) => p.opts.text.includes(tail));
    expect(status).toBeDefined(); // the tail must survive the origin-chat push
    expect(status!.opts.text).toContain("[assistant]"); // attribution kept
  });

  it("origin-chat routing: unknown origin transport degrades silently", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sessionWithReply("done"));
    await (t.bot as unknown as { agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }): Promise<string> }).agentAsk(
      "fitness", "assistant", "implement", undefined, { transport: "ghost", chatId: "42" }
    );
    expect(t.transport.pushed.length).toBe(0); // no push, no crash
  });

  it("internal audience: no acceptance, no reply push, no ack — even with an origin chat (bd pibot-jq9m)", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      sessionWithReply("internal diagnostics: groq argv … completed")
    );
    bBind(t, "assistant", "mock:42");
    await (t.bot as unknown as { agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }, correlationId?: string, audience?: string): Promise<string> }).agentAsk(
      "knower", "assistant", "internal transcription diagnostics", undefined, { transport: "mock", chatId: "42" }, undefined, "internal"
    );
    expect(t.transport.pushed.length).toBe(0);
    expect(t.events.log).not.toHaveBeenCalledWith("assistant", "task-ack", expect.anything());
  });

  it("owner audience: acceptance + final reply delivered to the origin chat (bd pibot-jq9m)", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      sessionWithReply("Built and committed. Dashboard is live.")
    );
    await (t.bot as unknown as { agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }, correlationId?: string, audience?: string): Promise<string> }).agentAsk(
      "fitness", "assistant", "implement the dashboard", undefined, { transport: "mock", chatId: "42" }, undefined, "owner"
    );
    expect(t.transport.pushed.some((p) => p.opts.text.includes("accepted"))).toBe(true);
    const status = t.transport.pushed.find((p) => p.opts.text.includes("Built and committed"));
    expect(status).toBeDefined();
    expect(status!.opts.text).toContain("[assistant]");
  });

  it("origin-chat routing: inter-agent questions render in the owner's chat", async () => {
    const t = makeBot();
    const sess = sessionWithReply("answered with the structured question");
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sess);
    let askHook: ((spec: unknown) => Promise<unknown>) | undefined;
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockImplementation(async (...args: unknown[]) => {
      askHook = args[4] as (spec: unknown) => Promise<unknown>;
      return sess;
    });
    const p = (t.bot as unknown as { agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }): Promise<string> }).agentAsk(
      "fitness", "assistant", "decide with me", undefined, { transport: "mock", chatId: "42" }
    );
    await vi.waitFor(() => expect(askHook).toBeDefined());
    // ask_user from the pair session renders into the origin chat
    const answerPromise = askHook!({ text: "Which framing?", options: ["survey", "interviews"] } as never) as Promise<unknown>;
    await vi.waitFor(() => {
      const pushed = t.transport.pushed.find((p2) => p2.opts.text.includes("Which framing?"));
      expect(pushed).toBeDefined();
    });
    const card = t.transport.pushed.find((p2) => p2.opts.text.includes("framing?"))!.opts.card!;
    const action = card.buttons[0].action; // tap "survey"
    expect(card.buttons.map((b) => b.label)).toEqual(["survey", "interviews"]);
    await (t.bot as unknown as { handleAction(t: unknown, chatId: string, action: string): Promise<void> }).handleAction(t.transport, "42", action);
    const answer = (await answerPromise) as { choice: string; via: string };
    expect(answer.choice).toBe("survey");
    await p; // the delegated turn completes
  });

  it("task acks respect the per-agent opt-out", async () => {
    const t = makeBot();
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "assistant" ? { id, dir: "/x", manifest: { name: id, comms: { taskAcks: false } } } : undefined
    );
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sessionWithReply("On it, will do."));
    bBind(t, "assistant", "mock:42");
    await (t.bot as unknown as { agentTurn(a: string, f: string, text: string): Promise<string> }).agentTurn(
      "assistant", "knower", "file the report"
    );
    expect(t.transport.pushed.some((p) => p.opts.text.includes("accepted"))).toBe(false);
  });

  it("owner task assignments in the agent's chat ack too", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sessionWithReply("On it — will do."));
    await t.transport.say("file the Berlin takeaways");
    // unthreaded owner lines quote the handed task, not the reply — quoting the
    // reply reads as if the reply were the task ("accepted your task: 'On it…'")
    expect(t.transport.pushed.some((p) => p.opts.text.includes("🤝 **assistant** accepted your task: “file the Berlin takeaways”"))).toBe(true);
  });

  it("wiring: transports forwarding the message id produce threaded acks", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sessionWithReply("On it — will do."));
    await t.transport.say("please file the Berlin takeaways today", 77);
    const ack = t.transport.pushed.find((p) => p.opts.text.includes("🤝"));
    expect(ack?.opts.replyToMessageId).toBe(77);
    // threaded lines are description-first — no attribution needed
    expect(ack?.opts.text).toBe("🤝 **assistant**: “On it — will do.”");
  });

  it("owner statements and questions never ack — even when the reply quotes completion words", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      sessionWithReply("That was a housekeeping receipt. The note says: report finished files, not intentions.")
    );
    await t.transport.say("received this in creator, [17. Sep 2026]: rotation serviced");
    expect(t.transport.pushed.some((p) => p.opts.text.includes("✅") || p.opts.text.includes("🤝") || p.opts.text.includes("🚫"))).toBe(false);
  });

  it("threaded owner turns on non-task statements stay silent too", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(
      sessionWithReply("Nothing changed in how the bots behave — the word finished was inside a quoted note.")
    );
    await t.transport.say("received this in creator, [17. Sep 2026]: rotation serviced", 55);
    expect(t.transport.pushed.some((p) => p.opts.text.includes("✅") || p.opts.text.includes("🤝") || p.opts.text.includes("🚫"))).toBe(false);
  });

  it("acks thread to the original task message when its id is known", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sessionWithReply("On it — will do."));
    await t.bot.handleIncoming(t.transport, "42", "please file the Berlin takeaways today", undefined, 77);
    const ack = t.transport.pushed.find((p) => p.opts.text.includes("🤝"));
    expect(ack?.opts.replyToMessageId).toBe(77);
    // threaded lines are description-first — no attribution needed
    expect(ack?.opts.text).toBe("🤝 **assistant**: “On it — will do.”");
  });

  it("chatter-trigger words never ack in owner chats", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sessionWithReply("On it — will do."));
    await t.transport.say("ok");
    expect(t.transport.pushed.some((p) => p.opts.text.includes("🤝"))).toBe(false);
  });

  function bBind(t: ReturnType<typeof makeBot>, agentId: string, ck: string): void {
    const b = t.bot as unknown as { agentChats: Map<string, Set<string>>; chatAgent: Map<string, string> };
    b.chatAgent.set(ck, agentId);
    b.agentChats.set(agentId, new Set([ck]));
  }
});

describe("widget demo trigger (Bot API 10.4)", () => {
  function withWidgetMethods(t: ReturnType<typeof makeBot>["transport"], sendWidget: () => { messageId?: number }): void {
    const f = t as unknown as Record<string, unknown>;
    f.sendWidget = vi.fn(sendWidget);
    f.answerWidgetQuery = vi.fn(async () => undefined);
    f.editMessageWidgetData = vi.fn(async () => undefined);
  }

  it("routes ONLY an explicit probe request in a private owner chat to the widget command, any language", async () => {
    for (const phrase of ["Widget demo!", "widget demo", "WIDGET  DEMO", "/widgetdemo", "демо", "Демо?", "виджет демо"]) {
      const t = makeBot();
      await t.transport.say(phrase);
      expect(t.transport.pushed.some((p) => p.opts.text.includes("widget cards") || p.opts.text.includes("Card sent") || p.opts.text.includes("could not send")), phrase).toBe(true);
    }
  });

  it("preserves ordinary link and development intent instead of hijacking it (bd pibot-0xpf.11)", async () => {
    // The observed failure: a demolab URL in an owner DM returned a probe rejection.
    const phrases = [
      "https://github.com/google-gemini/demolab/tree/main/skills/gemini-frontend-design",
      "Давайте создаем еще один демо.",
      "build me a demo of the checkout flow",
      "explain widget demos",
      "how does the демо card work?",
      "demo here: https://example.com/x",
    ];
    for (const phrase of phrases) {
      const t = makeBot();
      await t.transport.say(phrase);
      // never the probe card or its rejection; the turn reaches the agent instead
      expect(t.transport.pushed.some((p) => p.opts.text.includes("widget cards") || p.opts.text.includes("Card sent")), phrase).toBe(false);
      expect(t.promptSpy).toHaveBeenCalledTimes(1);
      expect(String(t.promptSpy.mock.calls[0][0])).toContain(phrase);
    }
  });

  it("lets a pending structured answer through even when it reads like a probe word", async () => {
    const t = makeBot();
    const answerViaText = vi.fn(() => true);
    (t.bot as unknown as { questions: { answerViaText: (ck: string, text: string) => boolean } }).questions.answerViaText = answerViaText;
    const sendWidget = vi.fn(() => ({ messageId: 7 }));
    withWidgetMethods(t.transport, sendWidget as unknown as () => { messageId?: number });
    await t.transport.say("demo");
    expect(answerViaText).toHaveBeenCalledWith("mock:42", "demo");
    expect(sendWidget).not.toHaveBeenCalled();
  });

  it("a working transport reports the card and registers its demo state; a failing one reports the honest reason", async () => {
    const ok = makeBot();
    withWidgetMethods(ok.transport, () => ({ messageId: 55 }));
    await ok.transport.say("демо");
    expect(ok.transport.lastText()).toContain("Card sent");
    const bad = makeBot();
    withWidgetMethods(bad.transport, () => {
      throw new Error("telegram sendWidget failed: HTTP 404");
    });
    await bad.transport.say("демо");
    expect(bad.transport.lastText()).toContain("Widget probe could not send");
    expect(bad.transport.lastText()).toContain("HTTP 404");
  });

  it("stacks no copies: a repeat within the cooldown points at the live card; after it expires it sends again", async () => {
    const t = makeBot();
    const send = vi.fn(() => ({ messageId: 99 }));
    withWidgetMethods(t.transport, send as unknown as () => { messageId?: number });
    const name = (t.transport as unknown as { name: string }).name;
    await t.transport.say("демо");
    expect(t.transport.lastText()).toContain("Card sent");
    await t.transport.say("widget demo");
    expect(send).toHaveBeenCalledTimes(1); // the second card would have been a stacked copy
    expect(t.transport.lastText()).toContain("already live");
    // a failed send arms no cooldown — the next request retries
    const bad = makeBot();
    const failing = vi.fn(() => {
      throw new Error("telegram sendWidget failed: HTTP 502");
    });
    withWidgetMethods(bad.transport, failing as unknown as () => { messageId?: number });
    await bad.transport.say("демо");
    await bad.transport.say("демо!"); // an explicit retry still counts as a fresh probe request
    expect(failing).toHaveBeenCalledTimes(2);
    // expired window: send a fresh card again
    const b = t.bot as unknown as { widgetDemoSentAt: Map<string, number> };
    b.widgetDemoSentAt.set(`${name}:42`, Date.now() - 11 * 60_000);
    await t.transport.say("демо");
    expect(send).toHaveBeenCalledTimes(2);
    expect(t.transport.lastText()).toContain("Card sent");
  });

  it("group and sub-bot chats keep normal routing even when they mention demo", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      agent: { state: { messages: [] } },
      prompt: vi.fn(async () => undefined),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    });
    await t.bot.handleIncoming(t.transport, "-1001234567890", "tell me about widget demos");
    expect(t.transport.pushed.some((p) => p.opts.text.includes("widget cards"))).toBe(false);
  });
});

describe("inter-agent run identity across timeout (bd pibot-jiqv)", () => {
  it("a timed-out ask stays one tracked run, and a same-request retry joins it instead of hitting busy", async () => {
    const t = makeBot();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const messages: unknown[] = [];
    const sess = {
      agent: { state: { messages } },
      prompt: vi.fn(async () => {
        await gate;
        messages.push({ role: "assistant", content: [{ type: "text", text: "rewrite finished" }] });
      }),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    };
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "assistant" ? { id, dir: "/x", manifest: { name: id } } : undefined
    );
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sess);
    const bot = t.bot as unknown as {
      agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }, correlationId?: string, audience?: string): Promise<string>;
    };
    const origin = { transport: "mock", chatId: "42" };

    await expect(bot.agentAsk("knower", "assistant", "rewrite the post in ChatGPT Pro", 10, origin, undefined, "owner"))
      .rejects.toThrow(/still running after 1s — do not resubmit/);
    // the retry is the same request: it joins the live run, so there is no second prompt
    await expect(bot.agentAsk("knower", "assistant", "rewrite the post in ChatGPT Pro", 10, origin, undefined, "owner"))
      .rejects.toThrow(/do not resubmit/);
    expect(sess.prompt).toHaveBeenCalledTimes(1);
    expect(t.transport.pushed.some((p) => p.opts.text.includes("busy"))).toBe(false);

    release();
    await vi.waitFor(() => expect(t.transport.pushed.some((p) => p.opts.text.includes("rewrite finished"))).toBe(true));
    const replies = t.transport.pushed.filter((p) => p.opts.text.includes("rewrite finished"));
    expect(replies).toHaveLength(1); // late completion reconciles once with the same run
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("a different request against a live run is refused with the run id, not resubmitted", async () => {
    const t = makeBot();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const sess = {
      agent: { state: { messages: [] as unknown[] } },
      prompt: vi.fn(async () => { await gate; }),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    };
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "assistant" ? { id, dir: "/x", manifest: { name: id } } : undefined
    );
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sess);
    const bot = t.bot as unknown as {
      agentTurn(a: string, f: string, text: string, timeoutMs?: number): Promise<string>;
    };

    await expect(bot.agentTurn("assistant", "knower", "rewrite A", 10)).rejects.toThrow(/still running/);
    await expect(bot.agentTurn("assistant", "knower", "rewrite B", 10))
      .rejects.toThrow(/busy with run run_.*\(.*rewrite A.*\) — do not resubmit/);
    expect(sess.prompt).toHaveBeenCalledTimes(1);
    release();
    fs.rmSync(t.dir, { recursive: true, force: true });
  });
});

describe("background task deadline preserves correlated delegate evidence (bd pibot-jiqv)", () => {
  let t: ReturnType<typeof makeBot>;
  let ledger: import("../durable/task-ledger.js").TaskLedger;
  let notes: string[];
  let messages: unknown[];

  const waitFor = async <T,>(read: () => Promise<T> | T, ok: (value: T) => boolean, ms = 4000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (ok(value)) return value;
      if (Date.now() > end) throw new Error(`timed out; last=${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  beforeEach(async () => {
    t = makeBot();
    notes = [];
    messages = [];
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    ledger = await openTaskLedger({
      runner: { run: (task) => t.bot.runLedgerTask(task), notify: async (_ck, text) => { notes.push(text); } },
    });
    // production wires the ledger onto the agent manager (src/index.ts); the reconciliation reads it there
    (t.agents as unknown as { tasks?: typeof ledger }).tasks = ledger;
    const session = {
      agent: { state: { messages } },
      prompt: t.promptSpy,
      subscribe: vi.fn(() => () => {}),
      setModel: vi.fn(async () => {}),
      setActiveToolsByName: vi.fn(),
      getActiveToolNames: vi.fn(() => [] as string[]),
      abort: vi.fn(async () => {}),
      isStreaming: false,
    };
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(session);
    t.promptSpy.mockImplementation(() => new Promise(() => {}));
    // Shorten only the duration; runLedgerTask still owns the deadline/partial decision.
    (t.bot as unknown as { taskDeadline: () => { minutes: number; ms: number } }).taskDeadline = () => ({ minutes: 0.05, ms: 300 });
  });

  afterEach(async () => {
    await ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  async function startTask(title = "transcribe the arjay audio") {
    const started = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title, instructions: "transcribe the arjay audio with the declared route" });
    const call = await waitFor(
      () => (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.find((c) => String(c[1]).includes(`task-${started.id}`)),
      (value) => value !== undefined,
    );
    return { id: started.id, hooks: call![5] as CommsHooks };
  }

  it("keeps exactly the correlated child result when it arrives before the deadline", async () => {
    const ask = vi.spyOn(t.bot as unknown as { agentAsk: (...args: unknown[]) => Promise<string> }, "agentAsk")
      .mockResolvedValue("Transcript ready.\nSaved: /Users/glebkalinin/.local/share/pibot/agents/knower/arjay.groq.txt");
    const { id, hooks } = await startTask();

    await hooks.askAgent("assistant", "pibot-dev", "transcribe the arjay audio", undefined, { transport: "mock", chatId: "42" }, "ask");

    const done = await waitFor(() => ledger.get(id), (entry) => entry?.status === "partial");
    await waitFor(async () => notes.length, (count) => count >= 1);
    expect(done?.result).toContain("delegate-returned, not independently verified");
    expect(done?.evidence).toContain("arjay.groq.txt");
    expect(done?.result).toContain("arjay.groq.txt");
    expect(done?.result).toContain("Remaining gate");
    expect(done?.status).toBe("partial");
    expect(notes.join("\n")).toContain("Task partial");
    expect(notes.join("\n")).not.toContain("Task failed");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("retains a failure when no correlated child result exists", async () => {
    const { id } = await startTask();
    const failed = await waitFor(() => ledger.get(id), (entry) => entry?.status === "failed");
    await waitFor(async () => notes.length, (count) => count >= 1);
    expect(failed?.error).toMatch(/took longer than/i);
    expect(failed?.evidence).toBeUndefined();
    expect(notes.join("\n")).toContain("Task failed");
    expect(notes.join("\n")).not.toContain("Task partial");
  });

  it("ignores an unrelated same-chat task's artifact and keeps the honest failure", async () => {
    const unrelated = path.join(t.dir, "unrelated-arjay.groq.txt");
    fs.writeFileSync(unrelated, "someone else's transcript");
    let prompts = 0;
    t.promptSpy.mockImplementation(async () => {
      prompts++;
      if (prompts === 1) {
        messages.push({ role: "assistant", content: [{ type: "text", text: `other work\n${unrelated}` }], stopReason: "stop", timestamp: 1 });
      } else {
        await new Promise(() => {});
      }
    });
    // A finished sibling task in the SAME chat, with its own artifact location.
    const sibling = await ledger.start({ agentId: "pibot-dev", chatKey: "mock:42", title: "other task", instructions: "other work", outputLocation: unrelated });
    await waitFor(() => ledger.get(sibling.id), (entry) => entry?.status === "done");
    notes.length = 0;

    const { id } = await startTask();
    const failed = await waitFor(() => ledger.get(id), (entry) => entry?.status === "failed");
    await waitFor(async () => notes.length, (count) => count >= 1);
    // No filesystem or sibling lookup: the parent record/notice must not claim that artifact.
    expect(JSON.stringify(failed)).not.toContain(unrelated);
    expect(notes.join("\n")).not.toContain(unrelated);
    expect(failed?.status).toBe("failed");
  });

  it("appends a late correlated result as partial evidence without re-notifying or marking done", async () => {
    let release!: (text: string) => void;
    const deferred = new Promise<string>((resolve) => { release = resolve; });
    vi.spyOn(t.bot as unknown as { agentAsk: (...args: unknown[]) => Promise<string> }, "agentAsk").mockReturnValue(deferred);
    const { id, hooks } = await startTask();
    const pending = hooks.askAgent("assistant", "pibot-dev", "transcribe the arjay audio", undefined, { transport: "mock", chatId: "42" }, "ask");

    const failed = await waitFor(() => ledger.get(id), (entry) => entry?.status === "failed");
    await waitFor(async () => notes.length, (count) => count === 1);
    expect(failed?.evidence).toBeUndefined();

    release("Transcript ready.\nSaved: /tmp/late-arjay.groq.txt");
    await pending;

    const amended = await waitFor(() => ledger.get(id), (entry) => Boolean(entry?.evidence?.includes("late-arjay.groq.txt")));
    expect(amended?.status).toBe("partial");
    expect(amended?.status).not.toBe("done");
    expect(notes).toHaveLength(1); // the deadline notice is not repeated
    expect(notes[0]).toContain("Task failed");
  });

  it("does not treat a no-reply or refusal as usable evidence", async () => {
    vi.spyOn(t.bot as unknown as { agentAsk: (...args: unknown[]) => Promise<string> }, "agentAsk")
      .mockResolvedValueOnce("(no reply)")
      .mockResolvedValueOnce("BLOCKED: no Groq credential");
    const { id, hooks } = await startTask();
    await hooks.askAgent("assistant", "pibot-dev", "transcribe", undefined, { transport: "mock", chatId: "42" }, "ask");
    await hooks.askAgent("assistant", "pibot-dev", "transcribe again", undefined, { transport: "mock", chatId: "42" }, "ask");

    const failed = await waitFor(() => ledger.get(id), (entry) => entry?.status === "failed");
    await waitFor(async () => notes.length, (count) => count >= 1);
    expect(failed?.evidence).toBeUndefined();
    expect(notes.join("\n")).toContain("Task failed");
    expect(notes.join("\n")).not.toContain("Task partial");
  });

  it("ignores agent_message deliveries, which are not delegate work evidence", async () => {
    vi.spyOn(t.bot as unknown as { agentAsk: (...args: unknown[]) => Promise<string> }, "agentAsk")
      .mockResolvedValue("Delivered to pibot-dev. Transcript ready /tmp/message.txt");
    const { id, hooks } = await startTask();
    await hooks.askAgent("assistant", "pibot-dev", "notify only", undefined, { transport: "mock", chatId: "42" }, "message");

    const failed = await waitFor(() => ledger.get(id), (entry) => entry?.status === "failed");
    await waitFor(async () => notes.length, (count) => count >= 1);
    expect(failed?.evidence).toBeUndefined();
  });

  it("reaches task evidence when agent_ask times out but the underlying turn finishes later", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let prompts = 0;
    t.promptSpy.mockImplementation(async () => {
      prompts++;
      if (prompts === 1) return new Promise(() => {}); // the parent task turn stays pending
      await gate;
      messages.push({ role: "assistant", content: [{ type: "text", text: "Transcript ready /tmp/after-ask-timeout.txt" }], stopReason: "stop", timestamp: 5 });
    });
    const { id, hooks } = await startTask();

    await expect(hooks.askAgent("assistant", "pibot-dev", "transcribe", 20, { transport: "mock", chatId: "42" }, "ask"))
      .rejects.toThrow(/still running|do not resubmit/);
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const done = await waitFor(() => ledger.get(id), (entry) => entry?.status === "partial");
    expect(done?.result).toContain("after-ask-timeout.txt");
  });

  it("a cached session's old hooks resolve the current attempt's collector on resume", async () => {
    let deadlineMs = 120;
    (t.bot as unknown as { taskDeadline: () => { minutes: number; ms: number } }).taskDeadline = () => ({ minutes: 0.05, ms: deadlineMs });
    vi.spyOn(t.bot as unknown as { agentAsk: (...args: unknown[]) => Promise<string> }, "agentAsk")
      .mockResolvedValue("Transcript ready /tmp/resumed.txt");
    const run = { agentId: "assistant", chatKey: "mock:42", taskId: "tk-resume", title: "resume", instructions: "work", attempt: 1, resumed: false, signal: new AbortController().signal } as unknown as import("../durable/task-ledger.js").TaskRun;

    const first = t.bot.runLedgerTask(run);
    await vi.waitFor(() => expect((t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0));
    const oldHooks = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls[0][5] as CommsHooks;
    await expect(first).rejects.toThrow(/took longer/i);

    deadlineMs = 400;
    const second = t.bot.runLedgerTask({ ...run, attempt: 2, resumed: true });
    // Attempt 2 registers its collector before creating the session; wait for that dispatch point.
    await vi.waitFor(() => expect((t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2));
    // The fake manager returns the same cached session; drive the OLD hooks (as a cached
    // session would) and prove the reply lands in attempt 2's collector.
    await oldHooks.askAgent("assistant", "pibot-dev", "transcribe", undefined, { transport: "mock", chatId: "42" }, "ask");
    const result = await second;
    expect(typeof result === "string" ? result : result.text).toContain("resumed.txt");
  });

  it("a cached attempt's late reply records under THAT attempt, not the earlier collector", async () => {
    const appended: Array<{ cause?: string; usable?: boolean }> = [];
    (t.agents as unknown as { tasks: unknown }).tasks = {
      appendEvidence: vi.fn(async (_id: string, _note: string, opts?: { cause?: string; usable?: boolean }) => { appended.push(opts ?? {}); return undefined; }),
    };
    let release!: (text: string) => void;
    const deferred = new Promise<string>((resolve) => { release = resolve; });
    vi.spyOn(t.bot as unknown as { agentAsk: (...args: unknown[]) => Promise<string> }, "agentAsk").mockReturnValue(deferred);
    let deadlineMs = 100;
    (t.bot as unknown as { taskDeadline: () => { minutes: number; ms: number } }).taskDeadline = () => ({ minutes: 0.05, ms: deadlineMs });
    const base = { agentId: "assistant", chatKey: "mock:42", taskId: "tk-cached-late", title: "cached", instructions: "work", attempt: 1, resumed: false, signal: new AbortController().signal } as unknown as import("../durable/task-ledger.js").TaskRun;

    const first = t.bot.runLedgerTask(base);
    await vi.waitFor(() => expect((t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0));
    const oldHooks = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls[0][5] as CommsHooks;
    await expect(first).rejects.toThrow(/took longer/i);

    // Attempt 2 ends by CANCELLATION, not the deadline.
    deadlineMs = 5000;
    const controller = new AbortController();
    const second = t.bot.runLedgerTask({ ...base, attempt: 2, resumed: true, signal: controller.signal });
    await vi.waitFor(() => expect((t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2));
    const pending = oldHooks.askAgent("assistant", "pibot-dev", "transcribe", undefined, { transport: "mock", chatId: "42" }, "ask");
    pending.catch(() => {});
    controller.abort();
    await expect(second).rejects.toThrow(/cancelled/);

    release("Transcript ready /tmp/cached-late.txt");
    await pending;
    await vi.waitFor(() => expect(appended.length).toBe(1));
    // If the reply had reverted to attempt 1's collector, cause would be "deadline".
    expect(appended[0]).toMatchObject({ cause: "late", usable: true });
  });

  it("does not retain a collector when session setup rejects or the session is busy", async () => {
    const map = (t.bot as unknown as { taskEvidence: Map<string, unknown> }).taskEvidence;
    const base = { agentId: "assistant", chatKey: "mock:42", taskId: "tk-setup-err", title: "setup", instructions: "work", attempt: 1, resumed: false, signal: new AbortController().signal } as unknown as import("../durable/task-ledger.js").TaskRun;

    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("session build failed"));
    await expect(t.bot.runLedgerTask(base)).rejects.toThrow(/session build failed/);
    expect(map.has("tk-setup-err")).toBe(false);

    const busy = { agent: { state: { messages: [] as unknown[] } }, prompt: t.promptSpy, subscribe: vi.fn(() => () => {}), abort: vi.fn(async () => {}), isStreaming: true };
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValueOnce(busy);
    await expect(t.bot.runLedgerTask({ ...base, taskId: "tk-busy" })).rejects.toThrow(/session is busy/);
    expect(map.has("tk-busy")).toBe(false);
  });

  it("a deadline whose abort synchronously resolves the prompt is never a false done", async () => {
    const ask = vi.spyOn(t.bot as unknown as { agentAsk: (...args: unknown[]) => Promise<string> }, "agentAsk")
      .mockResolvedValue("Transcript ready /tmp/abort-resolve.txt");
    const calls = t.agents.getOrCreateSession as ReturnType<typeof vi.fn>;

    async function deadlineRun(taskId: string, evidence: boolean) {
      let settle!: () => void;
      const session = {
        agent: { state: { messages: [] as unknown[] } },
        prompt: vi.fn(() => new Promise<void>((resolve) => { settle = resolve; })),
        subscribe: vi.fn(() => () => {}),
        // Synchronously settles the prompt while the deadline timer is firing.
        abort: vi.fn(() => { settle(); return Promise.resolve(); }),
        isStreaming: false,
      };
      calls.mockResolvedValueOnce(session);
      const before = calls.mock.calls.length;
      const run = t.bot.runLedgerTask({ agentId: "assistant", chatKey: "mock:42", taskId, title: "deadline", instructions: "work", attempt: 1, resumed: false, signal: new AbortController().signal } as unknown as import("../durable/task-ledger.js").TaskRun);
      await vi.waitFor(() => expect(calls.mock.calls.length).toBeGreaterThan(before));
      if (evidence) await (calls.mock.calls.at(-1)![5] as CommsHooks).askAgent("assistant", "pibot-dev", "transcribe", undefined, { transport: "mock", chatId: "42" }, "ask");
      return run;
    }

    await expect(deadlineRun("tk-resolve-evidence", true)).resolves.toMatchObject({ status: "partial" });
    await expect(deadlineRun("tk-resolve-none", false)).rejects.toThrow(TaskDeadlineError);
    expect(ask).toHaveBeenCalled();
  });

  it("a deadline whose abort rejects with a generic cancellation Error still reports the deadline", async () => {
    vi.spyOn(t.bot as unknown as { agentAsk: (...args: unknown[]) => Promise<string> }, "agentAsk")
      .mockResolvedValue("Transcript ready /tmp/abort-reject.txt");
    const calls = t.agents.getOrCreateSession as ReturnType<typeof vi.fn>;

    async function deadlineRun(taskId: string, evidence: boolean) {
      let fail!: (e: Error) => void;
      const session = {
        agent: { state: { messages: [] as unknown[] } },
        prompt: vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; })),
        subscribe: vi.fn(() => () => {}),
        abort: vi.fn(() => { fail(new Error("aborted by provider")); return Promise.resolve(); }),
        isStreaming: false,
      };
      calls.mockResolvedValueOnce(session);
      const before = calls.mock.calls.length;
      const run = t.bot.runLedgerTask({ agentId: "assistant", chatKey: "mock:42", taskId, title: "deadline", instructions: "work", attempt: 1, resumed: false, signal: new AbortController().signal } as unknown as import("../durable/task-ledger.js").TaskRun);
      await vi.waitFor(() => expect(calls.mock.calls.length).toBeGreaterThan(before));
      if (evidence) await (calls.mock.calls.at(-1)![5] as CommsHooks).askAgent("assistant", "pibot-dev", "transcribe", undefined, { transport: "mock", chatId: "42" }, "ask");
      return run;
    }

    await expect(deadlineRun("tk-reject-evidence", true)).resolves.toMatchObject({ status: "partial" });
    await expect(deadlineRun("tk-reject-none", false)).rejects.toThrow(TaskDeadlineError);
  });

  it("owner cancellation stays cancelled even while the deadline timer exists", async () => {
    const calls = t.agents.getOrCreateSession as ReturnType<typeof vi.fn>;
    const session = {
      agent: { state: { messages: [] as unknown[] } },
      prompt: vi.fn(() => new Promise(() => {})),
      subscribe: vi.fn(() => () => {}),
      abort: vi.fn(async () => {}),
      isStreaming: false,
    };
    calls.mockResolvedValueOnce(session);
    const controller = new AbortController();
    const before = calls.mock.calls.length;
    const run = t.bot.runLedgerTask({ agentId: "assistant", chatKey: "mock:42", taskId: "tk-owner-cancel", title: "cancel", instructions: "work", attempt: 1, resumed: false, signal: controller.signal } as unknown as import("../durable/task-ledger.js").TaskRun);
    await vi.waitFor(() => expect(calls.mock.calls.length).toBeGreaterThan(before));
    controller.abort();
    await expect(run).rejects.toThrow(/cancelled/);
  });

  it("does not share an in-flight ask across different task correlations", async () => {
    const session = {
      agent: { state: { messages: [] as unknown[] } },
      prompt: t.promptSpy,
      subscribe: vi.fn(() => () => {}),
      setModel: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
      isStreaming: false,
    };
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(session);
    t.promptSpy.mockImplementation(async () => { session.isStreaming = true; await new Promise(() => {}); });
    const bot = t.bot as unknown as { agentAsk: (from: string, to: string, q: string, ms?: number, origin?: unknown, correlationId?: string) => Promise<string> };
    const origin = { transport: "mock", chatId: "42" };

    const a = bot.agentAsk("assistant", "pibot-dev", "same question", 20, origin, "taskA");
    a.catch(() => {});
    await vi.waitFor(() => expect(t.promptSpy).toHaveBeenCalledTimes(1));
    await expect(bot.agentAsk("assistant", "pibot-dev", "same question", 20, origin, "taskB")).rejects.toThrow(/busy/);
    await expect(bot.agentAsk("assistant", "pibot-dev", "same question", 20, origin, "taskA")).rejects.toThrow(/still running|do not resubmit/);
    expect(t.promptSpy).toHaveBeenCalledTimes(1);
  });
});

describe("session capability inventory at the acceptance path (bd pibot-4wq1)", () => {
  function emptySession() {
    return {
      agent: { state: { messages: [] } },
      prompt: vi.fn(async () => {}),
      setModel: vi.fn(async () => {}),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    };
  }

  it("records the delegated target's ACTUAL authorised capability set at acceptance", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(emptySession());
    const inventory = {
      agentId: "assistant",
      sessionKey: "assistant::agent::assistant::from-knower",
      chatKey: "agent::assistant::from-knower",
      capabilities: ["memory"],
      unavailable: ["commitments"],
      capabilityContext: "- memory_save and memory_recall manage durable notes owned by this agent.",
      authorisedTools: ["memory_save", "memory_recall"],
      activeTools: ["memory_save", "memory_recall"],
      evidence: "live-session" as const,
      builtManifestSha: "sha-a",
      currentManifestSha: "sha-a",
      stale: false,
      builtAt: 0,
    };
    (t.agents as unknown as { sessionInventory: unknown }).sessionInventory = vi.fn((_agentId: string, chatKey: string) =>
      chatKey === "agent::assistant::from-knower" ? inventory : undefined
    );

    await (t.bot as unknown as { agentTurn(a: string, f: string, text: string): Promise<string> }).agentTurn(
      "assistant", "knower", "file the Berlin takeaways"
    );

    const lines = (t.events.log as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => String(call[2]))
      .filter((line) => line.includes("session-inventory"));
    expect(lines.some((line) => line.includes("delegation accepted from knower"))).toBe(true);
    expect(lines.some((line) => line.includes("live-session"))).toBe(true);
    expect(lines.some((line) => line.includes("memory_save"))).toBe(true);
    expect(lines.some((line) => line.includes("commitment_capture"))).toBe(false); // no unavailable grant surfaced
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("never claims a live inventory when the manager exposes none", async () => {
    const t = makeBot();
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(emptySession());
    await (t.bot as unknown as { agentTurn(a: string, f: string, text: string): Promise<string> }).agentTurn(
      "assistant", "knower", "a quick inter-agent question"
    );
    const lines = (t.events.log as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[2]));
    expect(lines.some((line) => line.includes("session-inventory"))).toBe(false);
    fs.rmSync(t.dir, { recursive: true, force: true });
  });
});

describe("chat routing ownership", () => {
  type RoutingBot = {
    agentChats: Map<string, Set<string>>;
    chatAgent: Map<string, string>;
    transports: Map<string, Transport>;
    primaryChat(job: { agentId: string; chat?: { transport: string; chatId: string } }): string | null;
    rememberChat(agentId: string, ck: string): void;
    reconcileChatMemories(): void;
  };
  const bot = (t: ReturnType<typeof makeBot>) => t.bot as unknown as RoutingBot;

  it("primaryChat routes internal jobs to a chat the agent owns, never a rebound memory", () => {
    const t = makeBot();
    const b = bot(t);
    b.transports.set("telegram", { name: "telegram" } as unknown as Transport);
    b.transports.set("telegram:coach", { name: "telegram:coach", boundAgentId: "coach" } as unknown as Transport);
    b.chatAgent.set(ownerChatKey(), "assistant"); // main chat rebound to assistant
    b.agentChats.set("coach", new Set([ownerChatKey(), ownerChatKey("coach")]));
    expect(b.primaryChat({ agentId: "coach", chat: { transport: "internal", chatId: "brief" } })).toBe(ownerChatKey("coach"));
    // captured concrete chat the agent no longer owns → falls back to the owned one
    expect(b.primaryChat({ agentId: "coach", chat: { transport: "telegram", chatId: OWNER_CHAT_ID } })).toBe(ownerChatKey("coach"));
    // still-owned captured chat → honored
    expect(b.primaryChat({ agentId: "coach", chat: { transport: "telegram:coach", chatId: OWNER_CHAT_ID } })).toBe(ownerChatKey("coach"));
    // nothing owned at all → null (caller suppresses instead of misdelivering)
    b.agentChats.delete("coach");
    expect(b.primaryChat({ agentId: "coach", chat: { transport: "internal", chatId: "brief" } })).toBeNull();
  });

  it("rebinding a chat drops it from the previous owner's memory", () => {
    const t = makeBot();
    const b = bot(t);
    b.chatAgent.set(ownerChatKey(), "assistant");
    b.agentChats.set("assistant", new Set([ownerChatKey()]));
    b.rememberChat("knower", ownerChatKey());
    expect(b.chatAgent.get(ownerChatKey())).toBe("knower");
    expect(b.agentChats.get("assistant")?.has(ownerChatKey())).toBe(false);
    expect(b.agentChats.get("knower")?.has(ownerChatKey())).toBe(true);
  });

  it("boot reconcile prunes stale memories and keeps owned ones", () => {
    const t = makeBot();
    const b = bot(t);
    b.transports.set("telegram:creator", { name: "telegram:creator", boundAgentId: "creator" } as unknown as Transport);
    b.chatAgent.set(ownerChatKey(), "knower");
    b.agentChats.set("focuscoach", new Set([ownerChatKey()]));
    b.agentChats.set("creator", new Set([ownerChatKey("creator")]));
    b.agentChats.set("knower", new Set([ownerChatKey()]));
    b.reconcileChatMemories();
    expect(b.agentChats.get("focuscoach")).toBeUndefined();
    expect(b.agentChats.get("creator")?.has(ownerChatKey("creator"))).toBe(true);
    expect(b.agentChats.get("knower")?.has(ownerChatKey())).toBe(true);
  });
});

describe("morning brief scheduling — one bot only", () => {
  function runBriefEnsure(t: ReturnType<typeof makeBot>, agents: unknown[]): void {
    const b = t.bot as unknown as { ensureMorningBriefJob(a: unknown): void };
    for (const a of agents) b.ensureMorningBriefJob(a);
  }

  it("schedules the brief only for the default agent and prunes stale brief jobs of others", () => {
    const t = makeBot();
    const agents = [
      { id: "assistant", dir: "/x", manifest: { name: "assistant", heartbeat: { enabled: true, interval: "45m" } } },
      { id: "coach", dir: "/y", manifest: { name: "coach", heartbeat: { enabled: true, interval: "30m" } } },
    ];
    (t.agents.list as ReturnType<typeof vi.fn>).mockReturnValue(agents);
    (t.scheduler.get as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "brief:coach" ? { id, kind: "morning-brief" } : undefined);
    runBriefEnsure(t, agents);
    const ensured = ((t.scheduler.ensure as ReturnType<typeof vi.fn>).mock.calls as Array<Array<unknown>>).map((c) => (c[0] as { id: string }).id);
    expect(ensured).toContain("brief:assistant");
    expect(ensured).not.toContain("brief:coach");
    expect(t.scheduler.cancel).toHaveBeenCalledWith("brief:coach");
  });

  it("a non-default agent can opt in via manifest.heartbeat.morningBrief", () => {
    const t = makeBot();
    const agents = [
      { id: "assistant", dir: "/x", manifest: { name: "assistant", heartbeat: { enabled: true, interval: "45m" } } },
      { id: "coach", dir: "/y", manifest: { name: "coach", heartbeat: { enabled: true, interval: "30m", morningBrief: true } } },
    ];
    (t.agents.list as ReturnType<typeof vi.fn>).mockReturnValue(agents);
    runBriefEnsure(t, agents);
    const ensured = ((t.scheduler.ensure as ReturnType<typeof vi.fn>).mock.calls as Array<Array<unknown>>).map((c) => (c[0] as { id: string }).id);
    expect(ensured).toContain("brief:coach");
    expect(t.scheduler.cancel).not.toHaveBeenCalled();
  });

  it("prunes stale brief jobs even when the agent's heartbeat is disabled", () => {
    const t = makeBot();
    const agents = [
      { id: "coach", dir: "/y", manifest: { name: "coach", heartbeat: { enabled: false, interval: "30m" } } },
    ];
    (t.agents.list as ReturnType<typeof vi.fn>).mockReturnValue(agents);
    (t.scheduler.get as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "brief:coach" ? { id, kind: "morning-brief" } : undefined);
    runBriefEnsure(t, agents);
    expect(t.scheduler.cancel).toHaveBeenCalledWith("brief:coach");
  });
});

describe("schedule failure notices", () => {
  it("excludes the failing chat from the notice target — no phantom-session recreation loop", async () => {
    const { bot, transport } = makeBot();
    const b = bot as unknown as {
      agentChats: Map<string, Set<string>>;
      chatAgent: Map<string, string>;
      transports: Map<string, Transport>;
    };
    const phantom = new MockTransport("telegram");
    b.transports.set("telegram", phantom);
    // assistant "owns" the phantom chat (telegram:123) and one real chat
    b.agentChats.set("assistant", new Set(["telegram:123", ownerChatKey()]));
    b.chatAgent.set("telegram:123", "assistant");
    b.chatAgent.set(ownerChatKey(), "assistant");

    const job = {
      id: "sc_x",
      agentId: "assistant",
      chat: { transport: "telegram", chatId: "123" },
      title: "morning brief",
    } as unknown as Schedule;
    await bot.notifyScheduleFailure(job, "could not be delivered");

    expect(phantom.pushed.some((p) => p.chatId === "123")).toBe(false); // nothing into the failing chat
    expect(phantom.pushed.some((p) => p.chatId === OWNER_CHAT_ID)).toBe(true); // the real chat gets it
  });

  it("suppresses the notice when the agent owns no real chat", async () => {
    const { bot, events } = makeBot();
    const b = bot as unknown as {
      agentChats: Map<string, Set<string>>;
      chatAgent: Map<string, string>;
      transports: Map<string, Transport>;
    };
    const phantom = new MockTransport("telegram");
    b.transports.set("telegram", phantom);
    b.agentChats.set("assistant", new Set(["telegram:123"]));
    b.chatAgent.set("telegram:123", "assistant");

    const job = {
      id: "sc_x",
      agentId: "assistant",
      chat: { transport: "telegram", chatId: "123" },
      title: "morning brief",
    } as unknown as Schedule;
    await bot.notifyScheduleFailure(job, "could not be delivered");

    expect(phantom.pushed.length).toBe(0); // no notice into the phantom
    expect((events.log as ReturnType<typeof vi.fn>).mock.calls.some((c) => String(c[2]).includes("suppressed"))).toBe(true);
  });
});

describe("silent turns — a turn that produces no text must not leave the owner guessing", () => {
  // Sep 18 incident: a genuine question to pibot-dev ran 14 tool calls and ended on a
  // reasoning-only terminal message. Nothing was pushed, no error, no log line — the
  // owner's chat simply stayed silent and looked like a dead bot.
  function sessionWithMessages(messages: unknown[]) {
    return {
      agent: { state: { messages } },
      prompt: vi.fn(async () => {}),
      setModel: vi.fn(async () => {}),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    };
  }
  const userTurn = { role: "user", content: [{ type: "text", text: "[Fri, Sep 18, 2026, 3:55 PM]\n\nanalyse the whole flow" }] };
  const reasoningOnly = { role: "assistant", content: [{ type: "thinking", thinking: "weighing options…" }], stopReason: "stop" };
  const toolCallOnly = { role: "assistant", content: [{ type: "toolCall", name: "read", args: {} }], stopReason: "toolUse" };
  const narrated = { role: "assistant", content: [{ type: "text", text: "Now the Telegram transport:" }], stopReason: "toolUse" };

  async function runTurn(t: ReturnType<typeof makeBot>, prompt: string, messages: unknown[]) {
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sessionWithMessages(messages));
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    await t.bot.promptAgent(t.transport, "42", "assistant", prompt);
    return t.transport.pushed.filter((p) => p.opts.text.includes("without a reply"));
  }

  it("announces the silence on a genuine user turn instead of pushing nothing", async () => {
    const t = makeBot();
    const notices = await runTurn(t, "analyse the whole flow", [userTurn, narrated, toolCallOnly, reasoningOnly]);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.opts.text).toContain("1 tool call");
    expect(t.events.log).toHaveBeenCalledWith("assistant", "system", expect.stringContaining("silent turn"));
  });

  it("does not narrate stale intermediate text as if it were the answer", async () => {
    const t = makeBot();
    const notices = await runTurn(t, "analyse the whole flow", [userTurn, narrated, reasoningOnly]);
    expect(t.transport.pushed.some((p) => p.opts.text.includes("Now the Telegram transport:"))).toBe(false);
    expect(notices).toHaveLength(1);
  });

  it("stays quiet for host-generated prompts — a heartbeat may legitimately say nothing", async () => {
    const t = makeBot();
    const notices = await runTurn(t, "[heartbeat] stretch and check the queue", [userTurn, reasoningOnly]);
    expect(notices).toHaveLength(0);
    expect(t.events.log).not.toHaveBeenCalledWith("assistant", "system", expect.stringContaining("silent turn"));
  });

  it("stays quiet when the terminal message does carry a reply", async () => {
    const t = makeBot();
    const replied = { role: "assistant", content: [{ type: "text", text: "Here is the analysis." }], stopReason: "stop" };
    const notices = await runTurn(t, "analyse the whole flow", [userTurn, replied]);
    expect(notices).toHaveLength(0);
  });

  it("counts only the current turn's tool calls, not the whole session", async () => {
    const t = makeBot();
    const olderTurn = { role: "user", content: [{ type: "text", text: "[Thu, Sep 17, 2026]\n\nearlier ask" }] };
    const olderTools = [
      { role: "assistant", content: [{ type: "toolCall", name: "read" }, { type: "toolCall", name: "read" }], stopReason: "toolUse" },
    ];
    const notices = await runTurn(t, "analyse the whole flow", [olderTurn, ...olderTools, userTurn, toolCallOnly, reasoningOnly]);
    expect(notices[0]?.opts.text).toContain("1 tool call");
  });
});

describe("turn identity + failed attachments (silent-loss fixes)", () => {
  /** Drive a turn through the real wiring (sessionFor subscribes the listener). */
  function wireTurn(t: ReturnType<typeof makeBot>, replyText: string | null) {
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockImplementation(async () => {
      if (replyText === null) return;
      t.emitSessionEvent({
        type: "agent_end",
        messages: [{ role: "assistant", content: [{ type: "text", text: replyText }] }],
      });
    });
  }
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("stamps every reply with its turn's identity, not its text", async () => {
    const t = makeBot();
    wireTurn(t, "On it.");
    await t.bot.promptAgent(t.transport, "42", "assistant", "do X", { incomingMessageId: 101 });
    await t.bot.promptAgent(t.transport, "42", "assistant", "do X", { incomingMessageId: 102 });

    const replies = t.transport.pushed.filter((p) => p.opts.text === "On it.");
    expect(replies).toHaveLength(2); // the same words answering two messages are not a duplicate
    expect(replies.map((p) => p.opts.dedupeKey)).toEqual([
      expect.stringContaining("msg:101"),
      expect.stringContaining("msg:102"),
    ]);
  });

  it("gives a turn with no incoming message a unique key rather than falling back to text", async () => {
    const t = makeBot();
    wireTurn(t, "Same words.");
    await t.bot.promptAgent(t.transport, "42", "assistant", "one");
    await t.bot.promptAgent(t.transport, "42", "assistant", "two");

    const keys = t.transport.pushed.filter((p) => p.opts.text === "Same words.").map((p) => p.opts.dedupeKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("surfaces a failed attachment instead of only logging it to the console", async () => {
    const t = makeBot();
    (t.transport as unknown as { sendMedia: unknown }).sendMedia = vi.fn(async () => {
      throw new Error("file too big");
    });
    wireTurn(t, "Report attached.\n\nMEDIA: /tmp/flow-review.md");
    await t.bot.promptAgent(t.transport, "42", "assistant", "send the report");
    await settle();

    expect(t.events.log).toHaveBeenCalledWith("assistant", "system", expect.stringContaining("media send failed"));
    const notice = t.transport.pushed.find((p) => p.opts.text.includes("couldn't deliver the attachment"));
    expect(notice?.opts.text).toContain("flow-review.md");
  });

  it("stays quiet when the attachment arrives", async () => {
    const t = makeBot();
    (t.transport as unknown as { sendMedia: unknown }).sendMedia = vi.fn(async () => {});
    wireTurn(t, "Report attached.\n\nMEDIA: /tmp/ok.md");
    await t.bot.promptAgent(t.transport, "42", "assistant", "send the report");
    await settle();

    expect(t.transport.pushed.some((p) => p.opts.text.includes("couldn't deliver"))).toBe(false);
    expect(t.events.log).toHaveBeenCalledWith("assistant", "media", expect.stringContaining("ok.md"));
  });

  it("oversized attachments become a private tailnet link instead of a failed upload", async () => {
    const t = makeBot();
    const big = path.join(t.dir, "big-export.zip");
    fs.writeFileSync(big, Buffer.alloc(24 * 1024 * 1024, 7)); // > 20MB pibot cap
    const sendMedia = vi.fn(async () => {});
    (t.transport as unknown as { sendMedia: unknown }).sendMedia = sendMedia;
    const hostname = vi.fn(async () => "https://macbook-pro-4.tail1234.ts.net");
    (t.bot as unknown as { mediaBaseOverride?: unknown }).mediaBaseOverride = hostname;
    wireTurn(t, `Export attached.\n\nMEDIA: ${big}`);
    await t.bot.promptAgent(t.transport, "42", "assistant", "send the export");
    await settle();

    expect(sendMedia).not.toHaveBeenCalled(); // no doomed upload attempt
    const notice = t.transport.pushed.find((p) => p.opts.text.includes("📦"));
    expect(notice?.opts.text).toContain("big-export.zip");
    expect(notice?.opts.text).toContain("https://macbook-pro-4.tail1234.ts.net/media/big-export.zip?t=");
    expect(t.events.log).toHaveBeenCalledWith("assistant", "media", expect.stringContaining("tailnet link"));
    fs.rmSync(big, { force: true });
  });
});

describe("dev-turn start confirmation", () => {
  it("dev agent turn start: stable 🛠 badge instead of the emoji cycle", async () => {
    const t = makeBot();
    await t.bot.promptAgent(t.transport, t.transport.chatId, "pibot-dev", "dig into the flow");
    t.emitSessionEvent({ type: "agent_start" });
    expect(t.transport.workBadges).toEqual([["42", "👨‍💻"]]);
    expect(t.transport.working.length).toBe(0);
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("ordinary agent turn start: emoji cycle, no badge", async () => {
    const t = makeBot();
    await t.transport.say("hello");
    t.emitSessionEvent({ type: "agent_start" });
    expect(t.transport.working.length).toBe(1);
    expect(t.transport.workBadges.length).toBe(0);
    fs.rmSync(t.dir, { recursive: true, force: true });
  });
});

describe("post-boot confirmation", () => {
  it("sends one 🟢 line to the owner's main chat, with offline sub-bots surfaced", async () => {
    const t = makeBot();
    await t.transport.say("hi"); // binds the default agent's chat
    t.transport.pushed.length = 0;
    await t.bot.notifyBoot({ attached: ["tax"], failed: ["knower"] });
    const text = t.transport.pushed.map((p) => p.opts.text).join("\n");
    expect(text).toContain("🟢 pibot restarted");
    expect(text).toContain("1 agent · telegram offline · 1 sub-bot attached");
    expect(text).toContain("⚠︎ offline: knower");
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("reports repaired-route schedules once, without resuming them", async () => {
    const t = makeBot();
    await t.transport.say("hi"); // binds the default agent's chat
    t.transport.pushed.length = 0;
    const paused = {
      id: "sc_1", agentId: "pibot", title: "stretch", kind: "reminder" as const,
      chat: { transport: "telegram", chatId: "42" }, dueAt: Date.now(),
      wake: "normal" as const, delivery: "direct" as const, status: "paused" as const,
      createdAt: Date.now(), firedCount: 3,
      pauseReason: "Delivery route needs repair: transport unavailable",
    };
    await t.bot.reportRepairedSchedules([paused]);
    const text = t.transport.pushed.map((p) => p.opts.text).join("\n");
    expect(text).toContain("1 scheduled item stopped earlier");
    expect(text).toContain("sc_1");
    expect(text).toContain("nothing was sent automatically");
    // reporting is not resuming
    expect(paused.status).toBe("paused");
    // and an empty list is silence, not an empty message
    t.transport.pushed.length = 0;
    await t.bot.reportRepairedSchedules([]);
    expect(t.transport.pushed).toHaveLength(0);
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("stays silent when no chat is bound (suppression, not a crash)", async () => {
    const t = makeBot();
    await expect(t.bot.notifyBoot({ attached: [], failed: [] })).resolves.toBeUndefined();
    expect(t.transport.pushed).toHaveLength(0);
    fs.rmSync(t.dir, { recursive: true, force: true });
  });
});

describe("nudge feedback cards", () => {
  it("heartbeat-origin pushes carry the 👍/👎/🔎/later card and record the nudge id", async () => {
    const t = makeBot();
    const commitments = {
      deliverHeartbeatSpeak: vi.fn(),
      handleNudgeAction: vi.fn(async () => "Noted — more of this 👍"),
      onFire: vi.fn(async () => {}),
    };
    (t.bot as unknown as { deps: { commitments: unknown } }).deps.commitments = commitments;
    const bBind2 = (t as unknown as { bot: { rememberChat: (a: string, c: string) => void } }).bot;
    bBind2.rememberChat("assistant", "mock:42");
    await t.bot.deliverToAgent("assistant", "research signals look interesting", { origin: "heartbeat" });
    const push = t.transport.pushed.find((p) => p.opts.text.includes("research signals"));
    expect(push?.opts.card?.buttons.map((b) => b.label)).toEqual(["👍", "👎", "🔎", "⏰ later"]);
    expect(push?.opts.card?.buttons[0].action).toMatch(/^nudge:nv\w+:up$/);
    expect(commitments.deliverHeartbeatSpeak).toHaveBeenCalledWith("assistant", true, expect.stringMatching(/^nv/));
    // card tap routes to the engine
    await t.bot.handleAction(t.transport, "42", "nudge:nv000001:up");
    expect(commitments.handleNudgeAction).toHaveBeenCalledWith("nudge:nv000001:up", "42");
  });

  it("non-heartbeat pushes carry no nudge card", async () => {
    const t = makeBot();
    const commitments = { deliverHeartbeatSpeak: vi.fn(), handleNudgeAction: vi.fn() };
    (t.bot as unknown as { deps: { commitments: unknown } }).deps.commitments = commitments;
    (t as unknown as { bot: { rememberChat: (a: string, c: string) => void } }).bot.rememberChat("assistant", "mock:42");
    await t.bot.deliverToAgent("assistant", "plain update", {});
    expect(t.transport.pushed.at(-1)?.opts.card).toBeUndefined();
  });
});

describe("acceptance acks for delegated work", () => {
  it("origin chat sees an immediate accepted-ack before the final result", async () => {
    const t = makeBot();
    const sess = {
      agent: { state: { messages: [] as unknown[] } },
      prompt: vi.fn(async () => {
        sess.agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "Built and committed. Dashboard is live." }] });
      }),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    };
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sess);
    // release the session prompt only after a tick so the ack has time to land first
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    sess.prompt = vi.fn(async () => { await gate; sess.agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "Built and committed. Dashboard is live." }] }); });
    setTimeout(release, 20);
    await (t.bot as unknown as { agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }, correlationId?: string, audience?: string): Promise<string> }).agentAsk(
      "fitness", "assistant", "implement the dashboard", undefined, { transport: "mock", chatId: "42" }, undefined, "owner"
    );
    const texts = t.transport.pushed.map((p) => p.opts.text);
    const ackIdx = texts.findIndex((x) => x.includes("accepted"));
    const doneIdx = texts.findIndex((x) => x.includes("Dashboard is live"));
    expect(ackIdx).toBeGreaterThanOrEqual(0);
    expect(ackIdx).toBeLessThan(doneIdx); // ack precedes the result
    expect(texts[ackIdx]).toContain("[assistant]");
  });

  it("agentAsk never replays prior-turn assistant text when this turn produced none (pibot-dff)", async () => {
    const t = makeBot();
    const sess = {
      agent: { state: { messages: [{ role: "assistant", content: [{ type: "text", text: "1. https://sierra.ai/blog/introducing-personal-agent-protocol — the stale Oct-14 digest" }] }] } },
      prompt: vi.fn(async () => {
        // wedged session: the model appends an EMPTY assistant message, nothing else
        (sess.agent.state.messages as unknown[]).push({ role: "assistant", content: [] });
      }),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    };
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sess);
    const reply = await (t.bot as unknown as { agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }): Promise<string> }).agentAsk(
      "fitness", "assistant", "fresh digest, do NOT list any sources"
    );
    expect(reply).toBe("(no reply)"); // NOT the stale Sierra digest — replay is dead
  });

  it("agentAsk surfaces an explicit model error instead of stale content (pibot-dff)", async () => {
    const t = makeBot();
    const sess = {
      agent: { state: { messages: [] as unknown[] } },
      prompt: vi.fn(async () => {
        // provider failure: prompt() resolves, the error lands on the assistant message
        (sess.agent.state.messages as unknown[]).push({ role: "assistant", errorMessage: "HTTP 502 from ollama gateway", content: [] });
      }),
      subscribe: vi.fn(() => () => {}),
      isStreaming: false,
    };
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue(sess);
    await expect(
      (t.bot as unknown as { agentAsk(f: string, to: string, q: string, timeoutMs?: number, origin?: { transport: string; chatId: string }): Promise<string> }).agentAsk(
        "fitness", "assistant", "anything"
      )
    ).rejects.toThrow(/HTTP 502 from ollama gateway/);
  });
});

describe("minimal voice communication", () => {
  const TECH = "Fixed it — see https://github.com/glebis/pibot/pull/42 and the notes in /Users/gleb/ai_projects/pibot/src/core/bot.ts.";
  function wire(t: ReturnType<typeof makeBot>, reply: string) {
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockImplementation(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: reply }] }] });
    });
  }
  const lastReply = (t: ReturnType<typeof makeBot>) => t.transport.pushed.at(-1)?.opts.text ?? "";

  it("is off by default and leaves replies alone", async () => {
    const t = makeBot();
    wire(t, TECH);
    await t.bot.promptAgent(t.transport, "42", "assistant", "what did you do");
    expect(lastReply(t)).toBe(TECH);
  });

  it("/minimal on turns it on, persists it, and strips the reply", async () => {
    const t = makeBot();
    await t.transport.say("/minimal on");
    expect(lastReply(t)).toContain("Minimal voice: **on**");
    const reply = lastReply(t);

    wire(t, TECH);
    await t.bot.promptAgent(t.transport, "42", "assistant", "what did you do");
    const out = lastReply(t);
    expect(out).not.toContain("https://github.com");
    expect(out).not.toContain("/Users/gleb/ai_projects/pibot/src/core/");
    expect(out).toContain("bot.ts"); // file name survives, path does not
    expect(out).not.toBe(reply);

    // durable: the override is in the state file, not just in memory
    const state = JSON.parse(fs.readFileSync(path.join(t.dir, "state.json"), "utf8")) as { minimalChats?: Record<string, boolean> };
    expect(state.minimalChats).toEqual({ "mock:42": true });
  });

  it("reports where the current setting comes from, and turns back off", async () => {
    const t = makeBot();
    await t.transport.say("/minimal");
    expect(lastReply(t)).toContain("minimal voice: **off**");
    await t.transport.say("/minimal on");
    await t.transport.say("/minimal");
    expect(lastReply(t)).toContain("set here with /minimal");
    await t.transport.say("/minimal off");
    wire(t, TECH);
    await t.bot.promptAgent(t.transport, "42", "assistant", "again");
    expect(lastReply(t)).toBe(TECH);
  });

  it("a per-chat override beats the agent's manifest default", async () => {
    const t = makeBot();
    // production's getAgent returns the cached LoadedAgent; pin it so the manifest
    // mutation is visible to later reads (the stub otherwise rebuilds the object)
    const agentInstance = t.agents.getAgent("assistant")!;
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockReturnValue(agentInstance);
    agentInstance.manifest.speech = { minimal: true };
    wire(t, TECH);
    await t.bot.promptAgent(t.transport, "42", "assistant", "with the manifest default on");
    expect(lastReply(t)).toContain("bot.ts"); // filtered
    expect(lastReply(t)).not.toContain("https://github.com");

    await t.transport.say("/minimal off"); // explicit per-chat wins, even against the manifest
    await t.bot.promptAgent(t.transport, "42", "assistant", "overridden off");
    expect(lastReply(t)).toBe(TECH);

    // ...and /minimal default hands control back to the agent's manifest
    await t.transport.say("/minimal default");
    await t.bot.promptAgent(t.transport, "42", "assistant", "back to the manifest default");
    expect(lastReply(t)).not.toContain("https://github.com");
  });

  it("never filters an operational notice — silence is not an option", async () => {
    const t = makeBot();
    await t.transport.say("/minimal on");
    const notice = "⚠️ **assistant** finished that turn without a reply — ask again, or say “continue”.";
    wire(t, "warm up the session listener");
    await t.bot.promptAgent(t.transport, "42", "assistant", "warm up");
    t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: notice }] }] });
    await vi.waitFor(() => expect(t.transport.pushed.some((p) => p.opts.text === notice)).toBe(true));
  });

  it("hands the session a spoken-text styler that caps (so the AUDIO is minimal, not just the caption)", async () => {
    const t = makeBot();
    await t.transport.say("/minimal on");
    wire(t, "ok");
    await t.bot.promptAgent(t.transport, "42", "assistant", "say it");
    const call = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.at(-1)!;
    const styler = call.at(-1) as (text: string) => string;
    expect(typeof styler).toBe("function");
    const spoken = styler(
      "First sentence here. Second sentence here. Third one. Fourth one. Fifth one. " +
      "Then a path /Users/gleb/ai_projects/pibot/src/core/bot.ts and https://x.com/y.",
    );
    expect(spoken).not.toContain("/Users/");
    expect(spoken).not.toContain("https://");
    expect(spoken.split(".").filter((s) => s.trim()).length).toBeLessThanOrEqual(4);
  });

  it("honours an explicit path request for that turn only, then shortens again", async () => {
    const t = makeBot();
    await t.transport.say("/minimal on");
    wire(t, TECH);
    await t.bot.promptAgent(t.transport, "42", "assistant", "what's the full path of the file you edited?");
    expect(lastReply(t)).toContain("/Users/gleb/ai_projects/pibot/src/core/bot.ts");
    await t.bot.promptAgent(t.transport, "42", "assistant", "thanks — and what did you change?");
    expect(lastReply(t)).not.toContain("/Users/");
    expect(lastReply(t)).toContain("bot.ts");
  });

  it("stamps the prompt with the speakable-style directive when on, and not when off", async () => {
    const t = makeBot();
    wire(t, "ok");
    await t.bot.promptAgent(t.transport, "42", "assistant", "plain ask");
    const plain = (t.promptSpy.mock.calls.at(-1)![0] as string);
    expect(plain).not.toMatch(/Replying for listening/);

    await t.transport.say("/minimal on");
    await t.bot.promptAgent(t.transport, "42", "assistant", "styled ask");
    const styled = (t.promptSpy.mock.calls.at(-1)![0] as string);
    expect(styled).toMatch(/Replying for listening/);
    expect(styled).toMatch(/full path only when the request explicitly asks/i);
  });
});

describe("/goal — a bounded autonomy loop", () => {
  function wire(t: ReturnType<typeof makeBot>, replies: string[] = ["step done"]) {
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    let i = 0;
    t.promptSpy.mockImplementation(async () => {
      const text = replies[Math.min(i++, replies.length - 1)];
      t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text }] }] });
    });
  }
  const last = (t: ReturnType<typeof makeBot>) => t.transport.pushed.at(-1)?.opts.text ?? "";
  const goalState = (t: ReturnType<typeof makeBot>) => JSON.parse(fs.readFileSync(path.join(t.dir, "state.json"), "utf8")).goals;

  it("sets a goal, persists it, injects it into the prompt, and takes the first step", async () => {
    const t = makeBot();
    wire(t);
    await t.transport.say("/goal research three agent memory systems");
    expect(t.transport.pushed.some((p) => p.opts.text.match(/🎯 Goal set — research three/))).toBe(true);

    const prompts = t.promptSpy.mock.calls.map((c) => String(c[0]));
    expect(prompts.some((p) => p.includes("[goal] start:"))).toBe(true);
    expect(prompts.some((p) => p.includes("[goal] research three agent memory systems") && p.includes("turn 1 of 8"))).toBe(true);
    expect(goalState(t)["mock:42"]).toMatchObject({ objective: "research three agent memory systems", maxTurns: 8 });
  });

  it("continues while the judge says continue, and stops when it says done", async () => {
    const t = makeBot();
    wire(t);
    const verdicts = [
      { verdict: "continue" as const, reason: "next: pricing" },
      { verdict: "continue" as const, reason: "next: latency" },
      { verdict: "done" as const, reason: "all three compared with sources" },
    ];
    let judged = 0;
    (t.bot as unknown as { deps: { goalIO: unknown } }).deps.goalIO = {
      draftContract: async () => null,
      judge: async () => verdicts[Math.min(judged++, verdicts.length - 1)],
    };
    await t.transport.say("/goal compare three memory systems");
    // the chain runs to completion inside the awaited command, so the counts are settled
    const prompts = t.promptSpy.mock.calls.map((c) => String(c[0]));
    expect(prompts.filter((p) => p.includes("[goal] keep going")).length).toBe(2);
    expect(goalState(t)["mock:42"].status).toBe("done");
    expect(t.transport.pushed.some((p) => p.opts.text.includes("Goal complete"))).toBe(true);
  });

  it("stops at the turn budget even if the judge never says done", async () => {
    const t = makeBot();
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockImplementation(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "step done" }] }] });
    });
    (t.bot as unknown as { deps: { goalIO: unknown } }).deps.goalIO = {
      draftContract: async () => null,
      judge: async () => ({ verdict: "continue" as const, reason: "still going" }),
    };
    await t.transport.say("/goal an endless goal");
    const prompts = t.promptSpy.mock.calls.map((c) => String(c[0]));
    // the kick-off turn plus (maxTurns - 1) continuations, then the budget stops it
    expect(prompts.filter((p) => p.includes("[goal] keep going")).length).toBe(7);
    expect(goalState(t)["mock:42"].turnsUsed).toBe(8);
    expect(t.transport.pushed.some((p) => p.opts.text.includes("budget spent"))).toBe(true);
  });

  it("auto-pauses when the judge cannot be understood, instead of burning the budget", async () => {
    const t = makeBot();
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockImplementation(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "step done" }] }] });
    });
    (t.bot as unknown as { deps: { goalIO: unknown } }).deps.goalIO = { draftContract: async () => null, judge: async () => null };
    await t.transport.say("/goal something vague");
    // three unreadable verdicts auto-pause it; it must not run the full budget
    const prompts = t.promptSpy.mock.calls.map((c) => String(c[0]));
    expect(prompts.filter((p) => p.includes("[goal] keep going")).length).toBe(2);
    expect(goalState(t)["mock:42"]).toMatchObject({ parseFailures: 3, status: "paused" });
    expect(t.transport.pushed.some((p) => p.opts.text.includes("Goal paused"))).toBe(true);
  });

  it("goal surfaces carry contextual pause/resume buttons and taps route to the commands", async () => {
    const t = makeBot();
    wire(t, ["step one"]);
    (t.bot as unknown as { deps: { goalIO: unknown } }).deps.goalIO = { draftContract: async () => null, judge: async () => ({ verdict: "wait" as const, reason: "needs the owner" }) };
    await t.transport.say("/goal compare memory systems");

    // setting an active goal offers Pause
    const setPush = t.transport.pushed.find((p) => p.opts.text.includes("🎯 Goal set"));
    expect(setPush?.opts.card?.buttons.map((b) => b.action)).toEqual(["goal:pause"]);

    // a wait notice offers Continue (nudge the agent) + Resume (reset to active)
    const waitPush = t.transport.pushed.find((p) => p.opts.text.includes("⏳ Goal waiting"));
    expect(waitPush?.opts.card?.buttons.map((b) => b.action)).toEqual(["continue", "goal:resume"]);

    // tap: pause → paused with a Resume button; tap resume → active again
    await t.bot.handleAction(t.transport, "42", "goal:pause");
    expect(goalState(t)["mock:42"].status).toBe("paused");
    const pausedPush = t.transport.pushed.find((p) => p.opts.card?.buttons.some((b) => b.action === "goal:resume"));
    expect(pausedPush).toBeTruthy();

    await t.bot.handleAction(t.transport, "42", "goal:resume");
    expect(goalState(t)["mock:42"].status).toBe("active");
  });

  it("pause stops the loop, resume restarts it, clear forgets it", async () => {
    const t = makeBot();
    wire(t);
    const judge = vi.fn(async () => ({ verdict: "continue" as const, reason: "next" }));
    (t.bot as unknown as { deps: { goalIO: unknown } }).deps.goalIO = { draftContract: async () => null, judge };
    await t.transport.say("/goal one");
    await t.transport.say("/goal pause");
    expect(last(t)).toMatch(/🎯 \*\*paused\*\*/);
    const before = judge.mock.calls.length;
    await t.bot.promptAgent(t.transport, "42", "assistant", "an unrelated message");
    expect(judge.mock.calls.length).toBe(before); // no judge call while paused

    await t.transport.say("/goal resume");
    expect(goalState(t)["mock:42"].status).toBe("active");
    await t.transport.say("/goal clear");
    expect(goalState(t)["mock:42"]).toBeUndefined();
  });

  it("a newer message from the owner steers instead of being looped over", async () => {
    const t = makeBot();
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockImplementation(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "step done" }] }] });
    });
    (t.bot as unknown as { deps: { goalIO: unknown } }).deps.goalIO = {
      draftContract: async () => null,
      judge: async () => ({ verdict: "continue" as const, reason: "next" }),
    };
    await t.transport.say("/goal one");
    const afterGoal = t.promptSpy.mock.calls.length;
    // the owner speaks again: THEIR message is the next step (steering by ordering),
    // and the goal survives rather than dying whenever the owner says anything
    await t.transport.say("actually focus on pricing first");
    const prompts = t.promptSpy.mock.calls.slice(afterGoal).map((c) => String(c[0]));
    expect(prompts.some((p) => p.includes("actually focus on pricing"))).toBe(true);
    expect(goalState(t)["mock:42"].status).toBe("active");
  });

  it("/goal sub adds a criterion the judge and the next prompt both see", async () => {
    const t = makeBot();
    wire(t);
    const seen: string[] = [];
    (t.bot as unknown as { deps: { goalIO: unknown } }).deps.goalIO = {
      draftContract: async () => null,
      judge: async (state: { subgoals: string[] }) => {
        seen.push(...state.subgoals);
        // "wait" keeps the goal active without spending the rest of the budget here
        return { verdict: "wait" as const, reason: "needs the owner" };
      },
    };
    await t.transport.say("/goal a comparison");
    await t.transport.say("/goal sub include pricing");
    expect(last(t)).toMatch(/Added criterion 1: include pricing/);
    await t.bot.promptAgent(t.transport, "42", "assistant", "keep going");
    expect(seen).toContain("include pricing");
  });
});

describe("/goal audit follow-ups", () => {
  it("parks the goal loudly when a judged continuation throws (never a silent stall)", async () => {
    const t = makeBot();
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockImplementation(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "step done" }] }] });
    });
    (t.bot as unknown as { deps: { goalIO: unknown } }).deps.goalIO = {
      draftContract: async () => null,
      // any throw inside the loop — including a cascade exhaustion on a [goal] turn —
      // must park the goal loudly rather than stall it with no judge and no notice
      judge: async () => {
        throw new Error("no permitted model available for assistant");
      },
    };
    await t.transport.say("/goal something that cannot run");

    const state = JSON.parse(fs.readFileSync(path.join(t.dir, "state.json"), "utf8")).goals["mock:42"];
    expect(state.status).toBe("paused");
    expect(state.lastReason).toMatch(/auto-paused/);
    expect(t.transport.pushed.some((p) => p.opts.text.includes("Goal paused"))).toBe(true);
    expect(t.events.log).toHaveBeenCalledWith("assistant", "system", expect.stringContaining("goal loop could not continue"));
  });
});

describe("PiBot host routing", () => {
  const botDirs: string[] = [];
  afterEach(() => {
    for (const dir of botDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  // NOTE: exact originating-chat transcript selection is not guaranteed by this test.
  // The exact chat from which context is sourced during handoff is residual architecture
  // work and is NOT claimed or asserted by these tests.
  it("asks the exact invoking transport and chat", async () => {
    const t = makeBot();
    botDirs.push(t.dir);
    await t.transport.messageCb!("hello", "chat-a");
    const askCallback = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls[0][4];
    const promise = askCallback({ text: "Which account?", options: ["client", "personal"] });
    await vi.waitFor(() => expect(t.transport.pushed).toHaveLength(1));
    expect(t.transport.pushed[0]).toMatchObject({
      chatId: "chat-a",
      opts: { text: "Which account?", card: { text: "", buttons: expect.any(Array) } },
    });
    expect(t.transport.pushed[0].opts.card!.buttons).toEqual([
      { label: "client", action: expect.any(String) },
      { label: "personal", action: expect.any(String) },
    ]);
    const action = t.transport.pushed[0].opts.card!.buttons![1].action;
    await t.transport.actionCb!(action, "chat-a");
    expect(await promise).toMatchObject({ choice: "personal", via: "button" });
    expect(t.transport.pushed.every(({ chatId }) => chatId === "chat-a")).toBe(true);
  });

  it("routes agent asks through injected hooks and raw pair keys", async () => {
    const t = makeBot();
    botDirs.push(t.dir);
    const targetSessions = new Map<string, AgentSession>();
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({ id, dir: `/tmp/${id}`, manifest: { name: id } }));
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockImplementation(async (agentId: string, key: string) => {
      if (agentId === "assistant") return {
        prompt: vi.fn(async () => {}),
        subscribe: vi.fn(() => () => {}),
      } as unknown as AgentSession;
      const session = {
        prompt: vi.fn(async () => {}),
        subscribe: vi.fn(() => () => {}),
        agent: { state: { messages: [{ role: "assistant", content: [{ type: "text", text: `${agentId} reply` }] }] } },
      } as unknown as AgentSession;
      targetSessions.set(key, session);
      return session;
    });
    await t.transport.say("hello");
    const hooks = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls[0][5] as {
      askAgent: (from: string, to: string, text: string) => Promise<string>;
    };
    await hooks.askAgent("assistant", "tax", "first");
    await hooks.askAgent("hr", "tax", "second");
    expect(targetSessions.has("agent::tax::from-assistant")).toBe(true);
    expect(targetSessions.has("agent::tax::from-hr")).toBe(true);
    const first = targetSessions.get("agent::tax::from-assistant")!;
    const second = targetSessions.get("agent::tax::from-hr")!;
    expect((t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls).toEqual(expect.arrayContaining([
      ["tax", "agent::tax::from-assistant", { transport: "agent", chatId: "assistant" }, expect.anything(), undefined, expect.any(Object)],
      ["tax", "agent::tax::from-hr", { transport: "agent", chatId: "hr" }, expect.anything(), undefined, expect.any(Object)],
    ]));
    expect((first.prompt as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(expect.stringContaining("first"));
    expect((second.prompt as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(expect.stringContaining("second"));
  });

  it("hands off without source cache and rejects when target creation fails", async () => {
    vi.useFakeTimers();
    try {
      const t = makeBot();
      botDirs.push(t.dir);
      const targetPrompt = vi.fn(async () => {});
      (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({ id, dir: `/tmp/${id}`, manifest: { name: id } }));
      (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue({
        prompt: targetPrompt,
        subscribe: vi.fn(() => () => {}),
        agent: { state: { messages: [] } },
      } as unknown as AgentSession);
      await t.transport.say("hello");
      const hooks = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls[0][5] as { handoffContext: (from: string, to: string, note: string) => Promise<string> };
      const handoffPromise = hooks.handoffContext("assistant", "tax", "please continue");
      await vi.runAllTimersAsync();
      await handoffPromise;
      expect(targetPrompt).toHaveBeenCalledWith(expect.stringContaining("# Handoff brief"));
      expect(targetPrompt).toHaveBeenCalledWith(expect.stringContaining("(no prior conversation)"));
      expect(targetPrompt).toHaveBeenCalledWith(expect.stringContaining("please continue"));
      (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockClear();
      (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("target unavailable"));
      await expect(hooks.handoffContext("assistant", "tax", "note")).rejects.toThrow("target unavailable");
      expect(t.agents.getOrCreateSession).toHaveBeenCalledTimes(1);
      expect(t.agents.getOrCreateSession).toHaveBeenCalledWith("tax", "agent::tax::from-assistant", expect.objectContaining({ transport: "agent", chatId: "assistant" }), expect.anything(), undefined, expect.any(Object));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("background task model failover", () => {
  let t: ReturnType<typeof makeBot>;
  const run = () => ({ agentId: "assistant", chatKey: "mock:42", taskId: "tk1", title: "research", instructions: "find it", attempt: 1, resumed: false, signal: new AbortController().signal }) as never;
  const failed = { role: "assistant", content: [], stopReason: "error", errorMessage: "429: weekly usage limit", timestamp: 1 };
  const answered = { role: "assistant", content: [{ type: "text", text: "Found it: the answer." }], stopReason: "stop", timestamp: 2 };

  beforeEach(() => { t = makeBot(); });
  afterEach(() => { fs.rmSync(t.dir, { recursive: true, force: true }); });

  it("switches to the next model when the primary errors instead of finishing with no summary", async () => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["primary/m", "fallback/m"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("primary/m");
    (t.cascade.nextCandidate as ReturnType<typeof vi.fn>).mockReturnValue("fallback/m");
    (t.cascade.resolveModel as ReturnType<typeof vi.fn>).mockReturnValue({ id: "m" } as never);
    t.promptSpy.mockImplementationOnce(async () => { messages.push(failed); }).mockImplementationOnce(async () => { messages.push(answered); });

    await expect(t.bot.runLedgerTask(run())).resolves.toBe("Found it: the answer.");
    expect(t.cascade.noteFailure).toHaveBeenCalledWith("primary/m", "429: weekly usage limit");
    expect(t.cascade.noteSuccess).toHaveBeenCalledWith("fallback/m");
    expect(t.promptSpy.mock.calls[1][0]).toContain("[cascade] Internal");
  });

  it("fails the task with the provider error when every model is down", async () => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementation(async () => { messages.push(failed); });

    await expect(t.bot.runLedgerTask(run())).rejects.toThrow(/every model failed \(ollama\/test\): 429: weekly usage limit/);
  });
});

describe("task media delivery receipts (bd pibot-zy70)", () => {
  let t: ReturnType<typeof makeBot>;
  const run = (extra: Record<string, unknown> = {}) =>
    ({ agentId: "assistant", chatKey: "mock:42", taskId: "tk9", title: "make the circle", instructions: "send the video note", attempt: 1, resumed: false, signal: new AbortController().signal, ...extra }) as never;

  beforeEach(() => { t = makeBot(); });
  afterEach(() => { fs.rmSync(t.dir, { recursive: true, force: true }); });

  it("delivers a MEDIA mp4 as a native video note when that was expected, with the receipt", async () => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementationOnce(async () => {
      messages.push({ role: "assistant", content: [{ type: "text", text: "MEDIA: /tmp/note-tk9.mp4\nHere is your round note." }], stopReason: "stop", timestamp: 2 });
    });
    const result = await t.bot.runLedgerTask(run({ expectedMedia: "video_note" }));
    expect(t.transport.videoNoteSeen).toEqual([{ chatId: "42", filePath: "/tmp/note-tk9.mp4" }]);
    expect(result).toMatchObject({ text: "Here is your round note.", delivery: { messageId: 66, mediaType: "video_note" } });
  });

  it("sends an ordinary non-mp4 attachment via sendMedia and stamps the actual media kind", async () => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementationOnce(async () => {
      messages.push({ role: "assistant", content: [{ type: "text", text: "MEDIA: /tmp/report-tk9.pdf\nThe report is attached." }], stopReason: "stop", timestamp: 2 });
    });
    const result = await t.bot.runLedgerTask(run());
    expect(t.transport.videoNoteSeen).toEqual([]);
    expect(t.transport.mediaSends).toEqual([{ chatId: "42", source: "/tmp/report-tk9.pdf" }]);
    expect(result).toMatchObject({ text: "The report is attached.", delivery: { messageId: 77, mediaType: "document" } });
  });

  it("delivers text-only results unchanged, with no delivery field", async () => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementationOnce(async () => {
      messages.push({ role: "assistant", content: [{ type: "text", text: "Found it: the answer." }], stopReason: "stop", timestamp: 2 });
    });
    await expect(t.bot.runLedgerTask(run())).resolves.toBe("Found it: the answer.");
    expect(t.transport.mediaSends).toEqual([]);
    expect(t.transport.videoNoteSeen).toEqual([]);
  });

  it("delivers the result medium to an explicit different expectedPeer, never to the origin chat", async () => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementationOnce(async () => {
      messages.push({ role: "assistant", content: [{ type: "text", text: "MEDIA: /tmp/note-tk9.mp4\nSaved it for you." }], stopReason: "stop", timestamp: 2 });
    });
    const result = await t.bot.runLedgerTask(run({ expectedMedia: "video_note", expectedPeer: "mock:99" }));
    expect(t.transport.videoNoteSeen).toEqual([{ chatId: "99", filePath: "/tmp/note-tk9.mp4" }]);
    expect(result).toMatchObject({ delivery: { peer: "mock:99", mediaType: "video_note" } });
  });

  it("refuses with a precise blocker when the expected target has no reachable transport", async () => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementationOnce(async () => {
      messages.push({ role: "assistant", content: [{ type: "text", text: "MEDIA: /tmp/note-tk9.mp4\nSaved it." }], stopReason: "stop", timestamp: 2 });
    });
    await expect(t.bot.runLedgerTask(run({ expectedMedia: "video_note", expectedPeer: "nosuch:7" }))).rejects.toThrow(/no reachable transport "nosuch"/);
    expect(t.transport.videoNoteSeen).toEqual([]); // nothing sent to the origin chat either
  });
});

describe("task content readback (bd pibot-cida)", () => {
  let t: ReturnType<typeof makeBot>;
  const ADDITION = "as a meta-layer + allows you to see patterns, tensions, changes in quality of interactions";
  let note: string;
  const run = (extra: Record<string, unknown> = {}) =>
    ({ agentId: "assistant", chatKey: "mock:42", taskId: "tkc", title: "append the line", instructions: "append it", attempt: 1, resumed: false, signal: new AbortController().signal, expectedContent: ADDITION, outputLocation: note, ...extra }) as never;

  beforeEach(() => {
    t = makeBot();
    note = path.join(t.dir, "shape of work.md");
    fs.writeFileSync(note, "shape of work\n\nA plugin for your agent");
  });
  afterEach(() => { fs.rmSync(t.dir, { recursive: true, force: true }); });

  // `during` runs inside the turn, so a write it performs is genuinely post-run-start —
  // exactly like an agent that appends to the note and then reports.
  const answer = async (text: string, during?: () => void) => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementationOnce(async () => {
      during?.();
      messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 });
    });
  };

  it("reports a post-write readback that proves the addition once", async () => {
    await answer("Appended it.", () => fs.writeFileSync(note, `shape of work\n\nA plugin for your agent\n\n${ADDITION}`));
    const result = await t.bot.runLedgerTask(run());
    expect(result).toMatchObject({ text: "Appended it.", readback: { path: note, afterWrite: true } });
    expect((result as { readback: { text: string } }).readback.text.split(ADDITION)).toHaveLength(2);
  });

  it("reports an UNCHANGED file as not post-write when the agent only claimed success", async () => {
    // The Nov 4 shape: the run says "Task done", the file it was asked to extend is untouched.
    await answer("Task done. Not saved: file access is unavailable, and the agent creating the note is busy.");
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(note, past, past);
    const result = await t.bot.runLedgerTask(run());
    expect(result).toMatchObject({ readback: { path: note, afterWrite: false } });
    expect((result as { readback: { text: string } }).readback.text).not.toContain(ADDITION);
  });

  it("reports a missing artifact as an empty, non-post-write readback instead of throwing", async () => {
    await answer("Saved.");
    fs.rmSync(note);
    const result = await t.bot.runLedgerTask(run());
    expect(result).toMatchObject({ readback: { path: note, text: "", afterWrite: false } });
  });

  it("reports an unusable output location as unverified rather than reading the wrong file", async () => {
    await answer("Saved.");
    const result = await t.bot.runLedgerTask(run({ outputLocation: "shape of work.md" }));
    expect(result).toMatchObject({ readback: { path: "shape of work.md", text: "", afterWrite: false } });
  });

  it("supplies no readback when the task names no expected addition", async () => {
    await answer("Found it: the answer.");
    await expect(t.bot.runLedgerTask(run({ expectedContent: undefined, outputLocation: undefined }))).resolves.toBe("Found it: the answer.");
  });
});

// bd pibot-cida: execution evidence comes from THIS attempt's transcript, so a prior turn's
// tool calls never stand in for the current run, and a tool-less task lane is a precise blocker.
describe("task execution receipt (bd pibot-cida)", () => {
  let t: ReturnType<typeof makeBot>;
  const run = (extra: Record<string, unknown> = {}) =>
    ({ agentId: "assistant", chatKey: "mock:42", taskId: "tkx", title: "sweep", instructions: "run the sweep", attempt: 1, resumed: false, signal: new AbortController().signal, ...extra }) as never;

  beforeEach(() => { t = makeBot(); });
  afterEach(() => { fs.rmSync(t.dir, { recursive: true, force: true }); });

  it("returns a host-observed receipt for the tool calls this attempt made", async () => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    messages.push({ role: "assistant", content: [{ type: "toolCall", name: "old_tool" }], stopReason: "toolUse", timestamp: 1 });
    t.promptSpy.mockImplementationOnce(async () => {
      messages.push({ role: "assistant", content: [{ type: "toolCall", name: "web_search" }, { type: "toolCall", name: "fetch_page" }], stopReason: "toolUse", timestamp: 2 });
      messages.push({ role: "assistant", content: [{ type: "text", text: "Searched A and B; nothing qualified." }], stopReason: "stop", timestamp: 3 });
    });
    const result = await t.bot.runLedgerTask(run({ executionRequired: true }));
    expect(result).toMatchObject({ execution: { toolCalls: 2, tools: ["web_search", "fetch_page"], evidence: "session_transcript" } });
  });

  it("reports zero tool calls when the current attempt only accepted the work", async () => {
    const session = await t.agents.getOrCreateSession("assistant", "x", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    messages.push({ role: "assistant", content: [{ type: "toolCall", name: "old_tool" }], stopReason: "toolUse", timestamp: 1 });
    t.promptSpy.mockImplementationOnce(async () => {
      messages.push({ role: "assistant", content: [{ type: "text", text: "Worker is on it — will report when they land." }], stopReason: "stop", timestamp: 2 });
    });
    const result = await t.bot.runLedgerTask(run({ executionRequired: true }));
    expect(result).toMatchObject({ execution: { toolCalls: 0, tools: [], evidence: "session_transcript" } });
  });

  it("blocks up front when the task session exposes no tools", async () => {
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      agent: { state: { messages: [] } },
      prompt: vi.fn(async () => {}),
      subscribe: vi.fn(() => () => {}),
      getActiveToolNames: vi.fn(() => [] as string[]),
      setActiveToolsByName: vi.fn(),
      isStreaming: false,
      abort: vi.fn(async () => {}),
    } as unknown as AgentSession);
    await expect(t.bot.runLedgerTask(run({ executionRequired: true }))).rejects.toThrow(/requires tool execution.*no tools enabled/);
  });
});

// ─── transcription exec guard wiring into the background run (bd pibot-0xpf.4 review) ───

describe("background task transcription guard wiring (bd pibot-0xpf.4)", () => {
  let t: ReturnType<typeof makeBot>;
  const run = (instructions: string, resumed = false) =>
    ({ agentId: "assistant", chatKey: "mock:42", taskId: "tk-guard", title: "long audio", instructions, attempt: resumed ? 2 : 1, resumed, signal: new AbortController().signal }) as never;

  beforeEach(() => { t = makeBot(); });
  afterEach(() => { fs.rmSync(t.dir, { recursive: true, force: true }); });

  const lastExtras = () => (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.at(-1)![11] as unknown[];

  /** Capture the tool_call handlers a host-attached guard extension registers (as pi would run them). */
  function guardHandlers(ext: unknown): Array<(event: unknown) => { block?: boolean } | void> {
    const handlers: Array<(event: unknown) => { block?: boolean } | void> = [];
    const pi = { on: (name: string, h: (event: unknown) => { block?: boolean } | void) => { if (name === "tool_call") handlers.push(h); }, registerTool: vi.fn() };
    (ext as { factory: (p: unknown) => void }).factory(pi);
    return handlers;
  }

  it("attaches the guard to the task's own session when the durable contract declares long audio", async () => {
    const instructions = `${transcriptionPolicyMarker("chunked-external")}\nTRANSCRIPTION POLICY (owner instruction): chunks of <=15 min via Groq.`;
    await t.bot.runLedgerTask(run(instructions));
    const extras = lastExtras();
    expect(extras).toHaveLength(1);
    expect((extras[0] as { name?: string }).name).toBe("transcription-exec-guard");
  });

  it("passes a guard whose blocked exec_run argv never reaches execution", async () => {
    const instructions = `${transcriptionPolicyMarker("chunked-external")}\nTRANSCRIPTION POLICY (owner instruction): chunks via Groq.`;
    await t.bot.runLedgerTask(run(instructions));
    const handlers = guardHandlers(lastExtras()[0]);
    const result = handlers
      .map((h) => h({ type: "tool_call", toolCallId: "c1", toolName: "exec_run", input: { argv: ["whisperkit-cli", "x.wav"] } }))
      .find((r) => r?.block);
    expect(result?.block).toBe(true);
  });

  it("re-attaches the guard on a resumed attempt, from the durable contract", async () => {
    const instructions = `${transcriptionPolicyMarker("probe-required")}\nPROBE the duration first.`;
    await t.bot.runLedgerTask(run(instructions, true));
    expect(lastExtras()).toHaveLength(1);
  });

  it("attaches nothing for a task with no audio contract (short/unrelated tasks unaffected)", async () => {
    await t.bot.runLedgerTask(run("just write the summary, no audio here"));
    expect(lastExtras()).toEqual([]);
  });
});

// ─── delivery-proof logging: the real composition PiBot + durable ledger (bd pibot-7jqj) ───
const pollUntil = async <T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 3000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error("poll timed out");
    await new Promise((res) => setTimeout(res, 10));
  }
};

describe("task ledger integration: media-type gate end to end", () => {
  let t: ReturnType<typeof makeBot>;
  let ledger: import("../durable/task-ledger.js").TaskLedger;
  let notes: string[];

  beforeEach(async () => {
    t = makeBot();
    notes = [];
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    ledger = await openTaskLedger({
      // the exact composition the daemon runs (src/index.ts): runner through the bot
      runner: { run: (task) => t.bot.runLedgerTask(task), notify: async (ck, text) => { notes.push(text); await t.bot.notifyChat(ck, text); } },
    });
  });
  afterEach(async () => {
    await ledger.close();
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  async function stubTaskTurn(text: string) {
    // the fake sessions are promptSpy-driven; the mock fires on the next prompt() — the task turn
    const session = await t.agents.getOrCreateSession("assistant", "probe", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementationOnce(async () => {
      messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 });
    });
  }

  it("records done with a video_note receipt when the task really delivered a round note", async () => {
    await stubTaskTurn("MEDIA: /tmp/note-it1.mp4\nHere is your round note.");
    const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "video note", instructions: "make it", expectedMedia: "video_note" });
    const done = await pollUntil(() => ledger.get(task.id), (e) => e?.status === "done");
    expect(done!.delivery).toMatchObject({ messageId: 66, mediaType: "video_note", peer: "mock:42", account: "@mockbot", idProtocol: "bot_api", evidence: "ack" });
    expect(done!.delivery!.deliveredAt).toBeTruthy();
    expect(t.transport.videoNoteSeen).toEqual([{ chatId: "42", filePath: "/tmp/note-it1.mp4" }]);
    expect(notes[0]).toContain("✅ Task done");
    expect(t.transport.pushed.some((p) => p.opts.text.includes("Task done"))).toBe(true);
  });

  it("records partial with evidence when the delivered medium is not the requested kind", async () => {
    await stubTaskTurn("MEDIA: /tmp/report-it2.pdf\nHere is the pdf.");
    const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "video note", instructions: "make it", expectedMedia: "video_note" });
    const entry = await pollUntil(() => ledger.get(task.id), (e) => e?.status === "partial");
    expect(entry!.delivery).toMatchObject({ mediaType: "document" });
    expect(entry!.error).toContain("requested video_note but delivered document");
    expect(notes[0]).toContain("🟡 Task partial");
    expect(notes[0]).not.toContain("Task done");
  });

  it("records partial when the receipt attests a different destination than the task's chat", async () => {
    t.transport.receiptPeer = "mock:99"; // the message id belongs to another dialogue
    await stubTaskTurn("MEDIA: /tmp/note-it3.mp4\nHere is your round note.");
    const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "video note", instructions: "make it", expectedMedia: "video_note" });
    const entry = await pollUntil(() => ledger.get(task.id), (e) => e?.status === "partial");
    expect(entry!.error).toContain("delivered to mock:99 instead of mock:42");
    expect(entry!.delivery).toMatchObject({ messageId: 66, mediaType: "video_note", peer: "mock:99" });
    expect(notes[0]).toContain("🟡 Task partial");
    expect(notes[0]).not.toContain("Task done");
  });
});

describe("video_note_send routing", () => {
  it("routes to the invoking transport and chat, rejects other targets", async () => {
    const t = makeBot();
    await t.transport.say("hello"); // binds mock:42 → assistant session
    const hooks = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls[0][8] as (
      transport: string,
      chatId: string,
      filePath: string,
    ) => Promise<void>;
    expect(hooks).toBeTypeOf("function");
    await hooks("mock", "42", "/tmp/circle.mp4");
    expect(t.transport.videoNoteSeen).toEqual([{ chatId: "42", filePath: "/tmp/circle.mp4" }]);
    await expect(hooks("mock", "43", "/tmp/circle.mp4")).rejects.toThrow(/invoking chat/i);
  });
});

// ─── /goal execution-method preflight (bd pibot-0xpf.1) ─────────────────────

describe("/goal execution-method preflight (bd pibot-0xpf.1)", () => {
  /** an injected, deterministic probe — production uses the bounded local PATH/docs probe */
  const probe = (over: { which?: (c: string) => string | null; docs?: (c: string) => string[] } = {}) => ({
    which: over.which ?? (() => null),
    docs: over.docs ?? (() => []),
  });
  const stateGoals = (t: ReturnType<typeof makeBot>) => JSON.parse(fs.readFileSync(path.join(t.dir, "state.json"), "utf8")).goals;

  it("parks a goal whose named method is unresolved instead of spending a turn", async () => {
    const t = makeBot();
    (t.bot as unknown as { deps: { methodProbe: unknown } }).deps.methodProbe = probe();
    await t.transport.say("/goal use cmd acp to summarise the backlog");
    expect(t.promptSpy).not.toHaveBeenCalled(); // no model spend
    expect(t.transport.pushed.some((p) => p.opts.text.includes("Goal not started"))).toBe(true);
    expect(stateGoals(t)["mock:42"].methodBlocker).toMatchObject({ reason: "unknown_method" });
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("does not treat ordinary prose ('use evidence and examples') as a required method", async () => {
    const t = makeBot();
    (t.bot as unknown as { deps: { methodProbe: unknown } }).deps.methodProbe = probe();
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockImplementation(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] });
    });
    await t.transport.say("/goal use evidence and examples to compare three systems");
    expect(t.promptSpy).toHaveBeenCalled();
    expect(t.transport.pushed.some((p) => p.opts.text.includes("Goal set"))).toBe(true);
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("notifies ONCE for a repeated identical blocker and clears it on explicit resume", async () => {
    const t = makeBot();
    const bot = t.bot as unknown as { deps: { methodProbe: unknown } };
    bot.deps.methodProbe = probe();
    await t.transport.say("/goal use cmd acp to do it");
    expect(t.transport.pushed.filter((p) => p.opts.text.includes("Goal not started")).length).toBe(1);
    // resume while still blocked: the identical blocker produces no second notice, no spend
    await t.transport.say("/goal resume");
    expect(t.transport.pushed.filter((p) => p.opts.text.includes("Still blocked")).length).toBe(0);
    expect(t.promptSpy).not.toHaveBeenCalled();
    // the owner resolves the method → explicit resume clears the blocker and activates the goal
    bot.deps.methodProbe = probe({ which: (c) => (c === "cmd" ? "/usr/local/bin/cmd" : null), docs: () => ["/skills/herdr.md"] });
    await t.transport.say("/goal resume");
    const goal = stateGoals(t)["mock:42"];
    expect(goal.methodBlocker).toBeUndefined();
    expect(goal.status).toBe("active");
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("does not spend a turn on an installed-but-unavailable method on the production default path", async () => {
    const t = makeBot();
    // NO injected probe: production goalMethodProbe() runs. A real `cmd` on PATH is "installed", but
    // this agent holds no exec/herdr/bash route (DEFAULT_EXEC_ALLOWLIST has no cmd; HERDR_AGENTS
    // excludes it), so the honest preflight blocks it rather than spending a turn.
    const dir = testTmpDir("pibot-goalpath-");
    fs.writeFileSync(path.join(dir, "cmd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ""}`;
    try {
      await t.transport.say("/goal use cmd acp to summarise the backlog");
      expect(t.promptSpy).not.toHaveBeenCalled(); // no model spend
      expect(t.transport.pushed.some((p) => p.opts.text.includes("Goal not started"))).toBe(true);
      expect(stateGoals(t)["mock:42"].methodBlocker).toMatchObject({ reason: "not_permitted" });
    } finally {
      process.env.PATH = prevPath;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("resolves a method the agent can actually run through its shell (permission preflight)", async () => {
    const t = makeBot();
    // give this agent a real shell route; the binary then resolves on PATH and the goal may start
    const base = (t.agents.getAgent as ReturnType<typeof vi.fn>).getMockImplementation() as (id: string) => unknown;
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "assistant"
        ? { id, dir: "/tmp/fake-assistant", manifest: { name: id, description: "d", tools: ["bash"], heartbeat: { enabled: true, interval: "45m" }, evolution: { enabled: true, interval: "6h" } } }
        : base(id),
    );
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/test"]);
    (t.cascade.firstHealthy as ReturnType<typeof vi.fn>).mockReturnValue("ollama/test");
    t.promptSpy.mockImplementation(async () => {
      t.emitSessionEvent({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] });
    });
    const dir = testTmpDir("pibot-goalpath-");
    fs.writeFileSync(path.join(dir, "pytest"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ""}`;
    try {
      await t.transport.say("/goal run pytest to check the suite");
      expect(t.promptSpy).toHaveBeenCalled();
      expect(t.transport.pushed.some((p) => p.opts.text.includes("Goal set"))).toBe(true);
      expect(stateGoals(t)["mock:42"].methodBlocker).toBeUndefined();
    } finally {
      process.env.PATH = prevPath;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });
});

// ─── duration-aware voice transcription (bd pibot-0xpf.4) ───────────────────

describe("duration-aware voice transcription (bd pibot-0xpf.4)", () => {
  const speechAgent = (t: ReturnType<typeof makeBot>, sttProviders: string[], allowExternalStt = false) => {
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "assistant" ? { id, dir: "/tmp/fake-assistant", manifest: { name: id, speech: { sttProviders, allowExternalStt } } } : undefined
    );
  };
  const chunkedOk = (text = "chunk one chunk two") =>
    vi.fn(async () => ({ ok: true as const, route: "chunked-external" as const, provider: "groq" as const, text, durationSec: 1200, chunks: 2, transcripts: ["chunk one", "chunk two"] }));

  it("chunks known >15-min audio through Groq and shows the chunked transcript", async () => {
    const t = makeBot();
    speechAgent(t, ["groq"], true);
    (t.stt as unknown as { hostProviderIds: string[] }).hostProviderIds = ["groq"];
    const transcribeChunked = chunkedOk();
    (t.stt as unknown as { transcribeChunked: unknown }).transcribeChunked = transcribeChunked;
    t.audioMedia.prepare.mockResolvedValueOnce({ ok: true, filePath: "/tmp/long.ogg", durationSec: 1200, cleanup: vi.fn(async () => {}) } as never);
    await t.transport.sayMedia({ kind: "voice", durationSec: 1200 });
    expect(transcribeChunked).toHaveBeenCalledOnce();
    expect(t.stt.transcribe).not.toHaveBeenCalled(); // no local fallback
    expect(t.promptSpy.mock.calls[0][0]).toContain("chunk one chunk two");
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("blocks — never substituting local WhisperKit — when the approved Groq route is unavailable", async () => {
    const t = makeBot();
    speechAgent(t, ["whisperkit"]);
    (t.stt as unknown as { hostProviderIds: string[] }).hostProviderIds = ["whisperkit"];
    (t.stt as unknown as { transcribeChunked: unknown }).transcribeChunked = vi.fn();
    t.audioMedia.prepare.mockResolvedValueOnce({ ok: true, filePath: "/tmp/long.ogg", durationSec: 1200, cleanup: vi.fn(async () => {}) } as never);
    await t.transport.sayMedia({ kind: "voice", durationSec: 1200 });
    expect(t.stt.transcribe).not.toHaveBeenCalled(); // no forbidden local fallback
    expect(t.transport.lastText()).toContain("Transcription failed");
    expect(t.transport.lastText()).toContain("Groq");
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("pushes the scoped Groq 401 decision from a failed long-audio chunk without local fallback", async () => {
    const t = makeBot();
    speechAgent(t, ["whisperkit", "groq"], true);
    (t.stt as unknown as { hostProviderIds: string[] }).hostProviderIds = ["whisperkit", "groq"];
    const transcribeChunked = vi.fn(async () => ({
      ok: false, route: "chunked-external", provider: "none", text: "", durationSec: 1200,
      chunks: 2, transcripts: [] as string[],
      error: `chunk 2: ${"local precursor ".repeat(30)} PRIVATE_PROVIDER_RESPONSE`,
      diagnostic: { service: "groq-stt-host", executor: "host-stt-daemon", source: "host-env", category: "auth" },
    }));
    (t.stt as unknown as { transcribeChunked: unknown }).transcribeChunked = transcribeChunked;
    t.audioMedia.prepare.mockResolvedValueOnce({ ok: true, filePath: "/tmp/long.ogg", durationSec: 1200, cleanup: vi.fn(async () => {}) } as never);

    await t.transport.sayMedia({ kind: "voice", durationSec: 1200 });

    expect(transcribeChunked).toHaveBeenCalledOnce();
    expect(t.stt.transcribe).not.toHaveBeenCalled();
    const message = t.transport.pushed.at(-1)?.opts.text ?? "";
    for (const field of [
      "service=groq-stt-host", "executor=host-stt-daemon", "source=host-env",
      "category=auth", "action=rotate-credential", "rotation=warranted",
    ]) expect(message).toContain(field);
    expect(message).not.toContain("PRIVATE_PROVIDER_RESPONSE");
    expect(message).not.toContain("local precursor");
    expect(t.promptSpy).not.toHaveBeenCalled();
    fs.rmSync(t.dir, { recursive: true, force: true });
  });

  it("probes an unknown duration rather than assuming it is short or long", async () => {
    const t = makeBot();
    speechAgent(t, ["groq"], true);
    (t.stt as unknown as { hostProviderIds: string[] }).hostProviderIds = ["groq"];
    // the probe (inside transcribeChunked) finds it short → re-plans to the normal chain
    const transcribeChunked = vi.fn(async () => ({ ok: false as const, route: "policy" as const, provider: "none" as const, text: "", durationSec: 30, chunks: 0, transcripts: [] as string[], error: "route this audio through the normal transcription path" }));
    (t.stt as unknown as { transcribeChunked: unknown }).transcribeChunked = transcribeChunked;
    t.audioMedia.prepare.mockResolvedValueOnce({ ok: true, filePath: "/tmp/unknown.ogg", durationSec: undefined, cleanup: vi.fn(async () => {}) } as never);
    t.stt.transcribe.mockResolvedValueOnce({ ok: true, text: "short words", provider: "groq" });
    await t.transport.sayMedia({ kind: "voice" });
    expect(transcribeChunked).toHaveBeenCalledOnce(); // probed, not assumed
    expect(t.stt.transcribe).toHaveBeenCalled();
    expect(t.promptSpy.mock.calls[0][0]).toContain("short words");
    fs.rmSync(t.dir, { recursive: true, force: true });
  });
});

// ─── heartbeat relative-date correction (bd pibot-wr9m) ─────────────────────

describe("heartbeat relative-date correction (bd pibot-wr9m)", () => {
  it("rewrites a mis-stated relative date in automated proactive output", async () => {
    const t = makeBot();
    await t.transport.say("remember this chat"); // bind mock:42 → assistant
    t.transport.pushed = [];
    const spy = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 9, 26, 6, 32));
    try {
      await t.bot.deliverToAgent("assistant", "Дедлайн сегодня — 2 ноября.");
    } finally {
      spy.mockRestore();
    }
    expect(t.transport.lastText()).toContain("через 7 дней");
    expect(t.transport.lastText()).not.toContain("сегодня");
    fs.rmSync(t.dir, { recursive: true, force: true });
  });
});

// ─── guarded manifest writes (bd pibot-4wq1) ────────────────────────────────

describe("guarded manifest writes (bd pibot-4wq1)", () => {
  it("/model writes only the model field, preserving unrelated manifest fields", async () => {
    const t = makeBot();
    const agentDir = testTmpDir("pibot-model-preserve-");
    const manifestPath = path.join(agentDir, "agent.json");
    fs.writeFileSync(manifestPath, JSON.stringify({ name: "assistant", description: "d", capabilities: ["speech", "tasks", "commitments"], telegram: { token: "secret" } }));
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === "assistant" ? { id, dir: agentDir, manifest: JSON.parse(fs.readFileSync(manifestPath, "utf8")) } : undefined
    );
    (t.cascade.chainFor as ReturnType<typeof vi.fn>).mockReturnValue(["ollama/a:cloud"]);
    (t.cascade.isPermitted as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (t.cascade.resolveModel as ReturnType<typeof vi.fn>).mockReturnValue({ id: "a" } as never);
    await t.transport.say("/model ollama/a:cloud");
    const written = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    expect(written.model).toBe("ollama/a:cloud");
    expect(written.capabilities).toEqual(["speech", "tasks", "commitments"]);
    expect(written.telegram).toEqual({ token: "secret" });
    expect(t.agents.updateManifest).toHaveBeenCalledWith("assistant", { model: "ollama/a:cloud" });
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
});


describe("delegation routes through the target's owned chat (bd pibot-cida P0, bd pibot-0r0t)", () => {
  const bot = (t: ReturnType<typeof makeBot>) => t.bot as unknown as {
    agentChats: Map<string, Set<string>>;
    chatAgent: Map<string, string>;
    transports: Map<string, Transport>;
    commsHooks(): {
      askAgent: (from: string, to: string, text: string) => Promise<string>;
    };
  };
  it("agent ask wires the target's real transport bundle when it owns a sub-bot chat", async () => {
    const t = makeBot();
    const targetSessions = new Map<string, AgentSession>();
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({ id, dir: `/tmp/${id}`, manifest: { name: id, capabilities: ["agent-comms", "speech", "tasks"] } }));
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockImplementation(async (agentId: string, key: string) => {
      const session = {
        prompt: vi.fn(async () => {}),
        subscribe: vi.fn(() => () => {}),
        agent: { state: { messages: [{ role: "assistant", content: [{ type: "text", text: `${agentId} reply` }] }] } },
      } as unknown as AgentSession;
      targetSessions.set(key, session);
      return session;
    });
    const b = bot(t);
    b.transports.set("telegram:creator", { name: "telegram:creator", boundAgentId: "creator" } as unknown as Transport);
    b.agentChats.set("creator", new Set([ownerChatKey("creator")]));
    await b.commsHooks().askAgent("assistant", "creator", "run the receipt scenarios");
    expect(targetSessions.has("agent::creator::from-assistant")).toBe(true);
    const call = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[1] === "agent::creator::from-assistant");
    expect(call?.[2]).toEqual({ transport: "telegram:creator", chatId: OWNER_CHAT_ID });
    expect(typeof call?.[7]).toBe("function"); // speech delivery wired
    expect(typeof call?.[8]).toBe("function"); // video-note delivery wired
  });

  it("agent ask keeps the stripped pair lane when the target owns no dedicated chat", async () => {
    const t = makeBot();
    const targetSessions = new Map<string, AgentSession>();
    (t.agents.getAgent as ReturnType<typeof vi.fn>).mockImplementation((id: string) => ({ id, dir: `/tmp/${id}`, manifest: { name: id, capabilities: ["agent-comms"] } }));
    (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mockImplementation(async (agentId: string, key: string) => {
      const session = {
        prompt: vi.fn(async () => {}),
        subscribe: vi.fn(() => () => {}),
        agent: { state: { messages: [{ role: "assistant", content: [{ type: "text", text: `${agentId} reply` }] }] } },
      } as unknown as AgentSession;
      targetSessions.set(key, session);
      return session;
    });
    await bot(t).commsHooks().askAgent("assistant", "tax", "plain question");
    const call = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[1] === "agent::tax::from-assistant");
    expect(call?.[2]).toEqual({ transport: "agent", chatId: "assistant" });
    expect(call?.[7]).toBeUndefined(); // speech stays unwired without ownership
  });
});

// ─── delegated route identity + owner decision provenance (bd pibot-0xpf.5 review) ───

describe("delegated owner decision provenance (bd pibot-0xpf.5 review)", () => {
  async function withLedger<T>(fn: (t: ReturnType<typeof makeBot>, ledger: import("../durable/task-ledger.js").TaskLedger) => Promise<T>): Promise<T> {
    const t = makeBot();
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    const ledger = await openTaskLedger({ runner: { run: (task) => t.bot.runLedgerTask(task), notify: async () => {} }, storageDir: t.dir });
    (t.agents as unknown as { tasks: unknown }).tasks = ledger;
    try {
      return await fn(t, ledger);
    } finally {
      await ledger.close();
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  }

  async function runAskingTask(
    t: ReturnType<typeof makeBot>,
    ledger: import("../durable/task-ledger.js").TaskLedger,
    spec: Record<string, unknown>,
    answer: string,
    wrongChat?: string,
  ) {
    const session = await t.agents.getOrCreateSession("assistant", "seed", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementationOnce(async () => {
      const ask = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.at(-1)![4] as (s: unknown) => Promise<unknown>;
      const pending = ask(spec);
      await Promise.resolve();
      if (wrongChat) {
        // a sibling bot dialog cannot answer the owner's question
        expect((t.bot as unknown as { questions: { answerViaText: (ck: string, text: string) => boolean } }).questions.answerViaText(wrongChat, "Approve")).toBe(false);
      }
      (t.bot as unknown as { questions: { answerViaText: (ck: string, text: string) => boolean } }).questions.answerViaText("mock:42", answer);
      await pending;
      messages.push({ role: "assistant", content: [{ type: "text", text: "recovery result" }], stopReason: "stop", timestamp: 2 });
    });
    const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "recover the note", instructions: "restore it" });
    for (let i = 0; i < 300; i++) {
      const entry = await ledger.get(task.id);
      if (entry && entry.status !== "queued" && entry.status !== "running") return entry;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("task did not settle");
  }

  it("persists the owner's exact APPROVAL through the real task-session ask wiring", async () => {
    await withLedger(async (t, ledger) => {
      const entry = await runAskingTask(t, ledger, {
        text: "Restore the Launch note from trash?",
        options: ["Approve restore", "Decline"],
        kind: "approval",
        approveOption: "Approve restore",
        timeoutMs: 5_000,
      }, "Approve restore");
      const decision = entry.decisions?.[0];
      expect(decision).toMatchObject({
        action: "Restore the Launch note from trash?",
        options: ["Approve restore", "Decline"],
        choice: "Approve restore",
        optionIndex: 0,
        outcome: "approved",
        source: "owner_question",
        ownerChatKey: "mock:42",
      });
      expect(decision?.qid).toMatch(/^q/);
      expect(decision?.questionKey).toContain(`task:${entry.id}:owner:mock:42:approval:`);
    });
  });

  it("records a DENIAL as declined, never as authorization", async () => {
    await withLedger(async (t, ledger) => {
      const entry = await runAskingTask(t, ledger, {
        text: "Restore the Launch note from trash?",
        options: ["Approve restore", "Decline"],
        kind: "approval",
        approveOption: "Approve restore",
        timeoutMs: 5_000,
      }, "Decline");
      expect(entry.decisions?.[0]).toMatchObject({ choice: "Decline", optionIndex: 1, outcome: "declined", source: "owner_question" });
    });
  });

  it("records a clarifying free-text answer as NOT an approval", async () => {
    await withLedger(async (t, ledger) => {
      const entry = await runAskingTask(t, ledger, {
        text: "Restore the Launch note from trash?",
        options: ["Approve restore", "Decline"],
        kind: "approval",
        approveOption: "Approve restore",
        timeoutMs: 5_000,
      }, "maybe later, check the transcript first");
      expect(entry.decisions?.[0]).toMatchObject({ outcome: "answer", optionIndex: -1, source: "owner_question" });
    });
  });

  it("does not let a sibling chat turn its own 'Approve' into the owner's decision", async () => {
    await withLedger(async (t, ledger) => {
      const entry = await runAskingTask(t, ledger, {
        text: "Restore the Launch note from trash?",
        options: ["Approve restore", "Decline"],
        kind: "approval",
        approveOption: "Approve restore",
        timeoutMs: 5_000,
      }, "Decline", "telegram:knower:8817");
      expect(entry.decisions?.[0]).toMatchObject({ choice: "Decline", outcome: "declined", ownerChatKey: "mock:42" });
    });
  });
});

describe("delegated route identity scoping (bd pibot-0xpf.5 review)", () => {
  it("scopes the inter-agent session key to the ORIGINAL owner chat", async () => {
    const t = makeBot();
    try {
      const devTransport = new MockTransport("mockdev", "assistant");
      (t.bot as unknown as { transports: Map<string, Transport> }).transports.set("mockdev", devTransport);
      (t.bot as unknown as { agentChats: Map<string, Set<string>> }).agentChats.set("assistant", new Set(["mockdev:77"]));
      const turn = (a: string, f: string, text: string, timeoutMs?: number, origin?: { transport: string; chatId: string }) =>
        (t.bot as unknown as { agentTurn(a: string, f: string, text: string, timeoutMs?: number, origin?: { transport: string; chatId: string }): Promise<string> }).agentTurn(a, f, text, timeoutMs, origin);
      await turn("assistant", "worker", "same text", undefined, { transport: "mock", chatId: "42" });
      await turn("assistant", "worker", "same text", undefined, { transport: "mock", chatId: "43" });
      const keys = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1]);
      expect(keys).toEqual([
        "agent::assistant::from-worker::to-mock:42",
        "agent::assistant::from-worker::to-mock:43",
      ]);
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  });

  it("does not join a simultaneous same-text request from a different origin chat", async () => {
    const t = makeBot();
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      t.promptSpy.mockImplementation(async () => { await gate; });
      const turn = (a: string, f: string, text: string, timeoutMs?: number, origin?: { transport: string; chatId: string }) =>
        (t.bot as unknown as { agentTurn(a: string, f: string, text: string, timeoutMs?: number, origin?: { transport: string; chatId: string }): Promise<string> }).agentTurn(a, f, text, timeoutMs, origin);
      const first = turn("assistant", "worker", "same text", undefined, { transport: "mock", chatId: "42" });
      const second = turn("assistant", "worker", "same text", undefined, { transport: "mock", chatId: "43" });
      await vi.waitFor(() => expect(t.promptSpy).toHaveBeenCalledTimes(2));
      release();
      await Promise.allSettled([first, second]);
      expect((t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).toEqual([
        "agent::assistant::from-worker::to-mock:42",
        "agent::assistant::from-worker::to-mock:43",
      ]);
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  });

  it("routes a delegated executor's owner question to the ORIGINAL chat, not its own bot chat", async () => {
    const t = makeBot();
    try {
      const devTransport = new MockTransport("mockdev", "assistant");
      (t.bot as unknown as { transports: Map<string, Transport> }).transports.set("mockdev", devTransport);
      (t.bot as unknown as { agentChats: Map<string, Set<string>> }).agentChats.set("assistant", new Set(["mockdev:77"]));
      const turn = (a: string, f: string, text: string, timeoutMs?: number, origin?: { transport: string; chatId: string }) =>
        (t.bot as unknown as { agentTurn(a: string, f: string, text: string, timeoutMs?: number, origin?: { transport: string; chatId: string }): Promise<string> }).agentTurn(a, f, text, timeoutMs, origin);
      await turn("assistant", "worker", "do the thing", undefined, { transport: "mock", chatId: "42" });
      const ask = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.at(-1)![4] as (spec: unknown) => Promise<unknown>;
      const pending = ask({ text: "Which file?", options: ["A", "B"], timeoutMs: 5_000 });
      await vi.waitFor(() => expect(t.transport.pushed.some((p) => p.chatId === "42" && p.opts.text === "Which file?")).toBe(true));
      expect(devTransport.pushed).toEqual([]); // never the executor's own sub-bot chat
      (t.bot as unknown as { questions: { answerViaText: (ck: string, text: string) => boolean } }).questions.answerViaText("mock:42", "A");
      await pending;
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  });
});

describe("task decision rendering in the runner prompt (bd pibot-0xpf.5 review)", () => {
  const run = (decisions: unknown[]) => ({ agentId: "assistant", chatKey: "mock:42", taskId: "tk-dec", title: "recover", instructions: "restore it", attempt: 2, resumed: true, signal: new AbortController().signal, decisions }) as never;
  const base = {
    action: "restore the launch note",
    options: ["Approve restore", "Decline"],
    qid: "q_owner",
    questionKey: "task:tk-dec:owner:mock:42:approval:abc",
    source: "owner_question" as const,
    ownerChatKey: "mock:42",
    answeredAt: 1_700_000_000_000,
    executor: "assistant",
  };

  it("says AUTHORIZED only for an approved decision", async () => {
    const t = makeBot();
    try {
      await t.bot.runLedgerTask(run([{ ...base, choice: "Approve restore", optionIndex: 0, outcome: "approved" }]));
      const prompt = String(t.promptSpy.mock.calls.at(-1)?.[0] ?? "");
      expect(prompt).toContain("AUTHORIZED");
      expect(prompt).not.toContain("REFUSED");
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  });

  it("renders a refusal as REFUSED, never as an approval", async () => {
    const t = makeBot();
    try {
      await t.bot.runLedgerTask(run([{ ...base, choice: "Decline", optionIndex: 1, outcome: "declined" }]));
      const prompt = String(t.promptSpy.mock.calls.at(-1)?.[0] ?? "");
      expect(prompt).toContain("REFUSED");
      expect(prompt).not.toContain("AUTHORIZED");
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  });

  it("renders a clarifying answer as NOT AN APPROVAL", async () => {
    const t = makeBot();
    try {
      await t.bot.runLedgerTask(run([{ ...base, choice: "maybe later", optionIndex: -1, outcome: "answer" }]));
      const prompt = String(t.promptSpy.mock.calls.at(-1)?.[0] ?? "");
      expect(prompt).toContain("NOT AN APPROVAL");
      expect(prompt).not.toContain("AUTHORIZED");
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  });
});

describe("host artifact readback validation (bd pibot-0xpf.5 review)", () => {
  const baseRun = (extra: Record<string, unknown>) => ({ agentId: "assistant", chatKey: "mock:42", taskId: "tk-art", title: "restore", instructions: "restore it", attempt: 1, resumed: false, signal: new AbortController().signal, ...extra }) as never;

  async function runWithResult(t: ReturnType<typeof makeBot>, extra: Record<string, unknown>) {
    const session = await t.agents.getOrCreateSession("assistant", "seed", {} as never, t.scheduler);
    const messages = (session as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    t.promptSpy.mockImplementationOnce(async () => {
      messages.push({ role: "assistant", content: [{ type: "text", text: "restored" }], stopReason: "stop", timestamp: 2 });
    });
    return t.bot.runLedgerTask(baseRun(extra));
  }

  it("attests a real file by existence when no original hash is declared", async () => {
    const t = makeBot();
    const dir = testTmpDir("readback-");
    try {
      const file = path.join(dir, "note.md");
      fs.writeFileSync(file, "# restored\n");
      const result = await runWithResult(t, { expectedArtifactPath: file, artifactScope: dir });
      expect(result).toMatchObject({ artifact: { path: path.resolve(file), evidence: "readback", verification: "existence" } });
      expect((result as { artifact?: { reconstructed?: boolean } }).artifact?.reconstructed).toBeUndefined();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(t.dir, { recursive: true, force: true }); }
  });

  it("labels a hash mismatch as a reconstruction, not a byte-exact restore", async () => {
    const t = makeBot();
    const dir = testTmpDir("readback-");
    try {
      const file = path.join(dir, "note.md");
      fs.writeFileSync(file, "rebuilt from the transcript\n");
      const result = await runWithResult(t, { expectedArtifactPath: file, expectedArtifactSha256: "0".repeat(64) });
      expect(result).toMatchObject({ artifact: { verification: "existence", reconstructed: true } });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(t.dir, { recursive: true, force: true }); }
  });

  it("returns no artifact receipt for a missing file, a relative path, or a path outside the declared scope", async () => {
    const t = makeBot();
    const dir = testTmpDir("readback-");
    try {
      expect(await runWithResult(t, { expectedArtifactPath: path.join(dir, "missing.md") })).toBe("restored");
      expect(await runWithResult(t, { expectedArtifactPath: "relative/note.md" })).toBe("restored");
      const inside = path.join(dir, "inside");
      fs.mkdirSync(inside);
      const outside = path.join(dir, "outside.md");
      fs.writeFileSync(outside, "x");
      expect(await runWithResult(t, { expectedArtifactPath: outside, artifactScope: inside })).toBe("restored");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(t.dir, { recursive: true, force: true }); }
  });

  it("refuses to follow a symlink or read an oversized deliverable", async () => {
    const t = makeBot();
    const dir = testTmpDir("readback-");
    try {
      const real = path.join(dir, "real.md");
      fs.writeFileSync(real, "# real\n");
      const link = path.join(dir, "link.md");
      fs.symlinkSync(real, link);
      expect(await runWithResult(t, { expectedArtifactPath: link })).toBe("restored");
      const huge = path.join(dir, "huge.md");
      fs.writeFileSync(huge, "x");
      fs.truncateSync(huge, 64 * 1024 * 1024 + 1);
      expect(await runWithResult(t, { expectedArtifactPath: huge })).toBe("restored");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(t.dir, { recursive: true, force: true }); }
  });

  it("rejects an intermediate symlink that escapes the declared scope", async () => {
    const t = makeBot();
    const dir = testTmpDir("readback-");
    const outside = testTmpDir("readback-outside-");
    try {
      fs.writeFileSync(path.join(outside, "secret.md"), "# secret\n");
      fs.symlinkSync(outside, path.join(dir, "link"), "dir");
      const escaped = path.join(dir, "link", "secret.md");
      // Lexically inside `dir`, but its canonical target is outside the declared scope.
      expect(await runWithResult(t, { expectedArtifactPath: escaped, artifactScope: dir })).toBe("restored");
      // A direct deliverable inside the scope is still attested normally.
      const inside = path.join(dir, "note.md");
      fs.writeFileSync(inside, "# inside\n");
      const ok = await runWithResult(t, { expectedArtifactPath: inside, artifactScope: dir });
      expect(ok).toMatchObject({ artifact: { path: path.resolve(inside), evidence: "readback", verification: "existence" } });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); fs.rmSync(t.dir, { recursive: true, force: true }); }
  });
});

describe("task decision replay identity (bd pibot-0xpf.5 review)", () => {
  it("keeps two actions distinct and replays only the SAME approval without re-asking", async () => {
    const t = makeBot();
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    const ledger = await openTaskLedger({
      runner: {
        run: (task) => new Promise((_, reject) => {
          if (task.signal.aborted) reject(new Error("aborted"));
          task.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
        notify: async () => {},
      },
      storageDir: t.dir,
    });
    (t.agents as unknown as { tasks: unknown }).tasks = ledger;
    try {
      const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "recover", instructions: "restore it" });
      const origin = { transport: "mock", chatId: "42" };
      const run = { taskId: task.id, agentId: "assistant" } as never;
      const ask = (spec: unknown) =>
        (t.bot as unknown as { taskOwnerAsk(r: unknown, c: unknown, s: unknown): Promise<{ choice: string } | null> }).taskOwnerAsk(run, origin, spec);
      const spec = { text: "Restore A?", options: ["Approve", "Decline"], kind: "approval", approveOption: "Approve", timeoutMs: 5_000 };
      const pushes = (text: string) => t.transport.pushed.filter((p) => p.chatId === "42" && p.opts.text === text).length;

      const first = ask(spec);
      await vi.waitFor(() => expect(pushes("Restore A?")).toBe(1));
      (t.bot as unknown as { questions: { answerViaText: (ck: string, text: string) => boolean } }).questions.answerViaText("mock:42", "Approve");
      await first;

      const second = ask({ ...spec, text: "Delete B?" });
      await vi.waitFor(() => expect(pushes("Delete B?")).toBe(1));
      (t.bot as unknown as { questions: { answerViaText: (ck: string, text: string) => boolean } }).questions.answerViaText("mock:42", "Approve");
      await second;

      // The same approval retried after a restart replays the recorded answer instead of asking again.
      const replay = await ask(spec);
      expect(replay?.choice).toBe("Approve");
      expect(pushes("Restore A?")).toBe(1);

      const entry = await ledger.get(task.id);
      expect(entry?.decisions).toHaveLength(2);
      expect(new Set(entry?.decisions?.map((d) => d.questionKey)).size).toBe(2);
    } finally {
      await ledger.close();
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("binds replay identity to the action contract even when the caller supplies one key", async () => {
    const t = makeBot();
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    const ledger = await openTaskLedger({
      runner: {
        run: (task) => new Promise((_, reject) => {
          if (task.signal.aborted) reject(new Error("aborted"));
          task.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
        notify: async () => {},
      },
      storageDir: t.dir,
    });
    (t.agents as unknown as { tasks: unknown }).tasks = ledger;
    try {
      const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "recover", instructions: "restore it" });
      const origin = { transport: "mock", chatId: "42" };
      const run = { taskId: task.id, agentId: "assistant" } as never;
      const ask = (spec: unknown) =>
        (t.bot as unknown as { taskOwnerAsk(r: unknown, c: unknown, s: unknown): Promise<{ choice: string } | null> }).taskOwnerAsk(run, origin, spec);
      const pushes = (text: string) => t.transport.pushed.filter((p) => p.chatId === "42" && p.opts.text === text).length;
      const answer = (text: string) =>
        (t.bot as unknown as { questions: { answerViaText: (ck: string, text: string) => boolean } }).questions.answerViaText("mock:42", text);

      const callerKey = "shared-action-key";
      const restoreA = { questionKey: callerKey, text: "Restore A?", options: ["Restore A", "Skip"], kind: "approval", approveOption: "Restore A", timeoutMs: 5_000 };
      const deleteB = { questionKey: callerKey, text: "Delete B?", options: ["Delete B", "Keep"], kind: "approval", approveOption: "Delete B", timeoutMs: 5_000 };

      const first = ask(restoreA);
      await vi.waitFor(() => expect(pushes("Restore A?")).toBe(1));
      answer("Restore A");
      await first;

      // Same caller key, different action: must ask again instead of replaying the restore answer.
      const second = ask(deleteB);
      await vi.waitFor(() => expect(pushes("Delete B?")).toBe(1));
      answer("Delete B");
      await second;

      // Changed approving-option semantics under the same key + text + options is a different contract.
      const reapprove = { ...restoreA, approveOption: "Skip" };
      const third = ask(reapprove);
      await vi.waitFor(() => expect(pushes("Restore A?")).toBe(2));
      answer("Skip");
      await third;

      // Identical contract still replays the recorded answer without asking again.
      const replay = await ask(restoreA);
      expect(replay?.choice).toBe("Restore A");
      expect(pushes("Restore A?")).toBe(2);

      const entry = await ledger.get(task.id);
      expect(entry?.decisions).toHaveLength(3);
      expect(new Set(entry?.decisions?.map((d) => d.questionKey)).size).toBe(3);
    } finally {
      await ledger.close();
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("binds replay identity to the normalized text-option policy and cites the matching qid", async () => {
    const t = makeBot();
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    const ledger = await openTaskLedger({
      runner: {
        run: (task) => new Promise((_, reject) => {
          if (task.signal.aborted) reject(new Error("aborted"));
          task.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
        notify: async () => {},
      },
      storageDir: t.dir,
    });
    (t.agents as unknown as { tasks: unknown }).tasks = ledger;
    try {
      const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "review", instructions: "review the draft" });
      const origin = { transport: "mock", chatId: "42" };
      const run = { taskId: task.id, agentId: "assistant" } as never;
      const ask = (spec: unknown) =>
        (t.bot as unknown as { taskOwnerAsk(r: unknown, c: unknown, s: unknown): Promise<{ choice: string } | null> }).taskOwnerAsk(run, origin, spec);
      const questions = (t.bot as unknown as { questions: { resolveCallback(a: string, ck?: string): unknown } }).questions;
      const pushes = (text: string) => t.transport.pushed.filter((p) => p.chatId === "42" && p.opts.text === text).length;
      // Tap the button on the most recent review card, so the answer is an explicit option choice
      // (textOptionMatch only governs typed replies, not taps).
      const tap = (label: string) => {
        const card = t.transport.pushed.filter((p) => p.chatId === "42").at(-1)!.opts.card!;
        questions.resolveCallback(card.buttons.find((b) => b.label === label)!.action, "mock:42");
      };

      const callerKey = "shared-review-key";
      const base = { questionKey: callerKey, text: "Publish the draft?", options: ["Publish", "Cancel"], kind: "approval", approveOption: "Publish", timeoutMs: 5_000 };

      // Default policy (textOptionMatch omitted ≡ true) answers Cancel.
      const first = ask(base);
      await vi.waitFor(() => expect(pushes("Publish the draft?")).toBe(1));
      tap("Cancel");
      await first;

      // An explicit `false` policy is a DIFFERENT contract: it must ask fresh with its OWN key + qid,
      // never resolve qidFor() to the earlier Cancel question (bd pibot-47lc review).
      const second = ask({ ...base, textOptionMatch: false });
      await vi.waitFor(() => expect(pushes("Publish the draft?")).toBe(2));
      tap("Publish");
      await second;

      // Default and explicit `true` are the same contract: replay the recorded Cancel without a ping.
      const replayDefault = await ask(base);
      expect(replayDefault?.choice).toBe("Cancel");
      const replayTrue = await ask({ ...base, textOptionMatch: true });
      expect(replayTrue?.choice).toBe("Cancel");
      expect(pushes("Publish the draft?")).toBe(2);

      const entry = await ledger.get(task.id);
      expect(entry?.decisions).toHaveLength(2);
      const decisions = entry!.decisions!;
      expect(new Set(decisions.map((d) => d.questionKey)).size).toBe(2);
      // The Publish approval must cite its OWN recorded question, not the earlier Cancel one.
      const cancel = decisions.find((d) => d.choice === "Cancel")!;
      const publish = decisions.find((d) => d.choice === "Publish")!;
      expect(publish.questionKey).not.toBe(cancel.questionKey);
      expect(publish.qid).not.toBe(cancel.qid);
    } finally {
      await ledger.close();
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });

  // The pre-existing (legacy) task-owner key was hashed from ONLY text/options/kind/approveOption.
  // The `textOptionMatch` policy must be added to that hash only for the non-default `false`
  // policy, so every record written before the field existed keeps its identity and still
  // replays (bd pibot-47lc review follow-up). These seed the ACTUAL old JSON and drive the real
  // taskOwnerAsk → QuestionBus/QuestionStore → TaskLedger path.
  const LEGACY_SPEC = { text: "Publish the draft?", options: ["Publish", "Cancel"], kind: "approval", approveOption: "Publish" } as const;
  const legacyKeyFor = (taskId: string, callerKey: string) => {
    const legacyHash = createHash("sha256")
      .update(JSON.stringify({ text: LEGACY_SPEC.text, options: LEGACY_SPEC.options, kind: LEGACY_SPEC.kind, approveOption: LEGACY_SPEC.approveOption }))
      .digest("hex")
      .slice(0, 16);
    return taskDecisionKey(taskId, "mock:42", `caller:${callerKey}:${legacyHash}`);
  };
  const seedLegacyRecord = (dir: string, rec: Record<string, unknown>) => {
    fs.writeFileSync(path.join(dir, "questions.json"), JSON.stringify({ records: [rec] }));
  };

  it("replays a settled LEGACY default-policy record without a fresh prompt and cites its qid", async () => {
    const dir = testTmpDir("pibot-legacy-settled-");
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    const ledger = await openTaskLedger({
      runner: { run: (task) => new Promise((_, reject) => {
        if (task.signal.aborted) reject(new Error("aborted"));
        task.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }), notify: async () => {} },
      storageDir: dir,
    });
    const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "review", instructions: "review" });
    try {
      const callerKey = "legacy-review-key";
      const questionKey = legacyKeyFor(task.id, callerKey);
      const legacyQid = "qlegacy";
      seedLegacyRecord(dir, {
        snapshot: { qid: legacyQid, agentId: "assistant", canonicalChatId: "mock:42", question: LEGACY_SPEC.text, options: [...LEGACY_SPEC.options], revision: "sha256:legacy", createdAt: Date.now() - 1_000, pendingUntil: Date.now() + 600_000, status: "answered" },
        spec: { ...LEGACY_SPEC, options: [...LEGACY_SPEC.options] },
        questionKey,
        answer: { choice: "Cancel", index: 1, via: "button" },
        recordedAt: Date.now() - 1_000,
      });
      const t = makeBot(undefined, { dataDir: dir, agentsDir: dir });
      (t.agents as unknown as { tasks: unknown }).tasks = ledger;
      const origin = { transport: "mock", chatId: "42" };
      const run = { taskId: task.id, agentId: "assistant" } as never;
      const ask = (spec: unknown) =>
        (t.bot as unknown as { taskOwnerAsk(r: unknown, c: unknown, s: unknown): Promise<{ choice: string } | null> }).taskOwnerAsk(run, origin, spec);
      const pushes = () => t.transport.pushed.filter((p) => p.chatId === "42" && p.opts.text === LEGACY_SPEC.text).length;
      const base = { questionKey: callerKey, ...LEGACY_SPEC, timeoutMs: 5_000 };

      // Default (omitted ≡ true) must reuse the legacy identity, not ask again.
      expect((await ask(base))?.choice).toBe("Cancel");
      expect((await ask({ ...base, textOptionMatch: true }))?.choice).toBe("Cancel");
      expect(pushes()).toBe(0);

      const entry = await ledger.get(task.id);
      expect(entry?.decisions).toHaveLength(1);
      expect(entry?.decisions?.[0].qid).toBe(legacyQid);
      expect(entry?.decisions?.[0].questionKey).toBe(questionKey);
    } finally {
      await ledger.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("joins a pending LEGACY default-policy record instead of re-presenting it", async () => {
    const dir = testTmpDir("pibot-legacy-pending-");
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    const ledger = await openTaskLedger({
      runner: { run: (task) => new Promise((_, reject) => {
        if (task.signal.aborted) reject(new Error("aborted"));
        task.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }), notify: async () => {} },
      storageDir: dir,
    });
    const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "review", instructions: "review" });
    try {
      const callerKey = "legacy-pending-key";
      const questionKey = legacyKeyFor(task.id, callerKey);
      const legacyQid = "qpending";
      seedLegacyRecord(dir, {
        snapshot: { qid: legacyQid, agentId: "assistant", canonicalChatId: "mock:42", question: LEGACY_SPEC.text, options: [...LEGACY_SPEC.options], revision: "sha256:legacy", createdAt: Date.now(), pendingUntil: Date.now() + 600_000, status: "pending" },
        spec: { ...LEGACY_SPEC, options: [...LEGACY_SPEC.options] },
        questionKey,
        recordedAt: Date.now(),
      });
      const t = makeBot(undefined, { dataDir: dir, agentsDir: dir });
      (t.agents as unknown as { tasks: unknown }).tasks = ledger;
      const origin = { transport: "mock", chatId: "42" };
      const run = { taskId: task.id, agentId: "assistant" } as never;
      const ask = (spec: unknown) =>
        (t.bot as unknown as { taskOwnerAsk(r: unknown, c: unknown, s: unknown): Promise<{ choice: string } | null> }).taskOwnerAsk(run, origin, spec);
      const questions = (t.bot as unknown as { questions: { resolveCallback(a: string, ck?: string): unknown } }).questions;
      const pushes = () => t.transport.pushed.filter((p) => p.chatId === "42" && p.opts.text === LEGACY_SPEC.text).length;

      const pending = ask({ questionKey: callerKey, ...LEGACY_SPEC, timeoutMs: 5_000 });
      // A join adds a waiter to the existing lifecycle; it never pushes a second card.
      expect(pushes()).toBe(0);
      questions.resolveCallback(`q:${legacyQid}:1`, "mock:42");
      expect((await pending)?.choice).toBe("Cancel");

      const entry = await ledger.get(task.id);
      expect(entry?.decisions).toHaveLength(1);
      expect(entry?.decisions?.[0].qid).toBe(legacyQid);
      expect(entry?.decisions?.[0].questionKey).toBe(questionKey);
    } finally {
      await ledger.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats an explicit textOptionMatch:false as a NEW contract, key and qid (legacy settled record reused)", async () => {
    const dir = testTmpDir("pibot-legacy-false-");
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    const ledger = await openTaskLedger({
      runner: { run: (task) => new Promise((_, reject) => {
        if (task.signal.aborted) reject(new Error("aborted"));
        task.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }), notify: async () => {} },
      storageDir: dir,
    });
    const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "review", instructions: "review" });
    try {
      const callerKey = "legacy-false-key";
      const questionKey = legacyKeyFor(task.id, callerKey);
      const legacyQid = "qlegacyfalse";
      seedLegacyRecord(dir, {
        snapshot: { qid: legacyQid, agentId: "assistant", canonicalChatId: "mock:42", question: LEGACY_SPEC.text, options: [...LEGACY_SPEC.options], revision: "sha256:legacy", createdAt: Date.now() - 1_000, pendingUntil: Date.now() + 600_000, status: "answered" },
        spec: { ...LEGACY_SPEC, options: [...LEGACY_SPEC.options] },
        questionKey,
        answer: { choice: "Cancel", index: 1, via: "button" },
        recordedAt: Date.now() - 1_000,
      });
      const t = makeBot(undefined, { dataDir: dir, agentsDir: dir });
      (t.agents as unknown as { tasks: unknown }).tasks = ledger;
      const origin = { transport: "mock", chatId: "42" };
      const run = { taskId: task.id, agentId: "assistant" } as never;
      const ask = (spec: unknown) =>
        (t.bot as unknown as { taskOwnerAsk(r: unknown, c: unknown, s: unknown): Promise<{ choice: string } | null> }).taskOwnerAsk(run, origin, spec);
      const questions = (t.bot as unknown as { questions: { resolveCallback(a: string, ck?: string): unknown } }).questions;
      const pushes = () => t.transport.pushed.filter((p) => p.chatId === "42" && p.opts.text === LEGACY_SPEC.text).length;
      const tap = (label: string) => {
        const card = t.transport.pushed.filter((p) => p.chatId === "42").at(-1)!.opts.card!;
        questions.resolveCallback(card.buttons.find((b) => b.label === label)!.action, "mock:42");
      };

      // The tap-only policy is a distinct contract: ask fresh rather than replay the legacy Cancel.
      const fresh = ask({ questionKey: callerKey, ...LEGACY_SPEC, textOptionMatch: false, timeoutMs: 5_000 });
      await vi.waitFor(() => expect(pushes()).toBe(1));
      tap("Publish");
      expect((await fresh)?.choice).toBe("Publish");

      const entry = await ledger.get(task.id);
      expect(entry?.decisions).toHaveLength(1);
      expect(entry?.decisions?.[0].questionKey).not.toBe(questionKey);
      expect(entry?.decisions?.[0].qid).not.toBe(legacyQid);
      expect(entry?.decisions?.[0].choice).toBe("Publish");
    } finally {
      await ledger.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("task draft-review corrected path uses the same scoped key (bd pibot-47lc review finding 5)", () => {
  /**
   * The real failure: draft-review holds its own raw key (draft-review:<digest>:g0). Inside a
   * background task, taskOwnerAsk re-scopes it to task:<id>:owner:<chat>:caller:<raw>:<contractHash>.
   * A corrected re-presentation then looked the unreadable answer up by the RAW key, found nothing,
   * and reported not-a-repair even though the owner HAD said "can't see the draft". This drives the
   * ACTUAL registered draft_review tool through the hook runLedgerTask attaches to the task session,
   * with the real QuestionBus/QuestionStore.
   */
  it("records unreadable, then allows the bounded correction and replays a resumed repair", async () => {
    const t = makeBot();
    const { openTaskLedger } = await import("../durable/task-ledger.js");
    const ledger = await openTaskLedger({
      runner: {
        run: (task) => t.bot.runLedgerTask(task as never) as never,
        notify: async () => {},
      },
      storageDir: t.dir,
    });
    (t.agents as unknown as { tasks: unknown }).tasks = ledger;
    const results: Record<string, { verdict: unknown; corrected?: boolean }> = {};
    const questions = (t.bot as unknown as {
      questions: { resolveCallback(a: string, ck?: string): unknown };
    }).questions;
    // The task's prompt drives the real registered tool through the REAL attached hook.
    t.promptSpy.mockImplementation(async () => {
      const hook = (t.agents.getOrCreateSession as ReturnType<typeof vi.fn>).mock.calls.at(-1)![4] as
        ((spec: QuestionSpec) => Promise<QuestionAnswer | null>) & {
          answerFor?: (key: string) => QuestionAnswer | undefined;
          wasAsked?: (key: string) => boolean;
        };
      const tool = toolOf(draftReviewPlugin({ agentId: "assistant", chat: { transport: "mock", chatId: "42" }, ask: hook }));
      const first = await tool.execute("t", { action: "publish the draft", body: "draft body" }, undefined, undefined, {} as never);
      results.first = first.details as { verdict: unknown };
      const corrected = await tool.execute("t", { action: "publish the draft", body: "draft body", corrected: true }, undefined, undefined, {} as never);
      results.corrected = corrected.details as { verdict: unknown; corrected?: boolean };
      const replay = await tool.execute("t", { action: "publish the draft", body: "draft body", corrected: true }, undefined, undefined, {} as never);
      results.replay = replay.details as { verdict: unknown; corrected?: boolean };
    });
    try {
      const task = await ledger.start({ agentId: "assistant", chatKey: "mock:42", title: "draft", instructions: "review the draft" });
      const pushes = (needle: string) => t.transport.pushed.filter((p) => p.chatId === "42" && p.opts.text.includes(needle)).length;

      // 1) first review: owner taps "Can't see the draft"
      await vi.waitFor(() => expect(pushes("Draft review — publish the draft")).toBe(1));
      const firstCard = t.transport.pushed.filter((p) => p.chatId === "42").at(-1)!.opts.card!;
      questions.resolveCallback(firstCard.buttons.find((b) => b.label === "Can't see the draft")!.action, "mock:42");

      // 2) corrected re-presentation must be ALLOWED (task-scoped key, not the raw key)
      await vi.waitFor(() => expect(pushes("Corrected re-presentation")).toBe(1));
      const correctedCard = t.transport.pushed.filter((p) => p.chatId === "42").at(-1)!.opts.card!;
      questions.resolveCallback(correctedCard.buttons.find((b) => b.label === "Publish")!.action, "mock:42");

      // let the run settle, then assert the recorded verdicts and single correction
      for (let i = 0; i < 300; i++) {
        const entry = await ledger.get(task.id);
        if (entry && entry.status !== "queued" && entry.status !== "running") break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(results.first).toMatchObject({ verdict: "unreadable" });
      expect(results.corrected).toMatchObject({ verdict: "approved", corrected: true });
      // 3) a resumed identical corrected request replays the recorded approval, no re-presentation
      expect(results.replay).toMatchObject({ verdict: "approved", corrected: true });
      expect(pushes("Corrected re-presentation")).toBe(1);
    } finally {
      await ledger.close();
      fs.rmSync(t.dir, { recursive: true, force: true });
    }
  });
});


describe("task decision persistence failures are surfaced (bd pibot-0xpf.5 review)", () => {
  it("does not continue as though a rejected decision were durable", async () => {
    const t = makeBot();
    try {
      (t.agents as unknown as { tasks: unknown }).tasks = {
        recordDecision: vi.fn(async () => { throw new Error("ledger down"); }),
      };
      const run = { taskId: "tk-persist", agentId: "assistant" } as never;
      const origin = { transport: "mock", chatId: "42" };
      const ask = (spec: unknown) =>
        (t.bot as unknown as { taskOwnerAsk(r: unknown, c: unknown, s: unknown): Promise<unknown> }).taskOwnerAsk(run, origin, spec);
      const pending = ask({ text: "Restore?", options: ["Approve", "Decline"], kind: "approval", approveOption: "Approve", timeoutMs: 5_000 });
      await vi.waitFor(() => expect(t.transport.pushed.some((p) => p.opts.text === "Restore?")).toBe(true));
      (t.bot as unknown as { questions: { answerViaText: (ck: string, text: string) => boolean } }).questions.answerViaText("mock:42", "Approve");
      await expect(pending).rejects.toThrow(/ledger down/);
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  });

  it("fails closed when recordDecision returns no matching persisted task", async () => {
    const t = makeBot();
    try {
      // A ledger call that resolves undefined persisted nothing (absent/wrong/completed task).
      (t.agents as unknown as { tasks: unknown }).tasks = {
        recordDecision: vi.fn(async () => undefined),
      };
      const run = { taskId: "tk-missing", agentId: "assistant" } as never;
      const origin = { transport: "mock", chatId: "42" };
      const ask = (spec: unknown) =>
        (t.bot as unknown as { taskOwnerAsk(r: unknown, c: unknown, s: unknown): Promise<unknown> }).taskOwnerAsk(run, origin, spec);
      const pending = ask({ text: "Restore?", options: ["Approve", "Decline"], kind: "approval", approveOption: "Approve", timeoutMs: 5_000 });
      await vi.waitFor(() => expect(t.transport.pushed.some((p) => p.opts.text === "Restore?")).toBe(true));
      (t.bot as unknown as { questions: { answerViaText: (ck: string, text: string) => boolean } }).questions.answerViaText("mock:42", "Approve");
      await expect(pending).rejects.toThrow(/could not persist the owner decision/);
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  });
});
