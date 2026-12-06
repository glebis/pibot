import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { CAPABILITY_REGISTRY, resolveCapabilities, type CapabilityContext } from "../core/capabilities.js";
import { QuestionStore } from "../core/question-store.js";
import { QuestionBus, type QuestionAnswer, type QuestionSpec } from "../core/questions.js";
import type { ChatRef } from "../core/types.js";
import { draftReviewPlugin } from "./draft-review-plugin.js";
import { questionPlugin } from "./question-plugin.js";

type Tool = ToolDefinition<any, any>;
const CHAT: ChatRef = { transport: "telegram", chatId: "777" };

function factoryOf(ext: InlineExtension): (pi: ExtensionAPI) => void {
  return typeof ext === "function" ? ext : ext.factory;
}

function toolOf(ext: InlineExtension): Tool {
  const tools = new Map<string, Tool>();
  factoryOf(ext)({ registerTool: (tool: Tool) => tools.set(tool.name, tool), registerCommand: vi.fn(), on: vi.fn() } as unknown as ExtensionAPI);
  return tools.get("draft_review")!;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const item = result.content[0];
  return item.type === "text" ? item.text ?? "" : "";
}

const run = (tool: Tool, params: unknown) => tool.execute("t", params, undefined, undefined, {} as never);

/**
 * A durable owner-question harness: the real QuestionStore, an in-memory QuestionBus over a mock
 * transport, and a helper that taps the option with a given label on the message actually pushed.
 */
function makeBus(file: string) {
  const pushed: Array<{ chatId: string; text: string; card?: { buttons: Array<{ label: string; action: string }> } }> = [];
  const transport = { name: "telegram", push: vi.fn(async (chatId: string, opts: { text: string; card?: { buttons: Array<{ label: string; action: string }> } }) => { pushed.push({ chatId, text: opts.text, card: opts.card }); return { messageId: 1 }; }) };
  const store = new QuestionStore(file);
  const bus = new QuestionBus({ getTransport: () => transport as never, store, notify: () => {} });
  const tap = (label: string): QuestionAnswer | null => {
    const card = pushed[pushed.length - 1]?.card;
    const button = card?.buttons.find((b) => b.label === label);
    return button ? bus.resolveCallback(button.action) : null;
  };
  return { bus, pushed, tap, store, transport };
}

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-draft-plugin-"));
  file = path.join(dir, "questions.json");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const pluginFor = (bus: QuestionBus, chat: ChatRef = CHAT, agentId = "assistant") =>
  draftReviewPlugin({
    agentId,
    chat,
    ask: Object.assign(
      (spec: QuestionSpec) => bus.ask(agentId, chat, spec),
      { answerFor: (key: string) => bus.answerFor(key), wasAsked: (key: string) => bus.wasAsked(key) },
    ),
    readOwnerAnswer: (key: string) => bus.answerFor(key),
    wasAsked: (key: string) => bus.wasAsked(key),
  });

describe("draft_review capability", () => {
  it("registers as an opt-in capability backed by the real question route", () => {
    const definition = CAPABILITY_REGISTRY.find((entry) => entry.id === "draft-review");
    expect(definition).toMatchObject({ defaultEnabled: false, tools: ["draft_review"] });
    expect(definition?.prompt).toContain("draft_review");
    expect(definition?.prompt).toContain("not consent");
    // unavailable without the ask hook — a consequence of the real context contract
    expect(resolveCapabilities({ agent: { id: "a", dir: "/tmp/a", manifest: { name: "a" } }, workspace: "/tmp", vaultDir: "/tmp", scheduler: {}, chat: CHAT } as unknown as CapabilityContext, CAPABILITY_REGISTRY, ["draft-review"]).ids).toEqual([]);
    const withAsk = resolveCapabilities({ agent: { id: "a", dir: "/tmp/a", manifest: { name: "a" } }, workspace: "/tmp", vaultDir: "/tmp", scheduler: {}, chat: CHAT, ask: vi.fn() } as unknown as CapabilityContext, CAPABILITY_REGISTRY, ["draft-review"]);
    expect(withAsk.ids).toEqual(["draft-review"]);
    expect(withAsk.tools).toContain("draft_review");
  });

  it("steers a one-draft verdict/publish request to draft_review rather than a generic question (bd pibot-cida)", () => {
    const tool = toolOf(pluginFor(makeBus(file).bus));
    // The registered tool description is what the model reads when choosing; it must name the
    // natural one-draft verdict/publish case and forbid substituting a generic question.
    expect(tool.description).toContain("not a generic ask_user question");
    expect(tool.description).toContain("verdict");
    expect(tool.description).toContain("publish post107");
  });

  it("fails honestly before asking a verdict when there is no readable draft", async () => {
    const { bus, pushed } = makeBus(file);
    const result = await run(toolOf(pluginFor(bus)), { action: "publish the post" });
    expect(result.details.ok).toBe(false);
    expect(textOf(result)).toContain("Draft review not started");
    expect(pushed).toHaveLength(0); // no message, no verdict, no ping
  });

  it("fails honestly when only a reference (no body) is supplied", async () => {
    const { bus, pushed } = makeBus(file);
    const result = await run(toolOf(pluginFor(bus)), { action: "publish", reference: { kind: "url", value: "https://example.com/x" } });
    expect(result.details.ok).toBe(false);
    expect(pushed).toHaveLength(0);
  });

  it("presents readable plain text with inline verdict buttons and approves only on the exact option", async () => {
    const { bus, pushed, tap } = makeBus(file);
    const tool = toolOf(pluginFor(bus));
    const pending = run(tool, { action: "publish to the channel", body: "Weekly update: shipped the review flow." });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0].text).toContain("Weekly update: shipped the review flow.");
    expect(pushed[0].card?.buttons.map((b) => b.label)).toEqual(["Publish", "Request changes", "Can't see the draft", "Cancel"]);
    expect(tap("Publish")?.choice).toBe("Publish");
    const result = await pending;
    expect(result.details).toMatchObject({ ok: true, verdict: "approved" });
  });

  it("does not treat a free-text yes as approval", async () => {
    const { bus } = makeBus(file);
    const tool = toolOf(pluginFor(bus));
    const pending = run(tool, { action: "publish", body: "draft body" });
    await vi.waitFor(() => expect(bus.pendingCount()).toBe(1));
    expect(bus.answerViaText("telegram:777", "yes go ahead")).toBe(true);
    const result = await pending;
    expect(result.details).toMatchObject({ ok: true, verdict: "feedback" });
    expect(textOf(result)).toContain("NOT approval");
  });

  it("never approves from negative prose that a prefix match would otherwise collapse onto Publish", async () => {
    // The exact p1 reproduction: "Publish? No, do not publish this draft." begins with the label
    // "Publish" and, on a generic question, the prefix matcher would select index 0. The draft
    // review must record it as feedback, never as approval, and must preserve the raw text.
    const { bus } = makeBus(file);
    const tool = toolOf(pluginFor(bus));
    const pending = run(tool, { action: "publish the draft", body: "draft body" });
    await vi.waitFor(() => expect(bus.pendingCount()).toBe(1));
    expect(bus.answerViaText("telegram:777", "Publish? No, do not publish this draft.")).toBe(true);
    const result = await pending;
    expect(result.details).toMatchObject({ ok: true, verdict: "feedback" });
    expect(textOf(result)).not.toContain("APPROVED");
    expect(textOf(result)).toContain("Publish? No, do not publish this draft.");
    // nothing was durably recorded as an approval for the replay path
    expect(bus.answerFor((result.details as { questionKey: string }).questionKey)).toMatchObject({ via: "text", index: -1 });
  });

  it("does not treat a bare numeric reply as approval either", async () => {
    const { bus } = makeBus(file);
    const tool = toolOf(pluginFor(bus));
    const pending = run(tool, { action: "publish", body: "draft body" });
    await vi.waitFor(() => expect(bus.pendingCount()).toBe(1));
    expect(bus.answerViaText("telegram:777", "1")).toBe(true);
    const result = await pending;
    expect(result.details).toMatchObject({ ok: true, verdict: "feedback" });
    expect(textOf(result)).not.toContain("APPROVED");
  });

  it("suspends verdicts on an unreadable answer and permits exactly one corrected re-presentation", async () => {
    const { bus, pushed, tap } = makeBus(file);
    const tool = toolOf(pluginFor(bus));
    const first = run(tool, { action: "publish", body: "draft body" });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    tap("Can't see the draft");
    const firstResult = await first;
    expect(firstResult.details).toMatchObject({ ok: true, verdict: "unreadable" });
    expect(textOf(firstResult)).toContain("suspended");

    // the SINGLE corrected re-presentation of the SAME revision is allowed
    const corrected = run(tool, { action: "publish", body: "draft body", corrected: true });
    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    expect(pushed[1].text).toContain("Corrected re-presentation");
    tap("Publish");
    const correctedResult = await corrected;
    expect(correctedResult.details).toMatchObject({ ok: true, verdict: "approved", corrected: true });

    // a SECOND corrected attempt after it was answered replays the recorded verdict rather than
    // re-presenting or erroring (no re-ask loop)
    const second = await run(tool, { action: "publish", body: "draft body", corrected: true });
    expect(second.details).toMatchObject({ ok: true, verdict: "approved", corrected: true });
    expect(pushed).toHaveLength(2);
  });

  it("presents corrected content once before a verdict, then refuses a second corrected attempt", async () => {
    const { bus, pushed, tap } = makeBus(file);
    const tool = toolOf(pluginFor(bus));
    const first = run(tool, { action: "publish", body: "draft body" });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    tap("Can't see the draft");
    await first;
    // one corrected presentation that itself is left unanswered (timeout) must not be re-corrected
    const corrected = run(tool, { action: "publish", body: "draft body", corrected: true });
    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    bus.cancelPending("telegram:777");
    await corrected;
    const again = await run(tool, { action: "publish", body: "draft body", corrected: true });
    expect(again.details).toMatchObject({ ok: false, reason: "not-a-repair" });
    expect(pushed).toHaveLength(2);
  });

  it("refuses a corrected re-presentation when the revision was never reported unreadable", async () => {
    const { bus, pushed } = makeBus(file);
    const result = await run(toolOf(pluginFor(bus)), { action: "publish", body: "draft", corrected: true });
    expect(result.details).toMatchObject({ ok: false, reason: "not-a-repair" });
    expect(pushed).toHaveLength(0);
  });

  it("reuses one pending lifecycle for an unchanged re-presentation (no second ping, no duplicate)", async () => {
    const { bus, pushed, tap } = makeBus(file);
    const tool = toolOf(pluginFor(bus));
    const first = run(tool, { action: "publish", body: "same draft" });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    // a second identical review re-attaches to the SAME pending question
    const second = run(tool, { action: "publish", body: "same draft" });
    await new Promise((r) => setTimeout(r, 10));
    expect(pushed).toHaveLength(1); // no duplicate message
    expect(bus.pendingCount()).toBe(1); // one pending lifecycle
    tap("Publish");
    expect((await first).details).toMatchObject({ verdict: "approved" });
    expect((await second).details).toMatchObject({ verdict: "approved" });
  });

  it("gives a changed draft a new lifecycle that does not inherit the old approval", async () => {
    const { bus, pushed, tap } = makeBus(file);
    const tool = toolOf(pluginFor(bus));
    const first = run(tool, { action: "publish", body: "version one" });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    tap("Publish");
    expect((await first).details).toMatchObject({ verdict: "approved" });

    const second = run(tool, { action: "publish", body: "version two" });
    await vi.waitFor(() => expect(pushed).toHaveLength(2));
    expect(bus.pendingCount()).toBe(1); // a NEW question, not the approved one
    tap("Request changes");
    expect((await second).details).toMatchObject({ verdict: "changes" });
  });

  it("re-attaches to a pending review across a restart instead of asking again", async () => {
    // process 1 shows the review; it "dies" before the owner answers
    const first = makeBus(file);
    const tool1 = toolOf(pluginFor(first.bus));
    const pending1 = run(tool1, { action: "publish", body: "survives restart" });
    await vi.waitFor(() => expect(first.pushed).toHaveLength(1));
    const action = first.pushed[0].card!.buttons.find((b) => b.label === "Publish")!.action;
    // the durable journal exactly as process 1 left it (a pending, unanswered question)
    const journal = fs.readFileSync(file, "utf8");
    // process 1 is gone: stop its timer; the on-disk journal is what survives the restart
    first.bus.cancelPending("telegram:777");
    await pending1;
    fs.writeFileSync(file, journal);

    // process 2 loads the SAME journal: no second message, it re-attaches to the pending review
    const second = makeBus(file);
    const tool2 = toolOf(pluginFor(second.bus));
    const pending2 = run(tool2, { action: "publish", body: "survives restart" });
    await new Promise((r) => setTimeout(r, 20));
    expect(second.pushed).toHaveLength(0); // re-attached, not re-asked
    expect(second.bus.pendingCount()).toBe(1);

    // after the restart the owner's tap arrives at the LIVE process; the joined waiter is answered
    expect(second.bus.resolveCallback(action)?.choice).toBe("Publish");
    expect((await pending2).details).toMatchObject({ verdict: "approved" });
  });

  it("replays a durable approval without re-presenting across a restart", async () => {
    const first = makeBus(file);
    const tool1 = toolOf(pluginFor(first.bus));
    const pending1 = run(tool1, { action: "publish", body: "already approved" });
    await vi.waitFor(() => expect(first.pushed).toHaveLength(1));
    first.tap("Publish");
    expect((await pending1).details).toMatchObject({ verdict: "approved" });

    // a fresh process re-asks the SAME revision: the recorded approval replays, no new message
    const second = makeBus(file);
    const result = await run(toolOf(pluginFor(second.bus)), { action: "publish", body: "already approved" });
    expect(result.details).toMatchObject({ ok: true, verdict: "approved" });
    expect(second.pushed).toHaveLength(0);
  });

  it("treats a timeout as no consent and does not automatically re-ask", async () => {
    const { store } = makeBus(file);
    // a fake ask that reports a timeout without timing out the test
    const timedOutBus = { ask: vi.fn(async (spec: QuestionSpec) => {
      // persist a durable record like the real bus would, then report timeout
      store.save({ snapshot: { qid: "q_to", agentId: "assistant", canonicalChatId: "telegram:777", question: spec.text, options: spec.options, revision: "r", createdAt: Date.now(), pendingUntil: Date.now() + 1000, status: "pending" }, spec, ...(spec.questionKey ? { questionKey: spec.questionKey } : {}), recordedAt: Date.now() });
      return { choice: "", index: -1, via: "button", timedOut: true } as QuestionAnswer;
    }) };
    const tool = toolOf(draftReviewPlugin({ agentId: "assistant", chat: CHAT, ask: timedOutBus.ask, readOwnerAnswer: () => undefined }));
    const result = await run(tool, { action: "publish", body: "draft" });
    expect(result.details).toMatchObject({ ok: true, verdict: "timeout" });
    expect(textOf(result)).toContain("NOT consent");
    expect(textOf(result)).toContain("Do not automatically re-ask");
    expect(timedOutBus.ask).toHaveBeenCalledTimes(1);
  });

  it("stays isolated across agent and chat for the same draft revision", async () => {
    const seen: string[] = [];
    const making = (chat: ChatRef, agentId = "assistant") =>
      draftReviewPlugin({
        agentId,
        chat,
        ask: async (spec) => {
          seen.push(spec.questionKey ?? "");
          return { choice: "", index: -1, via: "button", timedOut: true };
        },
      });
    await run(toolOf(making(CHAT)), { action: "publish", body: "same" });
    await run(toolOf(making({ transport: "telegram", chatId: "888" })), { action: "publish", body: "same" });
    await run(toolOf(making(CHAT, "other")), { action: "publish", body: "same" });
    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3); // different chat or agent => different lifecycle
  });

  it("keeps an ordinary ask_user topic selection on the generic route (no publication-word stealing)", async () => {
    // bd pibot-cida: "JMIR паническая атака — в драфт?" was a valid topic-selection question and must
    // remain ordinary. The draft-review contract is a SEPARATE tool; nothing here intercepts or
    // reclassifies arbitrary text. Prove the question route still serves a plain multi-option ask.
    const asked: QuestionSpec[] = [];
    const questionTool = (() => {
      const tools = new Map<string, Tool>();
      const ext = questionPlugin({ chat: CHAT, ask: async (spec) => { asked.push(spec); return { choice: "В драфт", index: 0, via: "button" }; } });
      factoryOf(ext)({ registerTool: (t: Tool) => tools.set(t.name, t), registerCommand: vi.fn(), on: vi.fn() } as unknown as ExtensionAPI);
      return tools.get("ask_user")!;
    })();
    const topic = await questionTool.execute("t", { question: "JMIR паническая атака — в драфт?", options: ["В драфт", "Позже", "Не надо"] }, undefined, undefined, {} as never);
    expect(asked).toHaveLength(1);
    // An ordinary topic question keeps generic semantics: no approval kind, no draft key, no
    // typed-reply suppression — so a normal answer is accepted exactly as before.
    expect(asked[0]).toMatchObject({ text: "JMIR паническая атака — в драфт?", kind: "question" });
    expect(asked[0].approveOption).toBeUndefined();
    expect(asked[0].questionKey).toBeUndefined();
    expect(asked[0].textOptionMatch).not.toBe(false);
    expect(textOf(topic)).toContain("В драфт");
  });
});
