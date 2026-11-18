import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { buildFlagArgs, classify, parseHelpFlags, resolveVaults, workroomPlugin, type WorkroomExec } from "./workroom-plugin.js";

type Tool = ToolDefinition & { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }> };
const factoryOf = (ext: InlineExtension) => (typeof ext === "function" ? ext : ext.factory) as (pi: ExtensionAPI) => void;
function tools(ext: InlineExtension): Map<string, Tool> {
  const map = new Map<string, Tool>();
  factoryOf(ext)({ registerTool: (t: ToolDefinition) => map.set(t.name, t as Tool), registerCommand: vi.fn(), on: vi.fn() } as unknown as ExtensionAPI);
  return map;
}

// Real argparse output shapes from the Workroom kit CLI.
const HELP: Record<string, string> = {
  "vault-status": "usage: x\n\noptions:\n  -h, --help     show this help message and exit\n  --state STATE  Explicit local state file\n",
  "vault-connect": "usage: x\n\noptions:\n  -h, --help            show this help message and exit\n  --state STATE         Explicit local state file\n  --expected-revision EXPECTED_REVISION\n  --apply               Explicitly apply the previewed local writes\n",
  lint: "usage: x\n\noptions:\n  -h, --help            show this help message and exit\n  --state STATE         Explicit local state file\n  --policy {report,propose,apply-managed,apply-scoped}\n                        Structural Health; report by default\n",
  "upkeep-run": "usage: x\n\noptions:\n  -h, --help            show this help message and exit\n  --routine {refresh,health,digest}\n  --policy {report,propose,apply-managed,apply-scoped}\n",
  "publish-review": "usage: x\n\noptions:\n  -h, --help       show this help message and exit\n  --state STATE    Explicit local state file\n  --id ID          Prepared publication snapshot ID\n  --digest DIGEST  Exact digest of the snapshot you reviewed\n",
  "publish-deploy": "usage: x\n\noptions:\n  -h, --help        show this help message and exit\n  --state STATE     Explicit local state file\n  --enable-network  Explicitly allow tool/model download or reviewed\n  --id ID           Prepared publication snapshot ID\n",
  "publish-prepare": "usage: x\n\noptions:\n  -h, --help     show this help message and exit\n  --state STATE  Explicit local state file\n",
  "secrets-list": "usage: x\n\noptions:\n  -h, --help     show this help message and exit\n",
  "editor-save": "usage: x\n\noptions:\n  -h, --help     show this help message and exit\n  --path PATH    Note path\n",
};
const COMMANDS = Object.keys(HELP);

let home: string;
function makeVault(name: string): string {
  const root = path.join(home, "Brains", name);
  fs.mkdirSync(path.join(root, ".agent-workspace", "runtime"), { recursive: true });
  fs.writeFileSync(path.join(root, ".agent-workspace", "runtime", "workspace_cli.py"), "# fake");
  fs.writeFileSync(path.join(root, ".agent-workspace", "progress.json"), "{}");
  return root;
}
function fakeCli(result: Partial<{ stdout: string; timedOut: boolean; code: number }> = {}) {
  const runs: string[][] = [];
  const exec: WorkroomExec = async (_file, args) => {
    if (args[1] === "--schema") return { code: 0, stdout: JSON.stringify({ commands: COMMANDS }), stderr: "", timedOut: false };
    if (args[2] === "--help") return { code: 0, stdout: HELP[args[1]] ?? "", stderr: "", timedOut: false };
    runs.push(args.slice(1));
    return { code: result.code ?? 0, stdout: result.stdout ?? '{"event":"result","ok":true}', stderr: "", timedOut: result.timedOut ?? false };
  };
  return { exec, runs };
}

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "workroom-")); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe("vault list", () => {
  it("keeps only folders with an installed Workroom runtime, by id", () => {
    makeVault("dwelly-workroom");
    fs.mkdirSync(path.join(home, "Brains", "plain"), { recursive: true });
    const { vaults, problems } = resolveVaults(["~/Brains/dwelly-workroom", "~/Brains/plain", "~/missing", 42], home);
    expect(vaults.map((v) => v.id)).toEqual(["dwelly-workroom"]);
    expect(vaults[0].state.endsWith(path.join(".agent-workspace", "progress.json"))).toBe(true);
    expect(problems).toHaveLength(3);
  });
});

describe("gating", () => {
  const flags = (c: string) => parseHelpFlags(HELP[c]);
  it("parses argparse flags, switches and choices", () => {
    const lint = flags("lint");
    expect(lint.get("policy")).toEqual({ takesValue: true, choices: ["report", "propose", "apply-managed", "apply-scoped"] });
    expect(flags("vault-connect").get("apply")).toEqual({ takesValue: false, choices: undefined });
    expect(flags("publish-review").get("digest")?.takesValue).toBe(true);
  });
  it("reads and previews are free; writes, network and reviews need approval; secrets are refused", () => {
    expect(classify("vault-status", {}, flags("vault-status")).kind).toBe("free");
    expect(classify("vault-connect", {}, flags("vault-connect")).kind).toBe("free");
    expect(classify("vault-connect", { apply: true }, flags("vault-connect")).kind).toBe("confirm");
    expect(classify("lint", {}, flags("lint")).kind).toBe("free");
    expect(classify("lint", { policy: "apply-managed" }, flags("lint")).kind).toBe("confirm");
    expect(classify("upkeep-run", {}, flags("upkeep-run")).kind).toBe("confirm");
    expect(classify("upkeep-run", { policy: "report" }, flags("upkeep-run")).kind).toBe("free");
    expect(classify("publish-prepare", {}, flags("publish-prepare")).kind).toBe("free");
    expect(classify("publish-review", { id: "s1", digest: "d" }, flags("publish-review")).kind).toBe("confirm");
    expect(classify("publish-deploy", { id: "s1" }, flags("publish-deploy")).kind).toBe("free");
    expect(classify("publish-deploy", { id: "s1", "enable-network": true }, flags("publish-deploy")).kind).toBe("confirm");
    expect(classify("editor-save", {}, flags("editor-save")).kind).toBe("confirm");
    expect(classify("secrets-list", {}, flags("secrets-list")).kind).toBe("refused");
    expect(classify("remote-serve", {}, new Map()).kind).toBe("refused");
  });
  it("only declared flags pass, as --name=value, and --state stays the plugin's", () => {
    expect(buildFlagArgs({ id: "-rf", digest: "abc" }, flags("publish-review"))).toEqual({ args: ["--id=-rf", "--digest=abc"] });
    expect(buildFlagArgs({ state: "/etc/x" }, flags("publish-review"))).toHaveProperty("error");
    expect(buildFlagArgs({ unknown: "x" }, flags("publish-review"))).toHaveProperty("error");
    expect(buildFlagArgs({ policy: "rm" }, flags("lint"))).toHaveProperty("error");
    expect(buildFlagArgs({ id: "a\nb" }, flags("publish-review"))).toHaveProperty("error");
    expect(buildFlagArgs({ apply: "yes" }, flags("vault-connect"))).toHaveProperty("error");
  });
});

describe("workroom_run", () => {
  it("runs a free read with the vault's own state and JSON, without asking", async () => {
    const root = makeVault("dwelly-workroom");
    const cli = fakeCli(); const confirm = vi.fn();
    const t = tools(workroomPlugin({ vaults: [root], exec: cli.exec, confirm, home }));
    const r = await t.get("workroom_run")!.execute("1", { vault: "dwelly-workroom", command: "vault-status" });
    expect(r.content[0].text).toMatch(/^OK · dwelly-workroom: vault-status/);
    expect(cli.runs).toEqual([["vault-status", `--state=${fs.realpathSync(root)}/.agent-workspace/progress.json`, "--json"]]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("asks before publishing online and runs nothing when the owner declines", async () => {
    const root = makeVault("dwelly-workroom");
    const cli = fakeCli(); const confirm = vi.fn(async () => false);
    const t = tools(workroomPlugin({ vaults: [root], exec: cli.exec, confirm, home }));
    const r = await t.get("workroom_run")!.execute("1", { vault: "dwelly-workroom", command: "publish-deploy", flags: { id: "snap-1", "enable-network": true } });
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/dwelly-workroom: run `publish-deploy --id=snap-1 --enable-network`\? It sends data over the network/));
    expect(r.content[0].text).toMatch(/Cancelled/);
    expect(cli.runs).toHaveLength(0);
  });

  it("an approved run that times out is an unknown outcome, never retried", async () => {
    const root = makeVault("dwelly-workroom");
    const cli = fakeCli({ timedOut: true, code: 1 });
    const t = tools(workroomPlugin({ vaults: [root], exec: cli.exec, confirm: async () => true, home }));
    const r = await t.get("workroom_run")!.execute("1", { vault: "dwelly-workroom", command: "publish-deploy", flags: { id: "snap-1", "enable-network": true } });
    expect(r.content[0].text).toMatch(/Outcome unknown.*Do not rerun/);
    expect(r.details.outcomeUnknown).toBe(true);
    expect(cli.runs).toHaveLength(1);
  });

  it("without a confirm channel, gated runs are cancelled; unlisted vaults and commands are refused", async () => {
    const root = makeVault("dwelly-workroom"); makeVault("other");
    const cli = fakeCli();
    const t = tools(workroomPlugin({ vaults: [root], exec: cli.exec, home }));
    const run = t.get("workroom_run")!;
    expect((await run.execute("1", { vault: "dwelly-workroom", command: "vault-connect", flags: { apply: true } })).content[0].text).toMatch(/Cancelled/);
    expect((await run.execute("1", { vault: "other", command: "vault-status" })).content[0].text).toMatch(/No Workroom vault "other"/);
    expect((await run.execute("1", { vault: "dwelly-workroom", command: "rm-everything" })).content[0].text).toMatch(/not a command/);
    expect((await run.execute("1", { vault: "dwelly-workroom", command: "secrets-list" })).content[0].text).toMatch(/Refused/);
    expect(cli.runs).toHaveLength(0);
  });

  it("help lists commands by approval and a command's flags", async () => {
    const root = makeVault("dwelly-workroom");
    const t = tools(workroomPlugin({ vaults: [root], exec: fakeCli().exec, home }));
    const help = t.get("workroom_help")!;
    const all = (await help.execute("1", { vault: "dwelly-workroom" })).content[0].text;
    expect(all).toMatch(/Free .*vault-status/);
    expect(all).toMatch(/Not available \(owner only\): secrets-list/);
    const deploy = (await help.execute("1", { vault: "dwelly-workroom", command: "publish-deploy" })).content[0].text;
    expect(deploy).toMatch(/--enable-network \(switch\) — needs approval/);
    expect(deploy).not.toMatch(/--state/);
  });
});
