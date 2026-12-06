import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";

/**
 * The structured-outcome tool must be bound to a session's ACTUAL cache identity (pibot-93y3
 * finding 3). A delegated/pair session can share a real transport+chat with the canonical
 * session while having a distinct cache key; registering the plugin with a re-derived
 * `transport:chatId` let such a session declare into the parent's scheduled scope and mute (or
 * overwrite) the parent's outcome. These tests drive the genuine `AgentManager.getOrCreateSession`
 * build path (mocked SDK) and exercise the extension's REGISTERED tool — not a helper.
 */

const { captured } = vi.hoisted(() => ({
  captured: {
    // every extension list the loader is built with, in build order
    loaderOpts: [] as Array<{ extensionFactories?: InlineExtension[] }>,
  },
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    getAgentDir: () => path.join(os.tmpdir(), "pibot-agent-dir-stub"),
    DefaultResourceLoader: class {
      constructor(opts: unknown) {
        captured.loaderOpts.push(opts as { extensionFactories?: InlineExtension[] });
      }
      async reload() {}
    },
    SessionManager: { open: vi.fn(() => ({})), create: vi.fn(() => ({})) },
    SettingsManager: { inMemory: vi.fn(() => ({})) },
    createAgentSession: vi.fn(async () => ({
      session: {
        sessionFile: undefined,
        prompt: async () => {},
        dispose() {},
        getActiveToolNames: () => [],
        agent: { state: { messages: [] } },
      },
      modelFallbackMessage: undefined,
    })),
  };
});

const { AgentManager } = await import("./agent-manager.js");
const { ScheduledOutcomeRegistry } = await import("./scheduled-outcome.js");

const schedulerStub = { register: vi.fn() } as never;

/** Extract the scheduled-outcome extension and register its tool over a fresh capture map. */
function scheduledOutcomeToolFrom(factories: InlineExtension[] | undefined): ToolDefinition<any, any> {
  const ext = (factories ?? []).find((f) => typeof f !== "function" && f.name === "scheduled-outcome") as
    | { name: string; factory: (pi: ExtensionAPI) => void }
    | undefined;
  expect(ext, "scheduled-outcome extension must be registered on every session").toBeDefined();
  const tools = new Map<string, ToolDefinition<any, any>>();
  ext!.factory({
    registerTool: (t: ToolDefinition<any, any>) => tools.set(t.name, t),
    registerCommand: vi.fn(),
    on: vi.fn(),
  } as unknown as ExtensionAPI);
  const tool = tools.get("scheduled_outcome");
  expect(tool).toBeDefined();
  return tool!;
}

describe("AgentManager scheduled-outcome session binding (pibot-93y3 finding 3)", () => {
  let dir: string;
  let mgr: InstanceType<typeof AgentManager>;

  beforeEach(async () => {
    captured.loaderOpts.length = 0;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-am-sched-"));
    mgr = new AgentManager(dir, { getModels: () => [] } as never, undefined, undefined, dir);
    mgr.createAgent("alpha");
    await mgr.discover();
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("binds the tool to the session's real cache key, refusing a delegated session into the parent's scope", async () => {
    const registry = (mgr as unknown as { scheduledOutcomes: InstanceType<typeof ScheduledOutcomeRegistry> }).scheduledOutcomes;

    // Canonical session: real transport/chat pair (telegram:42), cache key telegram:42.
    await mgr.getOrCreateSession("alpha", "telegram:42", { transport: "telegram", chatId: "42" }, schedulerStub);
    const canonicalTool = scheduledOutcomeToolFrom(captured.loaderOpts.at(-1)?.extensionFactories);

    // Delegated pair session: SAME real transport/chat, but a distinct cache key (the pair key
    // the host builds for inter-agent work). Under the defect it was registered with
    // `telegram:42` and could declare into the canonical scope.
    const delegatedKey = "agent::alpha::from-owner::to-telegram:42";
    await mgr.getOrCreateSession("alpha", delegatedKey, { transport: "telegram", chatId: "42" }, schedulerStub);
    const delegatedTool = scheduledOutcomeToolFrom(captured.loaderOpts.at(-1)?.extensionFactories);

    // Open the canonical scheduled occurrence.
    registry.begin("alpha", "telegram:42", { id: "sc_watch", kind: "task" });

    // The delegated session must NOT be able to declare into the parent's scope.
    const delegatedResult = await delegatedTool.execute("t", { outcome: "unchanged" }, undefined, undefined, {} as never);
    expect((delegatedResult.details as { ok?: boolean }).ok).toBe(false);
    expect(registry.activeFor("alpha", "telegram:42")?.declaration).toBeUndefined();

    // The canonical session MAY declare (its own identity owns the scope).
    const canonicalResult = await canonicalTool.execute("t", { outcome: "changed", note: "1 new post" }, undefined, undefined, {} as never);
    expect((canonicalResult.details as { ok?: boolean }).ok).toBe(true);
    expect(registry.activeFor("alpha", "telegram:42")?.declaration).toEqual({ outcome: "changed", note: "1 new post" });

    registry.end("alpha", "telegram:42", 1);
  });

  it("gives the delegated session its own independent scope identity", async () => {
    const registry = (mgr as unknown as { scheduledOutcomes: InstanceType<typeof ScheduledOutcomeRegistry> }).scheduledOutcomes;
    const delegatedKey = "agent::alpha::from-owner::to-telegram:42";
    await mgr.getOrCreateSession("alpha", delegatedKey, { transport: "telegram", chatId: "42" }, schedulerStub);
    const delegatedTool = scheduledOutcomeToolFrom(captured.loaderOpts.at(-1)?.extensionFactories);

    // With the delegated key's own scope open, the delegated tool declares into IT — never the
    // canonical telegram:42 scope.
    registry.begin("alpha", delegatedKey, { id: "sc_del", kind: "task" });
    const result = await delegatedTool.execute("t", { outcome: "unchanged" }, undefined, undefined, {} as never);
    expect((result.details as { ok?: boolean }).ok).toBe(true);
    expect(registry.activeFor("alpha", delegatedKey)?.declaration).toEqual({ outcome: "unchanged" });
    expect(registry.activeFor("alpha", "telegram:42")).toBeUndefined();
    registry.end("alpha", delegatedKey, 1);
  });
});
