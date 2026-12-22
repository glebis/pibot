import { describe, expect, it, vi } from "vitest";
import { CAPABILITY_REGISTRY, resolveCapabilities, type CapabilityContext, type CapabilityDefinition } from "./capabilities.js";

const baseContext = {
  agent: { id: "a1", dir: "/tmp/a1", manifest: { name: "a1" } },
  workspace: "/tmp/a1",
  vaultDir: "/tmp/vault",
  scheduler: {},
  chat: { transport: "test", chatId: "1" },
} as unknown as CapabilityContext;

function capability(overrides: Partial<CapabilityDefinition> = {}): CapabilityDefinition {
  return {
    id: "sample",
    defaultEnabled: false,
    tools: ["sample_read", "sample_write"],
    prompt: "sample_read / sample_write: use the sample service.",
    create: vi.fn(() => ({ name: "sample", factory: vi.fn() })),
    ...overrides,
  };
}

describe("capability registry", () => {
  it("adds saved-source recovery policy only to Knower with an enabled vault capability", () => {
    const vault = { ...CAPABILITY_REGISTRY.find(entry => entry.id === "vault-file")!, available: () => true };
    const knower = { ...baseContext, agent: { ...baseContext.agent, id: "knower" } };
    expect(resolveCapabilities(knower, [vault], ["vault-file"]).prompt).toContain("Saved-source lookup:");
    expect(resolveCapabilities(knower, [vault], []).prompt).not.toContain("Saved-source lookup:");
    expect(resolveCapabilities(baseContext, [vault], ["vault-file"]).prompt).not.toContain("Saved-source lookup:");
    expect(resolveCapabilities(knower, [{ ...vault, available: () => false }], ["vault-file"]).prompt).not.toContain("Saved-source lookup:");
  });
  it("keeps link triage off unless the scraper is explicitly opted in and shadow mode is enabled", () => {
    const definition = CAPABILITY_REGISTRY.find((item) => item.id === "link-triage")!;
    expect(definition).toMatchObject({ defaultEnabled: false, tools: ["link_triage_shadow"] });
    vi.stubEnv("PIBOT_LINK_TRIAGE_SHADOW", "0");
    expect(resolveCapabilities({ ...baseContext, agent: { ...baseContext.agent, id: "scraper" } }, [definition], ["link-triage"]).ids).toEqual([]);
    vi.stubEnv("PIBOT_LINK_TRIAGE_SHADOW", "1");
    expect(resolveCapabilities(baseContext, [definition], ["link-triage"]).ids).toEqual([]);
    expect(resolveCapabilities({ ...baseContext, agent: { ...baseContext.agent, id: "scraper" } }, [definition], ["link-triage"]).tools).toContain("link_triage_shadow");
    vi.unstubAllEnvs();
  });
  it("loads only selected capabilities and derives factories, tools and prompt from one definition", () => {
    const def = capability();
    const result = resolveCapabilities(baseContext, [def], ["sample"]);
    expect(result.ids).toEqual(["sample"]);
    expect(result.tools).toEqual(["sample_read", "sample_write"]);
    expect(result.prompt).toContain("sample_read / sample_write");
    expect(result.extensions).toHaveLength(1);
    expect(def.create).toHaveBeenCalledWith(baseContext);
  });

  it("exposes the commitments capability only when the engine is wired and the pilot is on", () => {
    const definition = CAPABILITY_REGISTRY.find((item) => item.id === "commitments");
    expect(definition?.tools).toEqual(["commitment_capture", "commitment_list", "commitment_cancel"]);
    const off = resolveCapabilities({ ...baseContext, commitments: { captureInferred: () => ({ reply: "" }) } } as unknown as CapabilityContext, [definition!]);
    expect(off.ids).toEqual([]); // pilot off → not advertised
    const on = resolveCapabilities(
      { ...baseContext, agent: { id: "a1", dir: "/tmp/a1", manifest: { name: "a1", proactive: { pilot: true } } }, commitments: { captureInferred: () => ({ reply: "" }) } } as unknown as CapabilityContext,
      [definition!]
    );
    expect(on.ids).toEqual(["commitments"]);
    expect(on.tools).toContain("commitment_capture");
  });

  it("does not advertise or allow a selected capability whose runtime dependency is unavailable", () => {
    const result = resolveCapabilities(baseContext, [capability({ available: () => false })], ["sample"]);
    expect(result.ids).toEqual([]);
    expect(result.tools).toEqual([]);
    expect(result.prompt).toBe("");
    expect(result.unavailable).toEqual(["sample"]);
  });

  it("uses the registry's explicit defaults and rejects unknown manifest capability ids", () => {
    const defaultDef = capability({ id: "default-one", defaultEnabled: true });
    const optInDef = capability({ id: "opt-in", defaultEnabled: false });
    expect(resolveCapabilities(baseContext, [defaultDef, optInDef]).ids).toEqual(["default-one"]);
    expect(() => resolveCapabilities(baseContext, [defaultDef], ["typo"])).toThrow(/Unknown capability "typo"/);
  });

  it("keeps the digest verdict opt-in and refuses a thin claim for an unsearched subject", () => {
    const definition = CAPABILITY_REGISTRY.find((item) => item.id === "digest");
    expect(definition).toMatchObject({ defaultEnabled: false, tools: ["digest_verdict", "digest_late_result", "digest_scope_check"] });
    // the prompt is the part a model actually follows: it must forbid thin wording for a missed window
    expect(definition?.prompt).toContain("must never be reported as a thin day");
    expect(definition?.prompt).toContain("digest_late_result");
    expect(definition?.prompt).toContain("digest_scope_check");
    expect(definition?.prompt).toContain("contract");
    expect(resolveCapabilities(baseContext, [definition!]).ids).toEqual([]); // opt-in only
    expect(resolveCapabilities(baseContext, [definition!], ["digest"]).ids).toEqual(["digest"]);
  });

  it("keeps draft review opt-in and requires the owner-question route plus a readable draft", () => {
    const definition = CAPABILITY_REGISTRY.find((item) => item.id === "draft-review");
    expect(definition).toMatchObject({ defaultEnabled: false, tools: ["draft_review"] });
    // the prompt is what a model follows: complete readable body, structural approval, no re-ask loop
    expect(definition?.prompt).toContain("COMPLETE draft text");
    expect(definition?.prompt).toContain("not consent");
    expect(definition?.prompt).toContain("corrected:true");
    expect(definition?.prompt).toContain("typed reply");
    // bd pibot-cida: selection steering — a verdict/publish request on ONE draft must go through
    // draft_review, not a generic ask_user, while ordinary topic/option questions stay on ask_user.
    expect(definition?.prompt).toContain("NOT ask_user");
    expect(definition?.prompt).toContain("verdict");
    expect(definition?.prompt).toContain("Ordinary topic or option questions still use ask_user");
    expect(resolveCapabilities(baseContext, [definition!]).ids).toEqual([]); // opt-in only
    // no ask hook => unavailable
    expect(resolveCapabilities(baseContext, [definition!], ["draft-review"]).ids).toEqual([]);
    const withAsk = resolveCapabilities({ ...baseContext, ask: vi.fn() } as unknown as CapabilityContext, [definition!], ["draft-review"]);
    expect(withAsk.ids).toEqual(["draft-review"]);
    expect(withAsk.tools).toContain("draft_review");
  });

  it("contains every formerly advertised host plugin with its tools and prompt contract", () => {
    const expected = new Map<string, string[]>([
      ["agent-comms", ["agent_message", "agent_ask", "agent_list", "handoff"]],
      ["knowledge", ["knowledge_share", "knowledge_read"]],
      ["vault-file", ["vault_search", "vault_read", "vault_stat", "vault_write", "vault_log_append"]],
      ["exec", ["exec_run", "publication_preflight"]],
      ["attend", ["attend_enqueue", "attend_list", "attend_mark"]],
      ["telegram-responder", ["inbox_pending", "followups_open", "draft_reply"]],
      ["delegate", ["delegate_cli"]],
    ]);
    for (const [id, tools] of expected) {
      const definition = CAPABILITY_REGISTRY.find((item) => item.id === id);
      expect(definition?.tools).toEqual(tools);
      expect(definition?.prompt).toBeTruthy();
      expect(definition?.create).toBeTypeOf("function");
    }
  });

  it("keeps the vault write-authorization contract alongside the append/replacement mechanics", () => {
    const definition = CAPABILITY_REGISTRY.find((item) => item.id === "vault-file");
    const prompt = definition?.prompt ?? "";
    expect(prompt).toContain("Read freely; write only with owner intent or when following an established vault convention");
    expect(prompt).toContain("match the existing note format exactly");
    expect(prompt).toContain("vault_log_append");
    expect(prompt).toContain("vault_stat");
    expect(prompt).toContain("replacement requires replace:true plus the expectedSha256");
    expect(prompt).toContain("A matching hash only proves the file has not changed since you read it; it is not authorization to write");
    expect(prompt).toContain("truncated vault_read has no hash");
  });

  it("keeps speech opt-in and exposes separate generate and send tools only when Telegram speech is available", () => {
    const definition = CAPABILITY_REGISTRY.find((item) => item.id === "speech");
    expect(definition).toMatchObject({ defaultEnabled: false, tools: ["speech_generate", "speech_send"] });
    const context = {
      ...baseContext,
      chat: { transport: "telegram:coach", chatId: "42" },
      speech: { providers: { list: () => [{ id: "local", configured: true }] }, store: {}, send: vi.fn() },
    } as unknown as CapabilityContext;
    const result = resolveCapabilities(context, CAPABILITY_REGISTRY, ["speech"]);
    expect(result.ids).toEqual(["speech"]);
    expect(result.prompt).toContain("explicitly asks");
    expect(result.prompt).toContain("Never use speech from heartbeat");
  });

  it("does not expose speech when no local speech provider is configured", () => {
    const context = {
      ...baseContext,
      chat: { transport: "telegram:coach", chatId: "42" },
      speech: { providers: { list: () => [{ id: "local", configured: false }] }, store: {}, send: vi.fn() },
    } as unknown as CapabilityContext;
    const result = resolveCapabilities(context, CAPABILITY_REGISTRY, ["speech"]);
    expect(result.ids).toEqual([]);
    expect(result.unavailable).toEqual(["speech"]);
  });

  it("loads and advertises the formerly disconnected plugins when explicitly selected and available", () => {
    const ids = ["agent-comms", "knowledge", "attend", "telegram-responder", "delegate"];
    const definitions = CAPABILITY_REGISTRY
      .filter((item) => ids.includes(item.id))
      .map((item) => ({ ...item, available: () => true }));
    const context = {
      ...baseContext,
      comms: { askAgent: vi.fn(), handoffContext: vi.fn(), listAgents: vi.fn(() => []) },
    } as unknown as CapabilityContext;
    const result = resolveCapabilities(context, definitions, ids);
    expect(result.ids).toEqual(ids);
    expect(result.extensions.map((extension) => extension.name)).toEqual([
      "agent-comms", "knowledge", "attend", "tg-responder", "delegate",
    ]);
    expect(result.tools).toEqual(expect.arrayContaining([
      "agent_message", "handoff", "knowledge_share", "attend_enqueue", "draft_reply", "delegate_cli",
    ]));
    for (const tool of ["agent_message", "knowledge_share", "attend_enqueue", "draft_reply", "delegate_cli"]) {
      expect(result.prompt).toContain(tool);
    }
  });
});
