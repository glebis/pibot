import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { QuestionBus, type QuestionSpec } from "./questions.js";
import { QuestionStore } from "./question-store.js";
import type { ChatRef, Transport } from "./types.js";

const CHAT: ChatRef = { transport: "mock", chatId: "42" };

function spec(over: Partial<QuestionSpec> = {}): QuestionSpec {
  return { text: "Which account?", options: ["client", "personal", "own-account", "unsure"], ...over };
}

function makeBus(poll = false) {
  const pushed: Array<{ chatId: string; opts: { text: string; card?: { buttons: { label: string; action: string }[] } } }> = [];
  const pollSent: Array<{ chatId: string; question: string; options: string[]; pollId: string }> = [];
  const transport = {
    name: "mock",
    push: vi.fn(async (chatId: string, opts: never) => pushed.push({ chatId, opts })),
    sendPoll: poll
      ? vi.fn(async (chatId: string, question: string, options: string[]) => {
          const pollId = `poll_${pollSent.length + 1}`;
          pollSent.push({ chatId, question, options, pollId });
          return { pollId };
        })
      : undefined,
  };
  const bus = new QuestionBus({ getTransport: () => transport as never });
  return { bus, pushed, pollSent, transport };
}

describe("QuestionBus buttons", () => {
  it("delivers a card with one button per option and resolves on tap", async () => {
    const { bus, pushed } = makeBus();
    const promise = bus.ask("a1", CHAT, spec());
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    const card = pushed[0].opts.card!;
    expect(card.buttons.map((b) => b.label)).toEqual(["client", "personal", "own-account", "unsure"]);
    expect(card.buttons[2].action).toMatch(/^q:q_[a-z0-9]+:2$/);

    expect(bus.resolveCallback(card.buttons[2].action)).toEqual({ choice: "own-account", index: 2, via: "button" });
    const answer = await promise;
    expect(answer).toEqual({ choice: "own-account", index: 2, via: "button" });
  });

  it("a new question replaces the pending one (latest wins)", async () => {
    const { bus } = makeBus();
    const firstPromise = bus.ask("a1", CHAT, spec({ text: "old" }));
    const secondPromise = bus.ask("a1", CHAT, spec({ text: "new" }));
    const a1 = await firstPromise;
    expect(a1?.replaced).toBe(true); // old one superseded
    expect(bus.pendingCount()).toBe(1);
    bus.answerViaText("mock:42", "client"); // answers the NEW question
    expect((await secondPromise)?.choice).toBe("client");
  });

  it("numeric text answers map to options", async () => {
    const { bus } = makeBus();
    const promise = bus.ask("a1", CHAT, spec());
    expect(bus.answerViaText("mock:42", "3")).toBe(true);
    expect((await promise)?.choice).toBe("own-account");
  });

  it("free text becomes the answer", async () => {
    const { bus } = makeBus();
    const promise = bus.ask("a1", CHAT, spec());
    expect(bus.answerViaText("mock:42", "it's my landlord actually")).toBe(true);
    const a = await promise;
    expect(a?.choice).toBe("it's my landlord actually");
    expect(a?.index).toBe(-1);
  });

  it("voice answers record the voice source (transcript answers like typing)", async () => {
    const { bus } = makeBus();
    const promise = bus.ask("a1", CHAT, spec());
    expect(bus.answerViaText("mock:42", "voice transcript answer", "voice")).toBe(true);
    const a = await promise;
    expect(a?.source).toBe("voice");
  });

  it("times out gracefully", async () => {
    const { bus } = makeBus();
    const promise = bus.ask("a1", CHAT, spec({ timeoutMs: 50 }));
    const a = await promise;
    expect(a?.timedOut).toBe(true);
    expect(bus.pendingCount()).toBe(0);
  });

  it("unknown qid callbacks are ignored", async () => {
    const { bus } = makeBus();
    expect(bus.resolveCallback("q:doesnotexist:1")).toBeNull();
    expect(bus.resolveCallback("scd:xyz:ok")).toBeNull();
  });

  it("joins a repeated keyed question to the same lifecycle instead of replacing it (bd pibot-47lc)", async () => {
    const { bus, pushed } = makeBus();
    const first = bus.ask("a1", CHAT, spec({ questionKey: "draft:rev1" }));
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    // a second identical keyed ask JOINS: no second message, still one pending question
    const second = bus.ask("a1", CHAT, spec({ questionKey: "draft:rev1" }));
    await new Promise((r) => setTimeout(r, 10));
    expect(pushed).toHaveLength(1);
    expect(bus.pendingCount()).toBe(1);
    // one tap answers BOTH waiters
    const action = pushed[0].opts.card!.buttons[0].action;
    expect(bus.resolveCallback(action)?.choice).toBe("client");
    expect((await first)?.choice).toBe("client");
    expect((await second)?.choice).toBe("client");
  });

  it("does NOT join a same-keyed question from a different scope or with a changed contract (bd pibot-47lc review)", async () => {
    const { bus, pushed } = makeBus();
    const first = bus.ask("a1", CHAT, spec({ questionKey: "shared-key" }));
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    // same raw key, DIFFERENT chat: a caller-key collision must not join another chat's question
    const otherChat = { transport: "mock", chatId: "99" } as ChatRef;
    const other = bus.ask("a1", otherChat, spec({ questionKey: "shared-key" }));
    await vi.waitFor(() => expect(bus.pendingSnapshots().filter((s) => s.canonicalChatId === "mock:99")).toHaveLength(1));
    // the first chat's tap resolves only the first
    expect(bus.resolveCallback(pushed[0].opts.card!.buttons[0].action, "mock:42")?.choice).toBe("client");
    expect((await first)?.choice).toBe("client");
    // the other chat is still pending on its own lifecycle
    expect(bus.pendingSnapshots().some((s) => s.canonicalChatId === "mock:99" && s.status === "pending")).toBe(true);
    bus.cancelPending("mock:99");
    await other;
  });

  it("never replays another scope's answer for a colliding key (durable store) (bd pibot-47lc review)", async () => {
    const storeFile = path.join(os.tmpdir(), `pibot-qscope-${process.pid}-${Date.now()}.json`);
    const store = new QuestionStore(storeFile);
    const tr = { push: vi.fn(async () => ({ messageId: 1 })) };
    const bus = new QuestionBus({ getTransport: () => tr as never, store });
    const chatA = { transport: "mock", chatId: "42" } as ChatRef;
    const chatB = { transport: "mock", chatId: "43" } as ChatRef;
    const key = "shared-draft-key";
    // A answers an approval in chat A
    const a = bus.ask("agentA", chatA, spec({ questionKey: key, options: ["Publish", "Cancel"], kind: "approval", approveOption: "Publish", textOptionMatch: false }));
    await vi.waitFor(() => expect(tr.push).toHaveBeenCalledTimes(1));
    const qidA = bus.pendingSnapshots().find((s) => s.canonicalChatId === "mock:42")!.qid;
    bus.resolveCallback(`q:${qidA}:0`, "mock:42");
    expect((await a)?.choice).toBe("Publish");
    // B reuses the SAME raw key but is a different scope: it must ASK, not replay A's approval
    const b = bus.ask("agentB", chatB, spec({ questionKey: key, options: ["Publish", "Cancel"], kind: "approval", approveOption: "Publish", textOptionMatch: false }));
    await vi.waitFor(() => expect(tr.push).toHaveBeenCalledTimes(2));
    const qidB = bus.pendingSnapshots().find((s) => s.canonicalChatId === "mock:43")!.qid;
    bus.resolveCallback(`q:${qidB}:1`, "mock:43");
    expect((await b)?.choice).toBe("Cancel"); // B's own answer, not A's
    fs.rmSync(storeFile, { force: true });
  });

  it("does not join or replay when the approval contract changed under the same key", async () => {
    const storeFile = path.join(os.tmpdir(), `pibot-qcontract-${process.pid}-${Date.now()}.json`);
    const store = new QuestionStore(storeFile);
    const tr = { push: vi.fn(async () => ({ messageId: 1 })) };
    const bus = new QuestionBus({ getTransport: () => tr as never, store });
    const key = "approval-key";
    const first = bus.ask("a1", CHAT, spec({ questionKey: key, options: ["Publish", "Cancel"], kind: "approval", approveOption: "Publish", textOptionMatch: false }));
    await vi.waitFor(() => expect(tr.push).toHaveBeenCalledTimes(1));
    const qid = bus.pendingSnapshots()[0].qid;
    bus.resolveCallback(`q:${qid}:0`, "mock:42");
    expect((await first)?.choice).toBe("Publish");
    // Same key + text + options but a DIFFERENT approving option is a different contract.
    const second = bus.ask("a1", CHAT, spec({ questionKey: key, options: ["Publish", "Cancel"], kind: "approval", approveOption: "Cancel", textOptionMatch: false }));
    await vi.waitFor(() => expect(tr.push).toHaveBeenCalledTimes(2)); // asked again, not replayed
    bus.cancelPending("mock:42");
    await second;
    fs.rmSync(storeFile, { force: true });
  });

  it("records a typed reply as free text (no option match) when textOptionMatch is false (bd pibot-47lc review)", async () => {
    const { bus } = makeBus();
    const pending = bus.ask("a1", CHAT, spec({ options: ["Publish", "Cancel"], kind: "approval", approveOption: "Publish", textOptionMatch: false }));
    // "Publish? No, do not publish" begins with the label but must be recorded as free text.
    expect(bus.answerViaText("mock:42", "Publish? No, do not publish")).toBe(true);
    const a = await pending;
    expect(a).toMatchObject({ choice: "Publish? No, do not publish", index: -1, via: "text" });
  });

  it("still maps a numeric/name reply to options for ordinary questions (default unchanged)", async () => {
    const { bus } = makeBus();
    const byNumber = bus.ask("a1", CHAT, spec());
    expect(bus.answerViaText("mock:42", "1")).toBe(true);
    expect((await byNumber)?.choice).toBe("client");
    const byName = bus.ask("a1", CHAT, spec());
    expect(bus.answerViaText("mock:42", "personal please")).toBe(true);
    expect((await byName)?.choice).toBe("personal");
  });
});

describe("QuestionBus polls", () => {
  it("uses a poll for long lists and resolves on vote", async () => {
    const { bus, pollSent, pushed } = makeBus(true);
    const options = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const promise = bus.ask("a1", CHAT, spec({ options, poll: true }));
    await vi.waitFor(() => expect(pollSent).toHaveLength(1));
    expect(pollSent[0].options).toHaveLength(8);
    expect(pushed).toHaveLength(0); // no button card when polling
    expect(bus.resolvePoll(pollSent[0].pollId, 3)).toEqual({ choice: "d", index: 3, via: "poll" });
    expect(await promise).toEqual({ choice: "d", index: 3, via: "poll" });
  });

  it("poll votes resolve via the pollId returned by the transport", async () => {
    const { bus, pollSent } = makeBus(true);
    const promise = bus.ask("a1", CHAT, spec({ options: ["a", "b", "c", "d", "e", "f", "g", "h"], poll: true }));
    await vi.waitFor(() => expect(pollSent).toHaveLength(1));
    expect(bus.resolvePoll("unknown-poll", 0)).toBeNull();
    expect(bus.resolvePoll(pollSent[0].pollId, 6)).toEqual({ choice: "g", index: 6, via: "poll" });
    expect((await promise)?.choice).toBe("g");
  });

  it("falls back to buttons when the transport cannot poll", async () => {
    const { bus, pushed } = makeBus(false);
    const promise = bus.ask("a1", CHAT, spec({ options: ["a", "b", "c", "d", "e", "f", "g"], poll: true }));
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    bus.answerViaText("mock:42", "a");
    await promise;
  });
});
 it("rejects a callback from another chat without consuming the question", async () => {
    const { bus, pushed } = makeBus();
    const pending = bus.ask("lab", CHAT, spec());
    const action = pushed[0].opts.card!.buttons[0].action;
    expect(bus.resolveCallback(action, "mock:99")).toBeNull();
    expect(bus.resolveCallback(action, "other:42")).toBeNull();
    expect(bus.resolveCallback(action, "mock:42")?.choice).toBe("client");
    expect((await pending)?.choice).toBe("client");
 });

describe('observed question lifecycle',()=>{
 it('records acceptance only after actual push completion, never from a timeout',async()=>{
  let release!:()=>void;const delivery=new Promise<void>(r=>{release=r;});const transport={push:vi.fn(()=>delivery)};const bus=new QuestionBus({getTransport:()=>transport as never});const events:import('./questions.js').QuestionSnapshot[]=[];bus.subscribeLifecycle(s=>events.push(s));
  const pending=bus.ask('assistant',CHAT,spec({usefulUntil:Date.now()+600000,deadlineReason:'Explicit agent-declared deadline'}));
  expect(events).toHaveLength(1);expect(events[0].acceptedMessageAt).toBeUndefined();release();await vi.waitFor(()=>expect(events).toHaveLength(2));expect(events[1].acceptedMessageAt).toBeTypeOf('number');expect(events[1].provenance).toBe('agent_declared_deadline');
  bus.answerViaText('mock:42','client');await pending;expect(events.at(-1)?.status).toBe('answered');expect(bus.questionSnapshot(events[0].qid)).toBeUndefined();
 });
 it('does not infer useful deadlines and rejects missing reasons',async()=>{
  const {bus}=makeBus();const events:import('./questions.js').QuestionSnapshot[]=[];bus.subscribeLifecycle(s=>events.push(s));const pending=bus.ask('assistant',CHAT,spec({timeoutMs:5000}));expect(events[0].usefulUntil).toBeUndefined();expect(events[0].provenance).toBeUndefined();bus.cancelPending('mock:42');await pending;
  await expect(bus.ask('assistant',CHAT,spec({usefulUntil:Date.now()+600000}))).rejects.toThrow('reason');
 });
 it('never records a rejected or late superseded delivery as acceptance',async()=>{
  let release!:()=>void;const delivery=new Promise<void>(r=>{release=r;});const bus=new QuestionBus({getTransport:()=>({push:()=>delivery}) as never});const events:import('./questions.js').QuestionSnapshot[]=[];bus.subscribeLifecycle(s=>events.push(s));const pending=bus.ask('assistant',CHAT,spec());bus.cancelPending('mock:42');release();await pending;await Promise.resolve();expect(events.some(s=>s.acceptedMessageAt!==undefined)).toBe(false);
 });
});
