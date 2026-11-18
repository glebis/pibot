import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { childEnv } from "../core/child-env.js";
import { truncate } from "../core/util.js";
import type { MutationConfirm } from "./calendar-plugin.js";

/**
 * Workroom: operate the owner's Workroom vaults through each vault's own installed
 * kit CLI (`.agent-workspace/runtime/workspace_cli.py`): status, health, upkeep,
 * vault connection and static-site publishing.
 *
 * Boundaries:
 * - Only vaults listed in the agent manifest (`workroom.vaults`) are reachable; the
 *   model picks a vault by id, never by path. `--state` is always set by this plugin.
 * - argv only (no shell). Commands must appear in the CLI's own `--schema`; flags must
 *   appear in that command's `--help`, and are passed as `--name=value`.
 * - Reads, previews and local bookkeeping run freely (verified read-only on a vault copy).
 *   Anything that applies writes, touches the network, runs another agent, records a
 *   publication review or acknowledges an uncertain deploy needs owner confirmation.
 *   Unknown commands default to confirmation (fail closed).
 * - secrets-* and remote-* are never available: the owner runs those directly.
 * - Nothing is retried. A confirmed run that times out is reported as an unknown outcome.
 */

export interface WorkroomVault { id: string; root: string; cli: string; state: string }
export type WorkroomExec = (file: string, args: string[], opts: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv }) => Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>;
export type Gate = { kind: "free" } | { kind: "confirm"; reason: string } | { kind: "refused"; reason: string };
export interface FlagSpec { takesValue: boolean; choices?: string[] }

const CLI_REL = path.join(".agent-workspace", "runtime", "workspace_cli.py");
const STATE_REL = path.join(".agent-workspace", "progress.json");
const COMMAND = /^[a-z][a-z0-9-]{1,40}$/;
const FLAG = /^[a-z][a-z0-9-]{0,40}$/;
const OUTPUT_CHARS = 12_000;
const READ_TIMEOUT_MS = 2 * 60_000;
const WRITE_TIMEOUT_MS = 15 * 60_000;

/** Never offered: secrets and remote serving stay with the owner; `guide` starts an interactive server. */
const REFUSED_PREFIXES = ["secrets-", "remote-"];
const REFUSED_COMMANDS = new Set(["guide"]);
/** Flags the plugin owns or that make no sense for an agent. */
const RESERVED_FLAGS = new Set(["state", "help", "h", "json", "schema"]);
/** Flags that turn a command into a write, a network call or another agent's run. */
const GATED_FLAGS: Record<string, string> = {
  apply: "applies the previewed writes to the vault",
  "enable-network": "sends data over the network (for publish-deploy: publishes the reviewed snapshot online)",
  "enable-search": "sends the query to an external search provider",
  "run-agent": "runs another installed agent",
  "agent-command": "runs another installed agent",
  "acknowledge-remote-inspection": "acknowledges that you checked the provider after an uncertain deploy",
};
/** Ran on a copy of a real vault: no file changed, or only local run logs/records (vault-verify, lint, publish-prepare). */
export const FREE_COMMANDS = new Set([
  "show", "questions", "brief", "plan", "vault-plan", "vault-status", "vault-dataview-status", "vault-history", "vault-verify",
  "vault-okf-audit", "research-check", "lint", "learn-list", "upkeep-show", "upkeep-due", "upkeep-history",
  "decision-capabilities", "judge-log", "judge-rubrics", "quarantine-list", "watch-history", "watch-list", "watch-schedule-show",
  "automation-task-list", "automation-task-status", "automation-show", "plugin-list", "plugin-receipts", "folder-watch-list",
  "folder-watch-status", "ingest-list", "ingest-preferences", "claim-list", "claim-escalations", "knowledge-list", "lifecycle-log",
  "research-import-list", "integration-status", "integration-settings", "contract-show", "contract-check", "deep-research-list",
  "deep-research-capabilities", "deep-research-context-list", "requests-list", "requests-due", "conversion-status", "conversion-pages",
  "conversion-setup-status", "publish-status", "publish-prepare", "syllabus-status", "semantic-status", "semantic-settings",
  "requirements", "board-recipes", "editor-state",
]);
/** Without --enable-network, publish-deploy only prints the provider command plan. */
const PLAN_ONLY = new Set(["publish-deploy"]);
const POLICY_COMMANDS = new Set(["lint", "upkeep-run"]);
const SAFE_POLICIES = new Set(["report", "propose"]);

const expandHome = (p: string, home: string) => (p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p);

/** Resolve the manifest's vault list to vaults that really carry an installed Workroom runtime. */
export function resolveVaults(paths: readonly unknown[] | undefined, home = os.homedir()): { vaults: WorkroomVault[]; problems: string[] } {
  const vaults: WorkroomVault[] = [], problems: string[] = [];
  for (const raw of paths ?? []) {
    if (typeof raw !== "string" || !raw.trim()) { problems.push("ignored a non-string vault entry"); continue; }
    const declared = path.resolve(expandHome(raw.trim(), home));
    let root: string;
    try { root = fs.realpathSync(declared); } catch { problems.push(`${raw}: not found`); continue; }
    const cli = path.join(root, CLI_REL), state = path.join(root, STATE_REL);
    if (!fs.existsSync(cli) || !fs.existsSync(state)) { problems.push(`${raw}: no Workroom runtime (${CLI_REL} and ${STATE_REL})`); continue; }
    let id = path.basename(root).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "vault";
    if (vaults.some((v) => v.id === id)) id = `${path.basename(path.dirname(root)).toLowerCase().replace(/[^a-z0-9-]+/g, "-")}-${id}`;
    if (vaults.some((v) => v.root === root || v.id === id)) { problems.push(`${raw}: duplicate`); continue; }
    vaults.push({ id, root, cli, state });
  }
  return { vaults, problems };
}

/** Parse argparse `--help` output into the command's long flags. */
export function parseHelpFlags(help: string): Map<string, FlagSpec> {
  const flags = new Map<string, FlagSpec>();
  const options = help.split(/\n(?:options|optional arguments):\n/)[1] ?? "";
  for (const line of options.split("\n")) {
    const m = /^ {2}(?:-\w, )?--([a-z][a-z0-9-]*)(?:[ =](\{[^}]*\}|[A-Z][A-Z0-9_]*))?/.exec(line);
    if (!m) continue;
    const arg = m[2];
    flags.set(m[1], { takesValue: Boolean(arg), choices: arg?.startsWith("{") ? arg.slice(1, -1).split(",") : undefined });
  }
  return flags;
}

export type FlagInput = Record<string, string | number | boolean>;

/** Validate model-supplied flags against the command's declared flags; returns argv or an error. */
export function buildFlagArgs(flags: FlagInput, declared: Map<string, FlagSpec>): { args: string[] } | { error: string } {
  const args: string[] = [];
  for (const [name, value] of Object.entries(flags)) {
    if (!FLAG.test(name) || RESERVED_FLAGS.has(name)) return { error: `flag --${name.slice(0, 40)} is not allowed` };
    const spec = declared.get(name);
    if (!spec) return { error: `this command has no flag --${name}; call workroom_help for its flags` };
    if (!spec.takesValue) {
      if (value !== true && value !== false) return { error: `--${name} is a switch: pass true or false` };
      if (value) args.push(`--${name}`);
      continue;
    }
    const text = typeof value === "number" && Number.isFinite(value) ? String(value) : typeof value === "string" ? value : null;
    if (text === null || !text.length || text.length > 1000 || /[\x00-\x1f\x7f]/.test(text)) return { error: `--${name} needs a plain one-line value` };
    if (spec.choices && !spec.choices.includes(text)) return { error: `--${name} must be one of ${spec.choices.join(", ")}` };
    args.push(`--${name}=${text}`);
  }
  return { args };
}

/** Decide whether a run is free, needs the owner's confirmation, or is never offered. */
export function classify(command: string, flags: FlagInput, declared: Map<string, FlagSpec>): Gate {
  if (REFUSED_COMMANDS.has(command) || REFUSED_PREFIXES.some((p) => command.startsWith(p))) {
    return { kind: "refused", reason: `${command} is not available to agents; the owner runs it directly` };
  }
  const reasons: string[] = [];
  for (const [name, value] of Object.entries(flags)) {
    if (value === false) continue;
    if (GATED_FLAGS[name]) reasons.push(GATED_FLAGS[name]);
    if (name === "policy" && typeof value === "string" && value.startsWith("apply-")) reasons.push(`applies ${value} fixes to the vault`);
  }
  if (reasons.length) return { kind: "confirm", reason: [...new Set(reasons)].join("; ") };
  if (POLICY_COMMANDS.has(command)) {
    const policy = flags.policy;
    if (command === "lint" && policy === undefined) return { kind: "free" }; // report by default
    return typeof policy === "string" && SAFE_POLICIES.has(policy) ? { kind: "free" } : { kind: "confirm", reason: "may apply fixes under the vault's configured policy" };
  }
  if (FREE_COMMANDS.has(command) || PLAN_ONLY.has(command)) return { kind: "free" };
  if (declared.has("apply")) return { kind: "free" }; // the kit previews until --apply
  if (command === "publish-review") return { kind: "confirm", reason: "records your approval of this exact snapshot for publishing" };
  return { kind: "confirm", reason: "may change the vault or its settings" };
}

const defaultExec: WorkroomExec = (file, args, opts) => new Promise((resolve) => {
  execFile(file, args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    const e = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
    resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), timedOut: Boolean(e?.killed) });
  });
});

/** Keep the head (command echo) and the tail (results) of long NDJSON output. */
function clip(text: string): string {
  if (text.length <= OUTPUT_CHARS) return text;
  return `${text.slice(0, 2000)}\n… (${text.length - OUTPUT_CHARS} characters omitted) …\n${text.slice(-(OUTPUT_CHARS - 2000))}`;
}

const reply = (text: string, details: Record<string, unknown> = {}) => ({ content: [{ type: "text" as const, text }], details });

export interface WorkroomPluginOptions {
  vaults: readonly unknown[] | undefined;
  confirm?: MutationConfirm;
  exec?: WorkroomExec;
  python?: string;
  envPassthrough?: readonly string[];
  home?: string;
}

export function workroomPlugin(opts: WorkroomPluginOptions): InlineExtension {
  const exec = opts.exec ?? defaultExec;
  const python = opts.python ?? "python3";
  const env = childEnv({ passthrough: opts.envPassthrough });
  const helpCache = new Map<string, Map<string, FlagSpec>>();
  const commandCache = new Map<string, Set<string>>();
  const vaultsNow = () => resolveVaults(opts.vaults, opts.home);
  const findVault = (id: string) => vaultsNow().vaults.find((v) => v.id === id);
  const cacheKey = (v: WorkroomVault, extra: string) => { let m = 0; try { m = fs.statSync(v.cli).mtimeMs; } catch {} return `${v.cli}:${m}:${extra}`; };

  async function commandsOf(v: WorkroomVault): Promise<Set<string> | string> {
    const key = cacheKey(v, "schema");
    const hit = commandCache.get(key); if (hit) return hit;
    const r = await exec(python, [v.cli, "--schema"], { cwd: v.root, timeoutMs: 30_000, env });
    try {
      const list = (JSON.parse(r.stdout) as { commands?: unknown }).commands;
      if (!Array.isArray(list)) throw new Error("no commands");
      const set = new Set(list.filter((c): c is string => typeof c === "string" && COMMAND.test(c)));
      commandCache.set(key, set); return set;
    } catch { return `could not read the Workroom CLI schema (exit ${r.code}): ${truncate(r.stderr || r.stdout, 300)}`; }
  }
  async function flagsOf(v: WorkroomVault, command: string): Promise<Map<string, FlagSpec>> {
    const key = cacheKey(v, command);
    const hit = helpCache.get(key); if (hit) return hit;
    const r = await exec(python, [v.cli, command, "--help"], { cwd: v.root, timeoutMs: 30_000, env });
    const flags = parseHelpFlags(r.stdout);
    helpCache.set(key, flags); return flags;
  }
  const unknownVault = (id: string) => reply(`No Workroom vault "${truncate(id, 60)}". Available: ${vaultsNow().vaults.map((v) => v.id).join(", ") || "(none configured)"}.`);

  return {
    name: "workroom",
    factory: (pi) => {
      pi.registerTool({
        name: "workroom_vaults",
        label: "Workroom vaults",
        description: "List the Workroom vaults you may operate (id and folder). Use the id with workroom_help and workroom_run.",
        parameters: Type.Object({}),
        async execute() {
          const { vaults, problems } = vaultsNow();
          const lines = vaults.map((v) => `- ${v.id}: ${v.root}`);
          if (!lines.length) lines.push("No Workroom vaults are configured for this agent (agent.json → workroom.vaults).");
          if (problems.length) lines.push(`Skipped: ${problems.join("; ")}`);
          return reply(lines.join("\n"), { vaults: vaults.map((v) => v.id) });
        },
      });
      pi.registerTool({
        name: "workroom_help",
        label: "Workroom help",
        description: "Without command: list the vault's Workroom CLI commands, marked free or needing the owner's approval. With command: its flags and what approval it needs. Call this before using an unfamiliar command.",
        parameters: Type.Object({
          vault: Type.String({ description: "Vault id from workroom_vaults" }),
          command: Type.Optional(Type.String({ description: "A Workroom CLI command, e.g. publish-prepare" })),
        }),
        async execute(_id, params) {
          const v = findVault(params.vault); if (!v) return unknownVault(params.vault);
          const commands = await commandsOf(v); if (typeof commands === "string") return reply(commands);
          if (!params.command) {
            const groups: Record<Gate["kind"], string[]> = { free: [], confirm: [], refused: [] };
            for (const c of commands) groups[classify(c, {}, new Map()).kind].push(c);
            return reply(`Free (reads, previews, local records): ${groups.free.join(", ")}\n\nNeed the owner's approval (unless the command previews by default; check its help): ${groups.confirm.join(", ")}\n\nNot available (owner only): ${groups.refused.join(", ")}\n\nFlags that always need approval: ${Object.keys(GATED_FLAGS).map((f) => `--${f}`).join(", ")}, --policy apply-*.`);
          }
          if (!commands.has(params.command)) return reply(`"${truncate(params.command, 40)}" is not a command of this vault's Workroom CLI.`);
          const flags = await flagsOf(v, params.command);
          const gate = classify(params.command, {}, flags);
          const list = [...flags].filter(([n]) => !RESERVED_FLAGS.has(n)).map(([n, s]) => `--${n}${s.takesValue ? (s.choices ? ` {${s.choices.join(",")}}` : " VALUE") : " (switch)"}${GATED_FLAGS[n] ? " — needs approval" : ""}`);
          return reply(`${params.command}: ${gate.kind === "free" ? "runs freely" : gate.kind === "confirm" ? `needs approval (${gate.reason})` : gate.reason}.\nFlags: ${list.join("; ") || "(none)"}`);
        },
      });
      pi.registerTool({
        name: "workroom_run",
        label: "Workroom",
        description: "Run one Workroom CLI command on a vault (JSON output). Reads, previews and publish-prepare run at once. Applying writes (--apply, --policy apply-*), publishing online (publish-deploy --enable-network), recording a snapshot review (publish-review), external search, running another agent, or acknowledging an uncertain deploy ask the owner first. Publishing is always: publish-prepare → owner inspects the local site → publish-review with the exact id and digest → publish-deploy --enable-network. Never rerun a deploy whose outcome is unknown.",
        parameters: Type.Object({
          vault: Type.String({ description: "Vault id from workroom_vaults" }),
          command: Type.String({ description: "Workroom CLI command, e.g. vault-status, publish-prepare" }),
          flags: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]), { description: 'Flags without dashes, e.g. {"id": "…", "enable-network": true}. --state and --json are set for you.' })),
        }),
        async execute(_id, params) {
          const v = findVault(params.vault); if (!v) return unknownVault(params.vault);
          const command = params.command;
          if (!COMMAND.test(command)) return reply("Invalid command name.");
          const commands = await commandsOf(v); if (typeof commands === "string") return reply(commands);
          if (!commands.has(command)) return reply(`"${command}" is not a command of this vault's Workroom CLI; call workroom_help.`);
          const flags = (params.flags ?? {}) as FlagInput;
          const declared = await flagsOf(v, command);
          const gate = classify(command, flags, declared);
          if (gate.kind === "refused") return reply(`Refused: ${gate.reason}.`);
          const built = buildFlagArgs(flags, declared);
          if ("error" in built) return reply(`Refused: ${built.error}. Nothing was run.`);
          const shown = [command, ...built.args].join(" ");
          if (gate.kind === "confirm") {
            const ok = opts.confirm ? await opts.confirm(`Workroom · ${v.id}: run \`${truncate(shown, 300)}\`? It ${gate.reason}.`) : false;
            if (!ok) return reply(`Cancelled: the owner did not approve \`${truncate(shown, 200)}\`. Nothing was run.`, { approved: false });
          }
          const r = await exec(python, [v.cli, command, ...built.args, `--state=${v.state}`, "--json"], { cwd: v.root, timeoutMs: gate.kind === "confirm" ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS, env });
          if (r.timedOut) {
            return reply(gate.kind === "confirm"
              ? `Outcome unknown: \`${truncate(shown, 200)}\` timed out and was stopped; it may have partly run. Do not rerun it. Check vault-status or publish-status and tell the owner.`
              : `\`${truncate(shown, 200)}\` timed out; nothing was changed by a read.`, { outcomeUnknown: gate.kind === "confirm" });
          }
          const body = clip([r.stdout.trim(), r.stderr.trim() && `stderr:\n${truncate(r.stderr.trim(), 2000)}`].filter(Boolean).join("\n"));
          return reply(`${r.code === 0 ? "OK" : `Exit ${r.code}`} · ${v.id}: ${truncate(shown, 200)}\n${body}`, { exitCode: r.code, approved: gate.kind === "confirm" ? true : undefined });
        },
      });
    },
  };
}
