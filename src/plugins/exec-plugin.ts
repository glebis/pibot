import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { promisify } from "node:util";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { childEnv } from "../core/child-env.js";
import { publicationPreflight, type UploadCapability } from "../core/publication-preflight.js";
import { classifyGroqPartsFailure, classifyKeySetupInvocation, formatProviderDiagnostic } from "../core/provider-diagnostics.js";
import { truncate } from "../core/util.js";
import { execRefusalReceipt, appendExecTrace, searchExecTrace, readExecArtifactExtract, ARTIFACT_MAX_PAGE_BYTES, ARTIFACT_PAGE_BYTES, type ExecTraceInput } from "./exec-trace.js";

const execFileAsync = promisify(execFile);
const GROQ_PARTS_SCRIPT = path.join(os.homedir(), ".agents/skills/groq-parts/scripts/groq_parts.py");

export const EXEC_TIMEOUT_MS = 600_000;
export const EXEC_MAX_OUTPUT = 64_000;

/** One allowed flag for an entry that uses strict flag allowlisting. */
export interface ExecAllowFlag {
  /** exact flag as written, e.g. "--skip-download" or "-f". Short flags never take an attached value or get combined. */
  flag: string;
  /** flag consumes a value (either `--flag value` or, for long flags, `--flag=value`) */
  takesValue?: boolean;
  /** value must fully match this (REQUIRED for value-taking flags; a value-taking flag without it is refused) */
  valueRe?: RegExp;
}

/** Result of an entry-specific validator: refuse with an error, or run with (possibly rewritten) args. */
export type ExecValidateResult = { error: string } | { args: string[] };

/** One allowlist entry: a pinned binary plus optional argument constraints. */
export interface ExecAllowEntry {
  /** command name as the agent would write it (resolved via PATH at call time) */
  bin: string;
  /** Host-selected contained-media upload policy; absent for default agents. */
  uploadMediaRoots?: readonly string[];
  /** if set: argv[1..] must START with exactly these literal args (after tilde expansion) */
  pin?: string[];
  /** arg patterns refused for this entry (defense in depth; prefer allowFlags) */
  denyArgRe?: RegExp[];
  /** if set: the first non-pin argument that looks like a file path must resolve under this dir */
  requireScriptUnder?: string;
  /** if set: remaining args after the pin must be EXACTLY ONE https URL starting with one of these prefixes */
  urlsUnder?: string[];
  /**
   * STRICT mode. If set, every arg after the pin must be an allowed flag, the value of a value-taking
   * allowed flag (validated by valueRe), or a positional matching allowPositionalRe. Anything else is refused.
   */
  allowFlags?: ExecAllowFlag[];
  /** positionals (non-dash args) must match this; with allowFlags set and this unset, NO positionals are allowed */
  allowPositionalRe?: RegExp;
  /** number of positionals required (default: min 0, max unlimited) */
  positionals?: { min?: number; max?: number };
  /** custom validator run on the args after the pin; may rewrite them (e.g. canonicalize a script path) */
  validate?: (rest: string[], deps: ExecPluginDeps) => ExecValidateResult;
}

const SAFE_VALUE = /^[A-Za-z0-9,._*-]+$/;
const YT_FORMAT = /^[A-Za-z0-9+,\/\[\]=!*^.:()_@-]+$/;
const YT_PRINT = /^[A-Za-z0-9_%().:|,\s-]+$/; // "|" allowed: plain separator data in --print templates ("A | B")
/** yt-dlp `-o [TYPES:]TEMPLATE` type prefixes (subtitle:, infojson:, pl_thumbnail:, …) — the template after them may be absolute. */
const YT_TYPE_PREFIX = /^[a-z_]+:/i;
/** Workspace dirs whose contents another tool trusts as code: osascript runs scripts/, the daemon loads extensions/. */
const YT_PROTECTED_DIRS = new Set(["scripts", "extensions", "skills"]);
/** Static shape gate for -o/--output values (full path policy is enforced per-agent in validateYtDlp). */
const YT_TEMPLATE_SHAPE = (v: string): boolean => v.length > 0 && !v.includes("\0") && !v.startsWith("-");

/** realpath the deepest existing ancestor of `p` and rejoin the (possibly nonexistent) tail — symlink-safe canonicalization. */
function canonicalize(p: string): string | null {
  let probe = path.resolve(p);
  let tail = "";
  for (;;) {
    try {
      return tail ? path.join(fs.realpathSync(probe), tail) : fs.realpathSync(probe);
    } catch {
      /* does not exist (yet) — climb to the nearest existing ancestor */
    }
    tail = path.join(path.basename(probe), tail);
    const parent = path.dirname(probe);
    if (parent === probe) return null;
    probe = parent;
  }
}

/**
 * yt-dlp -o/--output: the resolved path must land under the agent's workspace or agent dir
 * (canonical, symlinks followed — the intended "download into my working dir" use). No type
 * prefixes (subtitle:, … — their template may be absolute), nothing into dirs trusted as code
 * (scripts/, extensions/, skills/).
 */
function ytOutputOk(v: string, deps: ExecPluginDeps): boolean {
  if (!YT_TEMPLATE_SHAPE(v)) return false;
  if (YT_TYPE_PREFIX.test(v)) return false;
  const resolved = canonicalize(path.resolve(deps.workspace, resolveTilde(v)));
  if (!resolved) return false;
  const roots = [deps.workspace, deps.agentDir].map((r) => {
    try {
      return fs.realpathSync(path.resolve(r));
    } catch {
      return path.resolve(r);
    }
  });
  const root = roots.find((r) => resolved === r || resolved.startsWith(r + path.sep));
  if (!root) return false;
  const first = path.relative(root, resolved).split(path.sep)[0] ?? "";
  return !YT_PROTECTED_DIRS.has(first.toLowerCase());
}

/** Split a `--flag=value` / `--flag value` pair; returns [value, index-of-value] or undefined when absent. */
function flagValue(rest: string[], flag: string, i: number): { value: string; next: number } | undefined {
  const arg = rest[i];
  const eq = arg.startsWith(`${flag}=`) ? flag.length : -1;
  if (eq > 0) return { value: arg.slice(eq + 1), next: i };
  if (arg === flag && i + 1 < rest.length) return { value: rest[i + 1], next: i + 1 };
  return undefined;
}

/**
 * yt-dlp path policy: -o/--output must land in the agent's own dirs (see ytOutputOk), and a
 * --cookies file must too. Cookie-file rules (owner-approved 2026-11-23):
 * - a cookie jar is a credential the agent then HOLDS, so it may only be a file the owner placed
 *   in the agent's own tree; and
 * - `--cookies` + `--cookies-from-browser` in one argv are refused. yt-dlp writes the loaded jar
 *   back to `--cookies` on exit, which would turn "yt-dlp reads the browser session internally"
 *   into "the agent gets a plaintext dump of the browser session it can read, copy or upload".
 */
function validateYtDlp(rest: string[], deps: ExecPluginDeps): ExecValidateResult {
  let cookieFile: string | undefined;
  let fromBrowser = false;
  for (let i = 0; i < rest.length; i++) {
    const out = flagValue(rest, "--output", i) ?? (rest[i] === "-o" && i + 1 < rest.length ? { value: rest[i + 1], next: i + 1 } : undefined);
    if (out && !ytOutputOk(out.value, deps)) {
      return { error: "refused: yt-dlp -o/--output must write under the agent's workspace or agent dir (no type prefixes, not into scripts/extensions/skills) — this value is not allowed" };
    }
    const jar = flagValue(rest, "--cookies", i);
    if (jar) {
      if (!ytCookieFileOk(jar.value, deps)) {
        return { error: "refused: yt-dlp --cookies must name a cookie file under the agent's workspace or agent dir (owner-placed) — this value is not allowed" };
      }
      cookieFile = jar.value;
    }
    if (flagValue(rest, "--cookies-from-browser", i)) fromBrowser = true;
  }
  if (cookieFile !== undefined && fromBrowser) {
    return { error: "refused: --cookies together with --cookies-from-browser is not allowed — yt-dlp saves the browser's jar into that file, so the agent would hold the browser session as plaintext. Use one or the other" };
  }
  return { args: rest };
}

/** --cookies path policy: existing regular file inside the agent's workspace or agent dir (no scripts/extensions/skills). */
function ytCookieFileOk(v: string, deps: ExecPluginDeps): boolean {
  if (!YT_TEMPLATE_SHAPE(v)) return false;
  // yt-dlp reads (and may rewrite) this file: require it to exist as a real file, not a device/FIFO/symlink out of the tree.
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(deps.workspace, resolveTilde(v)));
    if (!fs.statSync(real).isFile()) return false;
  } catch {
    // Not created yet: still bound the PATH so a later write stays inside the agent's tree.
    real = canonicalize(path.resolve(deps.workspace, resolveTilde(v))) ?? "";
  }
  const roots = [deps.workspace, deps.agentDir].map((r) => {
    try {
      return fs.realpathSync(path.resolve(r));
    } catch {
      return path.resolve(r);
    }
  });
  const root = roots.find((r) => real === r || real.startsWith(r + path.sep));
  if (!root) return false;
  const first = path.relative(root, real).split(path.sep)[0] ?? "";
  return !YT_PROTECTED_DIRS.has(first.toLowerCase());
}
const GH_JQ = /^[A-Za-z0-9_.\[\]-]+$/;
const GH_ENDPOINT = /^repos\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._\/-]*)?(\?[A-Za-z0-9=&_.-]*)?$/;
const GH_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Build a RegExp-like valueRe from a predicate (keeps ExecAllowFlag declarative). */
function predicateRe(fn: (v: string) => boolean): RegExp {
  return { test: (v: string) => fn(v) } as unknown as RegExp;
}

/**
 * osascript: argv[1] must be a script FILE under <agentDir>/scripts (realpath-resolved, must exist, regular file).
 * No flags are accepted before it, so -e (inline script), -i, -l (language switch, e.g. JavaScript) are all refused.
 * Args after the script path are passed to the script as its argv. The path is rewritten to the realpath so the
 * checked file is the one executed.
 * NOTE: this is only safe if the agent CANNOT write into <agentDir>/scripts with its own tools (write/edit/exec).
 * That is verified separately by the lead; scripts there can run arbitrary `do shell script`.
 */
function validateOsascript(rest: string[], deps: ExecPluginDeps): ExecValidateResult {
  if (rest.length === 0) return { error: "refused: osascript requires a script file under the agent's scripts/ dir as its first argument" };
  const first = rest[0];
  if (first.startsWith("-")) return { error: "refused: osascript flags (-e, -i, -l, ...) are not allowed — pass a script file from scripts/ first" };
  let scriptsDir: string;
  let real: string;
  try {
    scriptsDir = fs.realpathSync(path.join(path.resolve(deps.agentDir), "scripts"));
    real = fs.realpathSync(resolveTilde(first));
    if (!fs.statSync(real).isFile()) return { error: "refused: osascript script must be a regular file" };
  } catch {
    return { error: "refused: osascript script must exist under the agent's scripts/ dir" };
  }
  if (!real.startsWith(scriptsDir + path.sep)) return { error: `refused: osascript script must live under ${scriptsDir}` };
  return { args: [real, ...rest.slice(1)] };
}

/**
 * Groq key intake is owner-initiated only (bd pibot-hn90). The script's default path opens
 * an OS dialog and validates the pasted key over the network; in an unattended background
 * turn that is an interactive wait, not a health check. Refuse every invocation through
 * this validator with a setup-vs-auth diagnostic, so the agent cannot conclude from the
 * refusal that the key is invalid. Owners keep the manual workflow by running the skill
 * script directly in a terminal — outside unattended exec.
 */
export function validateGroqKeySetup(rest: string[], deps: ExecPluginDeps): ExecValidateResult {
  const category = classifyKeySetupInvocation(rest);
  const detail =
    category === "noninteractive-probe-refused"
      ? "the status probe is not exposed through unattended exec; its absence is not an authentication verdict."
      : "interactive setup intake runs only in an owner-initiated terminal session using the skill script directly; it is not available through unattended exec. This refusal is setup routing, not an authentication result: the key is NOT thereby shown to be invalid, so do not request a replacement.";
  return {
    error: `refused: ${formatProviderDiagnostic({
      service: "groq-key-setup",
      executor: path.basename(deps.agentDir) || "unknown",
      source: "unknown",
      category,
      detail,
    })}`,
  };
}

/**
 * agent-browser drives ONLY the dedicated browser-mate posting profile: the entry pins `--cdp 9240`
 * as a required prefix, so no other port/browser (and nothing agent-browser could launch itself) is
 * reachable. The validator curates a posting-loop command set with tiny shape rules; anything that
 * runs page JS (eval), touches files or browser state (upload, download, cookies, storage, state,
 * auth, set, network, headers), runs AI/batch wrappers or whole-invocation wrappers (chat, batch),
 * records, streams, installs, upgrades or binds a dashboard port is absent from the table and
 * refused. Unknown --flags are refused outright (launch-flag smuggling); the snapshot flags (-i/-u/-c/-d/-s) plus --session/--json
 * are the only ones. Text arguments are free prose (tweet copy may start with "-"); screenshot target
 * paths must stay inside the agent's workspace or agent dir, canonicalized and symlink-checked like
 * the other path policies. The owner signs into the profile once; agents never attempt login.
 */
const AB_SESSION_RE = /^[A-Za-z0-9._-]{1,32}$/;
const AB_INT_RE = /^\d{1,5}$/;
const AB_SELECTOR_RE = /^(?!-)[\s\S]{1,300}$/;
const AB_URL_RE = /^https:\/\/[A-Za-z0-9._~:-]+(\/[\S]{0,2000})?$/;
const AB_ATTR_RE = /^[A-Za-z0-9:_-]{1,40}$/;
const AB_ARG_MAX = 4000;
const AB_ARGS_MAX = 12;

type AbShape = { min: number; max: number; check?: (pos: string[]) => string | undefined };

const AB_SUBCOMMANDS: Record<string, AbShape> = {
  open: { min: 1, max: 1, check: (p) => (AB_URL_RE.test(p[0]) ? undefined : "URL must be an https:// link") },
  back: { min: 0, max: 0 },
  forward: { min: 0, max: 0 },
  reload: { min: 0, max: 0 },
  click: { min: 1, max: 1 },
  dblclick: { min: 1, max: 1 },
  hover: { min: 1, max: 1 },
  focus: { min: 1, max: 1 },
  scrollintoview: { min: 1, max: 1 },
  check: { min: 1, max: 1 },
  uncheck: { min: 1, max: 1 },
  press: { min: 1, max: 1 },
  type: { min: 2, max: 2 },
  fill: { min: 2, max: 2 },
  select: { min: 2, max: 8 },
  scroll: {
    min: 1,
    max: 2,
    check: (p) =>
      !AB_SCROLLOK(p[0])
        ? "direction must be up/down/left/right"
        : p[1] !== undefined && !AB_INT_RE.test(p[1])
          ? "scroll amount must be an integer"
          : undefined,
  },
  keyboard: { min: 2, max: 2, check: (p) => (AB_KEYS.has(p[0]) ? undefined : "subcommand must be type or inserttext") },
  snapshot: { min: 0, max: 0 },
  screenshot: { min: 0, max: 1 },
  get: {
    min: 1,
    max: 2,
    check: (p) =>
      !AB_GETS.has(p[0]) || (p[0] === "attr" && (p[1] === undefined || !AB_ATTR_RE.test(p[1])))
        ? "first word must be text/html/value/title/url/count/box/attr (attr takes an attribute name)"
        : undefined,
  },
  is: { min: 2, max: 2, check: (p) => (AB_IS.has(p[0]) ? undefined : "first word must be visible/enabled/checked") },
  wait: { min: 1, max: 1, check: (p) => (AB_INT_RE.test(p[0]) || AB_SELECTOR_RE.test(p[0]) ? undefined : "wait takes milliseconds or a selector") },
  tab: {
    min: 1,
    max: 2,
    // tab close is excluded on purpose: closing the compose tab mid-post is a state reset
    check: (p) =>
      p[0] === "list" || /^\d+$/.test(p[0])
        ? undefined
        : p[0] === "new" && AB_URL_RE.test(p[1] ?? "")
          ? undefined
          : "tab accepts list, a tab number, or new plus an https:// URL",
  },
};
const AB_SCROLLOK = (v: string) => v === "up" || v === "down" || v === "left" || v === "right";
const AB_KEYS = new Set(["type", "inserttext"]);
const AB_GETS = new Set(["text", "html", "value", "title", "url", "count", "box", "attr"]);
const AB_IS = new Set(["visible", "enabled", "checked"]);

/** screenshot path policy, same roots and protection as yt-dlp output paths. */
function abScreenshotPathOk(v: string, deps: ExecPluginDeps): boolean {
  if (v.includes("\u0000")) return false;
  const resolved = canonicalize(path.resolve(deps.workspace, resolveTilde(v)));
  if (!resolved) return false;
  const roots = [deps.workspace, deps.agentDir].map((r) => {
    try {
      return fs.realpathSync(path.resolve(r));
    } catch {
      return path.resolve(r);
    }
  });
  const root = roots.find((r) => resolved === r || resolved.startsWith(r + path.sep));
  if (!root) return false;
  const first = path.relative(root, resolved).split(path.sep)[0] ?? "";
  return !YT_PROTECTED_DIRS.has(first.toLowerCase());
}

function validateAgentBrowser(rest: string[], deps: ExecPluginDeps): ExecValidateResult {
  if (rest.length === 0) return { error: "refused: agent-browser expects a subcommand after --cdp <port>" };
  if (rest.length > AB_ARGS_MAX) return { error: "refused: agent-browser call has too many arguments" };
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    // the ONLY flags this entry accepts; --session/-d/-s take a value, everything else is bare
    if (a === "--session" || a === "--json" || a === "-i" || a === "-u" || a === "-c" || a === "-d" || a === "-s") {
      if (a === "--session" || a === "-d" || a === "-s") {
        const v = rest[++i];
        const re = a === "--session" ? AB_SESSION_RE : a === "-d" ? AB_INT_RE : AB_SELECTOR_RE;
        if (v === undefined || !re.test(v)) return { error: `refused: agent-browser ${a} value is not allowed` };
      }
      continue;
    }
    if (a.startsWith("--")) return { error: `refused: agent-browser flag ${a.slice(0, 48)} is not allowlisted` };
    if (a.length > AB_ARG_MAX) return { error: "refused: agent-browser argument is too long" };
    positionals.push(a);
  }
  const [sub, ...subPos] = positionals;
  const shape = AB_SUBCOMMANDS[sub];
  if (!shape) {
    return { error: `refused: agent-browser "${sub.slice(0, 48)}" is not allowlisted — only the posting loop (open, click, type, fill, snapshot, get, is, wait, screenshot, tab, ...) is` };
  }
  if (subPos.length < shape.min || subPos.length > shape.max) {
    return { error: `refused: agent-browser ${sub} expects ${shape.min === shape.max ? shape.min : `${shape.min}-${shape.max}`} argument(s)` };
  }
  const bad = shape.check?.(subPos);
  if (bad) return { error: `refused: agent-browser ${sub} ${bad}` };
  if (sub === "screenshot" && subPos.length === 1 && !abScreenshotPathOk(subPos[0], deps)) {
    return { error: "refused: agent-browser screenshot path must stay under the agent's workspace or agent dir" };
  }
  return { args: rest };
}

/**
 * Vetted allowlist for the "exec" capability. Deliberately narrow:
 * - binaries are resolved at call time and the resolved path must match the entry (no PATH hijack)
 * - commands run via execFile argv — NO shell, so pipes/redirections/substitutions are inert
 * - python3 is pinned to the single youtube-transcript script (bare python3 = arbitrary code)
 * - osascript only runs script FILES under <agentDir>/scripts (see validateOsascript)
 * - yt-dlp, gh and curl use strict ALLOWLISTS of flags (denylists were bypassable: --downloader,
 *   --ffmpeg-location, --plugin-dirs, --config-locations, ...)
 *
 * yt-dlp allowed set (https URL positional(s) required): --skip-download, --write-subs, --write-auto-subs,
 *   --sub-langs/--sub-lang, --sub-format, --convert-subs (srt|vtt|ass|lrc), --list-subs, --dump-json/-j,
 *   --dump-single-json/-J, --print/-O (plain field/template), --no-playlist, --playlist-items, -f/--format,
 *   -x/--extract-audio, --audio-format, --no-warnings, -q/--quiet, --no-progress, -o/--output
 *   (paths under the agent's workspace or agent dir — see validateYtDlp), --cookies-from-browser
 *   (chrome|safari|firefox only) and --cookies (owner-placed file inside those dirs; never together
 *   with --cookies-from-browser).
 * gh: `gh api repos/<o>/<r>[/...]` with only --jq/-q, --paginate, -H "Accept: ..."; `gh repo view <o>/<r>` with
 *   only --json / --jq. No methods, fields, --input, --web.
 */
export const DEFAULT_EXEC_ALLOWLIST: ExecAllowEntry[] = [
  // Truthful capability check with no URL: the agent can ask what impersonation targets
  // exist locally instead of asserting "impersonation is installed" from memory (Oct 30).
  // Listed before the general yt-dlp entry so its exact-match pin wins and so a refusal
  // reported by the general entry is not overwritten by the pin mismatch.
  { bin: "yt-dlp", pin: ["--list-impersonate-targets"] },
  {
    bin: "yt-dlp",
    allowFlags: [
      { flag: "--skip-download" },
      { flag: "--no-simulate" },
      { flag: "--simulate" },
      { flag: "-s" },
      { flag: "--ignore-config" },
      { flag: "--write-info-json" },
      { flag: "--write-subs" },
      { flag: "--write-auto-subs" },
      { flag: "--write-description" },
      { flag: "--sub-langs", takesValue: true, valueRe: SAFE_VALUE },
      { flag: "--sub-lang", takesValue: true, valueRe: SAFE_VALUE },
      { flag: "--sub-format", takesValue: true, valueRe: SAFE_VALUE },
      { flag: "--convert-subs", takesValue: true, valueRe: /^(srt|vtt|ass|lrc)$/ },
      { flag: "--list-subs" },
      // Impersonation is the documented remedy for YouTube's bot checks. It was absent
      // from the allowlist, so every "repair" attempt was refused at the harness and the
      // agent concluded the wrong thing. Value is a client (and optional OS) token only.
      { flag: "--impersonate", takesValue: true, valueRe: /^[A-Za-z0-9_-]{1,40}(:[A-Za-z0-9_]{1,20})?$/ },
      { flag: "--dump-json" },
      { flag: "-j" },
      { flag: "--dump-single-json" },
      { flag: "-J" },
      { flag: "--print", takesValue: true, valueRe: YT_PRINT },
      { flag: "-O", takesValue: true, valueRe: YT_PRINT },
      { flag: "--no-playlist" },
      { flag: "--playlist-items", takesValue: true, valueRe: /^[0-9,:-]+$/ },
      { flag: "-f", takesValue: true, valueRe: YT_FORMAT },
      { flag: "--format", takesValue: true, valueRe: YT_FORMAT },
      { flag: "-x" },
      { flag: "--extract-audio" },
      { flag: "--audio-format", takesValue: true, valueRe: /^(mp3|m4a|wav|opus|ogg|best)$/ },
      { flag: "--no-warnings" },
      { flag: "-q" },
      { flag: "--quiet" },
      { flag: "--no-progress" },
      { flag: "-o", takesValue: true, valueRe: predicateRe(YT_TEMPLATE_SHAPE) },
      { flag: "--output", takesValue: true, valueRe: predicateRe(YT_TEMPLATE_SHAPE) },
      // Owner-approved 2026-11-23 (knower, IG carousel slides behind require_login). This delegates
      // the owner's logged-in browser session to yt-dlp for any site it has an extractor for; the
      // value is a bare browser NAME only — no :PROFILE, no +KEYRING, no file paths.
      { flag: "--cookies-from-browser", takesValue: true, valueRe: /^(chrome|safari|firefox)$/ },
      // Same approval, narrower form: an owner-exported jar placed inside the agent's own tree.
      // Path policy + the --cookies/--cookies-from-browser conflict gate live in validateYtDlp.
      { flag: "--cookies", takesValue: true, valueRe: predicateRe(YT_TEMPLATE_SHAPE) },
    ],
    allowPositionalRe: /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?(\/\S*)?$/,
    positionals: { min: 1 },
    validate: (rest, deps) => validateYtDlp(rest, deps),
  },
  { bin: "whisperkit-cli" },
  { bin: "python3", pin: [path.join(os.homedir(), ".agents/skills/youtube-transcript/scripts/extract_transcript.py")] },
  { bin: "python3", pin: [path.join(os.homedir(), ".agents/skills/fathom/scripts/fetch.py")] },
  // Browserbase Fetch-API fallback (read-only browser-grade retrieval): pinned wrapper reads the
  // API key from Keychain itself (never argv/logs) and enforces free-tier caps locally
  // (1 concurrent, 40/day + 300/month counters, refuses if project usage can't be verified).
  { bin: "python3", pin: [path.join(os.homedir(), ".agents/skills/browserbase-fetch/scripts/bb_fetch.py")], allowPositionalRe: /^https:\/\//, positionals: { min: 1, max: 1 } },
  // Groq parts-transcription wrapper (free-tier pinned: key from 0600 file/Keychain at runtime,
  // 1 concurrent + 8 calls/day local caps, <=15-min owner rule, adaptive 22MB part sizing):
  { bin: "python3", pin: [GROQ_PARTS_SCRIPT], allowPositionalRe: /^[^-]/, positionals: { min: 1, max: 1 } },
  // VTT caption file → clean plain text (de-rollops YouTube auto-captions, joins prose;
  // stdout≤60KB else writes <stem>.txt next to the input). Exactly one .vtt positional, no flags.
  { bin: "python3", pin: [path.join(os.homedir(), ".agents/skills/vtt-text/scripts/vtt_text.py")], allowPositionalRe: /^[^-]/, positionals: { min: 1, max: 1 } },
  // ffprobe metadata probe (read-only): exact fixed argv, single file positional. Lets an
  // agent satisfy "probe duration before choosing a transcription route" without ffprobe
  // being generally executable.
  { bin: "ffprobe", pin: ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1"], allowPositionalRe: /^[^\-]/, positionals: { min: 1, max: 1 } },
  // Groq key intake is OWNER-INITIATED ONLY: the script opens an OS dialog and validates over
  // the network. Unattended exec refuses every invocation through validateGroqKeySetup with a
  // setup-vs-auth diagnostic; owners run the skill script directly in a terminal instead.
  { bin: "python3", pin: [path.join(os.homedir(), ".agents/skills/groq-parts/scripts/groq_key_setup.py")], validate: validateGroqKeySetup },
  // read-only GitHub fetches for link-saves (host-pinned curl; exactly one URL, so no extra flags like -o can ride along)
  { bin: "curl", pin: ["-sL", "--max-time", "15"], urlsUnder: ["https://api.github.com/", "https://github.com/", "https://raw.githubusercontent.com/"] },
  // arbitrary-https READ-ONLY GET (link-saves/fetches): pinned flags cap runtime, exactly one URL
  // positional so no -o/-K/-H/--data/--next can ride along and no body can be sent. GET only.
  { bin: "curl", pin: ["-sL", "--max-time", "20"], urlsUnder: ["https://"] },
  {
    bin: "gh",
    pin: ["repo", "view"],
    allowFlags: [
      { flag: "--json", takesValue: true, valueRe: /^[A-Za-z0-9,]+$/ },
      { flag: "--jq", takesValue: true, valueRe: GH_JQ },
    ],
    allowPositionalRe: GH_REPO,
    positionals: { min: 1, max: 1 },
  },
  {
    bin: "gh",
    pin: ["api"],
    allowFlags: [
      { flag: "--jq", takesValue: true, valueRe: GH_JQ },
      { flag: "-q", takesValue: true, valueRe: GH_JQ },
      { flag: "--paginate" },
      { flag: "-H", takesValue: true, valueRe: /^Accept: [A-Za-z0-9.+\/=-]+$/ },
      { flag: "--header", takesValue: true, valueRe: /^Accept: [A-Za-z0-9.+\/=-]+$/ },
    ],
    allowPositionalRe: predicateRe((v) => GH_ENDPOINT.test(v) && !v.includes("..")),
    positionals: { min: 1, max: 1 },
  },
  { bin: "afplay" },
  { bin: "osascript", validate: validateOsascript },
  // INTENTIONAL remote shell: ssh pinned to the fleet-configured mini aliases only. Remote commands are the
  // point; freedom inside the remote command is inherent to ssh and bounded only by the destination pin.
  { bin: "ssh", pin: ["pibot-mini"] },
  { bin: "ssh", pin: ["pibot-mini-alt"] },
  // agent-browser against the dedicated browser-mate posting Chrome (X profile, port 9240).
  // `--cdp 9240` is a mandatory prefix (pin) and validateAgentBrowser curates the posting-loop
  // command set: no eval/upload/download/cookies/chat/batch/network/auth/dashboard; screenshot
  // paths stay inside the agent's workspace or agent dir. See browser-mate skill (loopback only).
  { bin: "agent-browser", pin: ["--cdp", "9240"], validate: validateAgentBrowser },
  // Start only the owner's fixed GUI login job; no -k (kill), other jobs, or trailing args.
  { bin: "/bin/launchctl", pin: ["kickstart", `gui/${os.userInfo().uid}/com.pibot.browser-mate.x`], positionals: { min: 0, max: 0 } },
];

/**
 * What the real exec route can do for native-video publication. This reads the SAME
 * allowlist the plugin will enforce (including per-agent overrides), so it cannot
 * report a capability the route does not have. The posting-loop table deliberately has
 * no `upload` entry; that is a local permission boundary, not a universal CDP limit.
 */
export function browserUploadCapability(allowlist: ExecAllowEntry[] = DEFAULT_EXEC_ALLOWLIST): UploadCapability {
  const entry = allowlist.find((candidate) => path.basename(candidate.bin) === "agent-browser");
  const pinned = entry?.pin?.map(resolveTilde);
  const endpointPinned = Boolean(pinned && pinned.length >= 2 && pinned[0] === "--cdp" && pinned[1] === "9240");
  if (!entry || !endpointPinned) {
    return {
      available: false,
      boundary: "exec:agent-browser",
      detail: "no agent-browser entry pinned to --cdp 9240 is on this agent's exec allowlist",
    };
  }
  if (!entry.uploadMediaRoots?.length) {
    return {
      available: false,
      boundary: "exec:agent-browser --cdp 9240",
      detail: "the curated posting-loop allowlist has no upload subcommand; only open/click/type/fill/snapshot/get/is/wait/screenshot/tab are allowed",
    };
  }
  return {
    available: true,
    boundary: "exec:agent-browser --cdp 9240",
    detail: "an upload subcommand is allowlisted on the pinned endpoint",
  };
}


/** Strict flag/positional check. Returns an error string or undefined. */
/** Strict flag/positional check (single pass: flag values are consumed, never counted as positionals). */
function checkAllowFlags(entry: ExecAllowEntry, rest: string[]): string | undefined {
  const flags = entry.allowFlags ?? [];
  let positionals = 0;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("-")) {
      const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      const def = flags.find((f) => f.flag === name);
      if (!def) return `refused: ${entry.bin} flag ${name} is not allowlisted`;
      if (!def.takesValue) {
        if (eq > 0) return `refused: ${entry.bin} flag ${name} takes no value`;
        continue;
      }
      let value: string;
      if (eq > 0) value = arg.slice(eq + 1);
      else if (i + 1 < rest.length) value = rest[++i];
      else return `refused: ${entry.bin} flag ${name} requires a value`;
      if (!def.valueRe || !def.valueRe.test(value)) return `refused: ${entry.bin} value for ${name} is not allowed`;
    } else {
      positionals++;
      if (!entry.allowPositionalRe || !entry.allowPositionalRe.test(arg)) return `refused: ${entry.bin} argument "${arg}" is not allowed`;
    }
  }
  const min = entry.positionals?.min ?? 0;
  const max = entry.positionals?.max ?? Infinity;
  if (positionals < min || positionals > max) return `refused: ${entry.bin} expects ${min === max ? min : `${min}-${max === Infinity ? "n" : max}`} positional argument(s)`;
  return undefined;
}

/** Pin-only entries (no allowFlags): every arg must be bare and positional-shaped — flag-like args are refused outright. */
function checkBarePositionals(entry: ExecAllowEntry, rest: string[]): string | undefined {
  let positionals = 0;
  for (const arg of rest) {
    if (arg.startsWith("-")) return `refused: ${entry.bin} flag-like argument "${arg}" is not allowed`;
    positionals++;
    if (!entry.allowPositionalRe || !entry.allowPositionalRe.test(arg)) return `refused: ${entry.bin} argument "${arg}" is not allowed`;
  }
  const min = entry.positionals?.min ?? 0;
  const max = entry.positionals?.max ?? Infinity;
  if (positionals < min || positionals > max) return `refused: ${entry.bin} expects ${min === max ? min : `${min}-${max === Infinity ? "n" : max}`} positional argument(s)`;
  return undefined;
}

export interface ExecPluginDeps {
  /** env var names (beyond the child-env base) passed to commands — manifest.envPassthrough */
  envPassthrough?: string[];
  /** cwd for executed commands (the agent's workspace) */
  workspace: string;
  /** the agent's own directory — osascript script files must live under it */
  agentDir: string;
  allowlist?: ExecAllowEntry[];
  timeoutMs?: number;
  maxOutput?: number;
}

interface Resolution {
  entry: ExecAllowEntry;
  argv: string[];
}

function resolveTilde(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

/**
 * Refuse args that read like shell syntax. execFile runs plain argv — metacharacters cannot
 * execute anything — but they usually mean the caller wrote a shell command line instead of an
 * argv, which silently does the wrong thing. Carve-out: a "|" sitting between spaces with a word
 * before it is plain template data in yt-dlp --print values ("%(title)s | %(channel)s") and is
 * allowed; pipes glued to words, pipes opening an element, and everything else (&&, ||, ;, `,$(
 * and any ">") are refused.
 */
function looksLikeShell(arg: string): boolean {
  if (/(^|\s)(&&|\|\||;|`|\$(?=\())/.test(arg)) return true;
  if (arg.includes(">")) return true;
  for (let i = 0; i < arg.length; i++) {
    if (arg[i] !== "|") continue;
    const prevSpace = i >= 2 && /\s/.test(arg[i - 1]) && !/\s/.test(arg[i - 2]);
    const nextSpace = i + 1 === arg.length || /\s/.test(arg[i + 1]);
    if (!(prevSpace && nextSpace)) return true;
  }
  return false;
}

export async function resolveExec(argv: string[], deps: ExecPluginDeps, allowlist: ExecAllowEntry[]): Promise<{ argv: string[]; cwd: string; error?: string }> {
  const cwd = path.resolve(deps.workspace);
  let constraintFailure: string | undefined;
  if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== "string" || argv[0].trim() === "") {
    return { argv: [], cwd, error: "argv must be a non-empty array with the command as the first element" };
  }
  if (argv.some((a) => typeof a !== "string")) return { argv: [], cwd, error: "all argv elements must be strings" };
  if (argv.some((a) => looksLikeShell(a))) {
    return { argv: [], cwd, error: "refused: shell metacharacters are not interpreted — commands run as plain argv" };
  }

  const requested = argv[0];
  let resolvedBin: string;
  try {
    resolvedBin = (await execFileAsync("/bin/sh", ["-c", `command -v -- ${JSON.stringify(requested)}`])).stdout.trim();
  } catch {
    return { argv: [], cwd, error: `command not found: ${requested}` };
  }
  if (!resolvedBin || !fs.existsSync(resolvedBin)) return { argv: [], cwd, error: `command not found: ${requested}` };

  // Resolve each distinct entry binary once per call (several entries share a bin;
  // one /bin/sh per entry made every call spawn ~15 shells).
  const resolvedEntries = new Map<string, string | null>();
  const resolveEntry = async (bin: string): Promise<string | null> => {
    if (!resolvedEntries.has(bin)) {
      try {
        resolvedEntries.set(bin, (await execFileAsync("/bin/sh", ["-c", `command -v -- ${JSON.stringify(bin)}`])).stdout.trim().split("\n")[0] || null);
      } catch {
        resolvedEntries.set(bin, null); // entry binary not installed on this host
      }
    }
    return resolvedEntries.get(bin)!;
  };

  for (const entry of allowlist) {
    // Cheap pre-filter: only entries whose bin name matches the request can resolve to the same file.
    if (path.basename(entry.bin) !== path.basename(requested) && path.basename(entry.bin) !== path.basename(resolvedBin)) continue;
    const entryResolved = await resolveEntry(entry.bin);
    if (!entryResolved || resolvedBin !== entryResolved) continue;

    const entryArgs = argv.slice(1);
    if (entry.denyArgRe && entryArgs.some((a) => entry.denyArgRe!.some((re) => re.test(a)))) {
      return { argv: [], cwd, error: `refused: ${entry.bin} invoked with a denied argument (command-execution flags are not allowed)` };
    }
    let rest = entryArgs;
    if (entry.pin && entry.pin.length > 0) {
      const pinned = entry.pin.map(resolveTilde);
      if (entryArgs.length < pinned.length || pinned.some((p, i) => resolveTilde(entryArgs[i]) !== p)) {
        constraintFailure = `refused: ${entry.bin} is pinned to ${pinned.join(" ")} — other invocations are not allowlisted`;
        continue;
      }
      rest = entryArgs.slice(pinned.length);
    }
    if (entry.requireScriptUnder && rest.length > 0) {
      const under = fs.realpathSync(path.resolve(entry.requireScriptUnder));
      const first = resolveTilde(rest[0]);
      const probe = fs.existsSync(first) ? fs.realpathSync(first) : path.resolve(first);
      if (probe !== under && !probe.startsWith(under + path.sep)) {
        constraintFailure = `refused: ${entry.bin} script must live under ${under}`;
        continue;
      }
    }
    if (entry.urlsUnder) {
      if (rest.length !== 1 || !entry.urlsUnder.some((u) => rest[0].startsWith(u))) {
        constraintFailure = `refused: ${entry.bin} allows exactly one https URL under ${entry.urlsUnder.join(" or ")}`;
        continue;
      }
    }
    if (entry.allowFlags) {
      const bad = checkAllowFlags(entry, rest);
      if (bad) {
        constraintFailure = bad;
        continue;
      }
    } else if (entry.allowPositionalRe || entry.positionals) {
      // pin-style entries without a flag allowlist still enforce positional shape/count
      const bad = checkBarePositionals(entry, rest);
      if (bad) {
        constraintFailure = bad;
        continue;
      }
    }
    let finalRest = rest;
    if (entry.validate) {
      const v = entry.validate(rest, deps);
      if ("error" in v) {
        constraintFailure = v.error;
        continue;
      }
      finalRest = v.args;
    }
    return { argv: [resolvedBin, ...entryArgs.slice(0, entryArgs.length - rest.length), ...finalRest], cwd };
  }
  return { argv: [], cwd, error: constraintFailure ?? `refused: "${requested}" is not on this agent's exec allowlist` };
}

export function execPlugin(deps: ExecPluginDeps): InlineExtension {
  const allowlist = deps.allowlist ?? DEFAULT_EXEC_ALLOWLIST;
  const timeoutMs = deps.timeoutMs ?? EXEC_TIMEOUT_MS;
  const maxOutput = deps.maxOutput ?? EXEC_MAX_OUTPUT;

  type ExecToolResult = { content: Array<{ type: "text"; text: string }>; details: { ok: boolean; exitCode: number | null; durationMs?: number } };
  const refuse = (reason: string): ExecToolResult => ({ content: [{ type: "text", text: `refused: ${reason}` }], details: { ok: false, exitCode: null } });

  return {
    name: "exec",
    factory: (pi) => {
      pi.registerTool({
        name: 'exec_audit_search', label: 'Search own execution audit',
        description: 'Find this agent’s recent execution metadata by exact task ID, call ID or YouTube URL (query parameters are never stored). Reads only the last 2 MiB, returns at most 20 entries. New calls only; not a search of old conversations.',
        parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 1000 }) }),
        async execute(_id, params) {
          try { return { content: [{ type: 'text', text: JSON.stringify(searchExecTrace(deps.agentDir, params.query)) }], details: { ok: true } }; }
          catch { return refuse('execution audit unavailable'); }
        },
      });
      pi.registerTool({
        name: 'exec_result_read', label: 'Read processing text artifact range',
        description: `Read a UTF-8 text output only from your own runtime/artifacts directory. Returns JSON with path, totalBytes, offset, bytes, truncated and nextOffset (pass nextOffset as offset to continue); nextOffset null means the end was reached. Supply a relative filename; no symlinks or traversal. Up to ${ARTIFACT_MAX_PAGE_BYTES} bytes per call (default ${ARTIFACT_PAGE_BYTES}), text formats only. Configure processing output there using an already allowlisted command; this tool does not authorize a previously refused command.`,
        parameters: Type.Object({
          path: Type.String({ minLength: 1, maxLength: 1000 }),
          offset: Type.Optional(Type.Integer({ minimum: 0, description: 'Byte offset to start at; use the previous nextOffset.' })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: ARTIFACT_MAX_PAGE_BYTES, description: 'Bytes to return in this extract.' })),
        }),
        async execute(_id, params) {
          try {
            const extract = readExecArtifactExtract(deps.agentDir, params.path, { offset: params.offset, limit: params.limit });
            return { content: [{ type: 'text', text: JSON.stringify(extract) }], details: { ok: true } };
          } catch { return refuse('artifact unavailable or outside the permitted text artifact boundary'); }
        },
      });
      pi.registerTool({
        name: "exec_run",
        label: "Run allowlisted command",
        description:
          "Run a command from this agent's vetted exec allowlist. Pass argv (array of strings, command first). NO shell: no pipes, redirections or substitutions — plain argv only. Binaries are resolved and matched against pinned entries; denied arguments (e.g. yt-dlp --exec, osascript -e) are refused. Long-running commands are capped by a timeout; output is truncated. On refusal, include the exec receipt (agent, callId, taskId if present, auditRecorded) in your report or handoff. Preserve it verbatim; do not retry a refused operation through another tool.",
        parameters: Type.Object({
          argv: Type.Array(Type.String({ description: "argument vector — command first, then arguments" }), { minItems: 1, maxItems: 64, description: "e.g. [\"yt-dlp\", \"--skip-download\", \"--list-subs\", URL]" }),
          taskId: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_:.-]{1,160}$', description: 'Task reference for audit lookup; metadata only, not authorization.' })),
        }),
        async execute(_tcid, params): Promise<ExecToolResult> {
          const started = Date.now();
          const trace = (outcome: ExecTraceInput['outcome'], reason?: string, exitCode?: number | null): boolean => {
            try { appendExecTrace(deps.agentDir, { callId: _tcid, taskId: params.taskId, argv: params.argv, outcome, reason, exitCode }); return true; }
            catch { return false; }
          };
          const refuseCall = (reason: string, auditRecorded: boolean): ExecToolResult => {
            const receipt = execRefusalReceipt(deps.agentDir, _tcid, params.taskId, auditRecorded);
            return { content: [{ type: "text", text: `refused: ${reason}\nexec receipt: ${JSON.stringify(receipt)}` }],
              details: { ok: false, exitCode: null } };
          };
          let resolved: Awaited<ReturnType<typeof resolveExec>>;
          try { resolved = await resolveExec(params.argv, deps, allowlist); }
          catch { return refuseCall('command resolution failed', trace('refused', 'resolution failed')); }
          if (resolved.error) {
            const reason = resolved.error.includes('not found') ? 'command missing'
              : resolved.error.includes('shell metacharacters') ? 'shell syntax denied'
              : resolved.error.includes('denied argument') ? 'argument denied'
              : resolved.error.includes('is not allowlisted') && /flag /.test(resolved.error) ? 'flag not allowlisted'
              : resolved.error.includes('value for') ? 'flag value denied'
              : resolved.error.includes('not on this agent') ? 'not allowlisted' : 'constraint denied';
            const logged = trace('refused', reason);
            return refuseCall(resolved.error + (logged ? '' : ' (audit unavailable)'), logged);
          }
          // Fail closed before executing when durable diagnostic metadata cannot be recorded.
          if (!trace('started')) return refuseCall('execution audit unavailable; command not started', false);
          const groqPartsExecution = resolved.argv[1] === GROQ_PARTS_SCRIPT;
          try {
            const { stdout, stderr } = await execFileAsync(resolved.argv[0], resolved.argv.slice(1), {
              cwd: resolved.cwd,
              timeout: timeoutMs,
              // ssh entries authenticate via the owner's ssh-agent; no other command gets the agent socket
              env: childEnv({ passthrough: [...(deps.envPassthrough ?? []), ...(path.basename(resolved.argv[0]) === "ssh" ? ["SSH_AUTH_SOCK"] : [])] }),
              maxBuffer: 8 * 1024 * 1024,
            });
            const secs = Math.round((Date.now() - started) / 1000);
            const body = [
              `exit 0 · ${secs}s · cwd ${resolved.cwd}`,
              stdout.trim() ? `--- stdout ---\n${truncate(stdout, maxOutput)}` : "--- (no stdout) ---",
              stderr.trim() ? `--- stderr ---\n${truncate(stderr, maxOutput)}` : "",
            ].filter(Boolean).join("\n");
            const recorded = trace('succeeded', undefined, 0);
            return { content: [{ type: "text" as const, text: body + (recorded ? '' : '\nAudit completion missing; command succeeded — do not repeat.') }], details: { ok: true, exitCode: 0, durationMs: Date.now() - started } };
          } catch (e) {
            const err = e as { code?: number | string; killed?: boolean; stdout?: string; stderr?: string; message?: string };
            const secs = Math.round((Date.now() - started) / 1000);
            const groqCategory = groqPartsExecution ? classifyGroqPartsFailure({
              stdout: err.stdout, stderr: err.stderr, code: err.code, killed: err.killed,
            }) : undefined;
            trace(err.killed ? 'timed-out' : 'failed', groqCategory ? `groq-parts ${groqCategory}` : 'execution failed', typeof err.code === 'number' ? err.code : null);
            if (groqCategory) {
              // The wrapper may include an old "replace your key" instruction, raw provider
              // payload, or credential-bearing exception. Never forward that prose. Its lookup
              // traverses several stores but does not identify which one supplied the key.
              const diagnostic = formatProviderDiagnostic({
                service: "groq-parts-exec",
                executor: path.basename(deps.agentDir) || "unknown",
                source: groqCategory === "credential-missing" ? "none" : "unknown",
                category: groqCategory,
                durationMs: Date.now() - started,
                detail: typeof err.code === "number" ? `exitCode=${err.code}; wrapper output omitted` : "wrapper output omitted",
              });
              return { content: [{ type: "text" as const, text: diagnostic }], details: { ok: false, exitCode: typeof err.code === "number" ? err.code : null } };
            }
            const text = [
              err.killed ? `timed out after ${secs}s` : `exit ${err.code ?? "?"} · ${secs}s`,
              err.stdout?.trim() ? `--- stdout ---\n${truncate(err.stdout, maxOutput)}` : "",
              err.stderr?.trim() ? `--- stderr ---\n${truncate(err.stderr, maxOutput)}` : "",
              !(err.stdout?.trim() || err.stderr?.trim()) ? String(err.message ?? e) : "",
            ].filter(Boolean).join("\n");
            return { content: [{ type: "text" as const, text }], details: { ok: false, exitCode: typeof err.code === "number" ? err.code : null } };
          }
        },
      });
      pi.registerTool({
        name: "publication_preflight",
        label: "Publication preflight",
        description:
          "Check this agent's REAL exec route before promising or dispatching a native-video publication. Returns a bounded JSON report: the effective upload capability, one precise blocker when publication is impossible, the exact media+caption intent with a caption hash, the delivery stage, and reported work evidence separately from current dispatchability. Downloaded media and chat delivery never count as submission or publication. A timed-out approval before any work reports not started; a later timeout does not erase earlier staging. A timed-out approval must not trigger a restart.",
        parameters: Type.Object({
          mediaPath: Type.String({ description: "Exact local media file intended for publication" }),
          caption: Type.String({ description: "Exact approved caption supplied by the owner; never paraphrase or substitute" }),
          destination: Type.String({ description: "Canonical destination, e.g. 'x'" }),
          approvalStatus: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("pending"), Type.Literal("approved"), Type.Literal("timed_out")], { description: "Current development/permission approval state (default none)" })),
          claimedLifecycle: Type.Optional(Type.Union([
            Type.Literal("not_started"), Type.Literal("permission_blocked"), Type.Literal("implemented"),
            Type.Literal("staged"), Type.Literal("activated"), Type.Literal("verified"),
          ], { description: "Self-reported work evidence; the report retains it while independently refusing dispatch when the current route or approval is insufficient" })),
          downloaded: Type.Optional(Type.Boolean({ description: "Media has been downloaded locally" })),
          deliveredToChat: Type.Optional(Type.Boolean({ description: "Media was delivered to the owner chat (NOT publication)" })),
          submitted: Type.Optional(Type.Boolean({ description: "A submission was attempted (not confirmed published)" })),
          confirmedPublished: Type.Optional(Type.Boolean({ description: "Publication is independently confirmed (canonical post id/url/account/content)" })),
        }),
        async execute(_id, params) {
          const report = publicationPreflight({
            intent: { mediaPath: params.mediaPath, caption: params.caption, destination: params.destination },
            upload: browserUploadCapability(allowlist),
            approval: { status: params.approvalStatus ?? "none" },
            observed: {
              downloaded: params.downloaded,
              deliveredToChat: params.deliveredToChat,
              submitted: params.submitted,
              confirmedPublished: params.confirmedPublished,
            },
            claimedLifecycle: params.claimedLifecycle,
          });
          return {
            content: [{ type: "text" as const, text: JSON.stringify(report) }],
            details: { ok: report.ok, lifecycle: report.lifecycle, delivery: report.delivery, ...(report.blocker ? { blocker: report.blocker } : {}) },
          };
        },
      });
    },
  };
}
