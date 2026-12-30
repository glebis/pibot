import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DEFAULT_EXEC_ALLOWLIST, browserUploadCapability, execPlugin, resolveExec, validateGroqKeySetup, type ExecAllowEntry } from "./exec-plugin.js";
import { testTmpDir } from "../test-temp.js";

function factoryOf(ext: InlineExtension): (pi: ExtensionAPI) => void {
  return typeof ext === "function" ? ext : ext.factory;
}

type CapturedTool = ToolDefinition & { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: { ok?: boolean } }> };

function captureTools(): { pi: ExtensionAPI; tools: Map<string, CapturedTool> } {
  const tools = new Map<string, CapturedTool>();
  const pi = {
    registerTool: (t: ToolDefinition) => tools.set(t.name, t as CapturedTool),
    registerCommand: vi.fn(),
    on: vi.fn(),
  } as unknown as ExtensionAPI;
  return { pi, tools };
}

/** Distinct fake binaries (so no allowlist entry shadows another) + a wrapper script under the agent dir. */
function makeFakeBins(agentDir: string): ExecAllowEntry[] {
  const binDir = path.join(agentDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const name of ["fake-plain", "fake-py", "fake-osa", "fake-deny"]) {
    const p = path.join(binDir, name);
    fs.writeFileSync(p, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(p, 0o755);
  }
  fs.mkdirSync(path.join(agentDir, "inbox"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "inbox", "wrapper.scpt"), "stub");
  return [
    { bin: path.join(binDir, "fake-plain") },
    { bin: path.join(binDir, "fake-py"), pin: ["/tmp/fake/pinned.py"] },
    { bin: path.join(binDir, "fake-osa"), requireScriptUnder: agentDir },
    { bin: path.join(binDir, "fake-deny"), denyArgRe: [/^--exec/] },
  ];
}

describe("exec plugin allowlist resolution", () => {
  let agentDir: string;
  let allow: ExecAllowEntry[];

  beforeEach(() => {
    agentDir = testTmpDir("pibot-exec-");
    allow = makeFakeBins(agentDir);
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("allows a pinned binary and runs it without a shell", async () => {
    const r = await resolveExec([path.join(agentDir, "bin/fake-plain"), "hello", "world"], { workspace: agentDir, agentDir }, allow);
    expect(r.error).toBeUndefined();
    expect(r.argv[0]).toBe(path.join(agentDir, "bin/fake-plain"));
    expect(r.cwd).toBe(agentDir);
  });

  it("refuses commands not on the allowlist", async () => {
    const r = await resolveExec(["/bin/ls", "/"], { workspace: agentDir, agentDir }, allow);
    expect(r.error).toMatch(/not on this agent's exec allowlist/);
  });

  it("refuses empty and malformed argv", async () => {
    expect((await resolveExec([], { workspace: agentDir, agentDir }, allow)).error).toBeTruthy();
    expect((await resolveExec([path.join(agentDir, "bin/fake-plain"), 3 as unknown as string], { workspace: agentDir, agentDir }, allow)).error).toMatch(/strings/);
  });

  it("refuses shell metacharacters — argv runs without a shell", async () => {
    const r = await resolveExec([path.join(agentDir, "bin/fake-plain"), "a && /bin/ls"], { workspace: agentDir, agentDir }, allow);
    expect(r.error).toMatch(/shell metacharacters/);
  });

  it("allows space-bounded '|' as plain data but refuses pipe-shaped args", async () => {
    const plain = path.join(agentDir, "bin/fake-plain");
    for (const arg of ["%(title)s | %(channel)s", "a | b", "a |", "A | B | C"]) {
      const r = await resolveExec([plain, arg], { workspace: agentDir, agentDir }, allow);
      expect(r.error, arg).toBeUndefined();
    }
    for (const arg of ["a |b", "a| b", "a|b", "| b", "  | b", "a > b", "a ; b", "$(id)", "a && b", "a || b", "`id`"]) {
      const r = await resolveExec([plain, arg], { workspace: agentDir, agentDir }, allow);
      expect(r.error, arg).toMatch(/shell metacharacters/);
    }
  });

  it("enforces pin: python3-style pinned script must match exactly", async () => {
    const py = path.join(agentDir, "bin/fake-py");
    const ok = await resolveExec([py, "/tmp/fake/pinned.py", "--flag", "x"], { workspace: agentDir, agentDir }, allow);
    expect(ok.error).toBeUndefined();
    const bad = await resolveExec([py, "/tmp/fake/other.py"], { workspace: agentDir, agentDir }, allow);
    expect(bad.error).toMatch(/pinned/);
    const missing = await resolveExec([py], { workspace: agentDir, agentDir }, allow);
    expect(missing.error).toMatch(/pinned/);
  });

  it("browserbase-fetch pin: exactly one https positional, no flags (free-tier wrapper)", async () => {
    const py = path.join(agentDir, "bin/fake-py");
    const pin = path.join(os.homedir(), ".agents/skills/browserbase-fetch/scripts/bb_fetch.py");
    const allowBB: ExecAllowEntry[] = [
      { bin: py, pin: [pin], allowPositionalRe: /^https:\/\//, positionals: { min: 1, max: 1 } },
    ];
    const deps = { workspace: agentDir, agentDir };
    const ok = await resolveExec([py, pin, "https://www.ai-first.company/"], deps, allowBB);
    expect(ok.error).toBeUndefined();
    expect((await resolveExec([py, pin, "http://insecure.example/"], deps, allowBB)).error).toMatch(/not allowed/);
    const twoPos = await resolveExec([py, pin, "https://a.test/x", "https://b.test/y"], deps, allowBB);
    expect(twoPos.error).toMatch(/positional/);
    const flagRider = await resolveExec([py, pin, "https://a.test/x", "--header", "Cookie: x"], deps, allowBB);
    expect(flagRider.error).toMatch(/positional|not allowed/);
    const wrongPin = await resolveExec([py, "/tmp/fake/other.py", "https://a.test/x"], deps, allowBB);
    expect(wrongPin.error).toMatch(/pinned/);
  });

  it("enforces requireScriptUnder: script files must live under the agent dir", async () => {
    const osa = path.join(agentDir, "bin/fake-osa");
    const ok = await resolveExec([osa, path.join(agentDir, "inbox/wrapper.scpt"), "arg"], { workspace: agentDir, agentDir }, allow);
    expect(ok.error).toBeUndefined();
    const escape = await resolveExec([osa, path.join(agentDir, "../other/x.scpt")], { workspace: agentDir, agentDir }, allow);
    expect(escape.error).toMatch(/must live under/);
  });

  it("enforces denied argument patterns", async () => {
    const deny = path.join(agentDir, "bin/fake-deny");
    const r = await resolveExec([deny, "--exec", "x"], { workspace: agentDir, agentDir }, allow);
    expect(r.error).toMatch(/denied argument/);
    const ok = await resolveExec([deny, "--flag", "x"], { workspace: agentDir, agentDir }, allow);
    expect(ok.error).toBeUndefined();
  });

  it("urlsUnder: exactly one allowed-host URL, no extra flags", async () => {
    const plain = path.join(agentDir, "bin/fake-plain");
    const allowCurl = [{ bin: plain, pin: ["-sL", "--max-time", "15"], urlsUnder: ["https://api.github.com/"] }];
    const ok = await resolveExec([plain, "-sL", "--max-time", "15", "https://api.github.com/repos/x/y"], { workspace: agentDir, agentDir }, allowCurl);
    expect(ok.error).toBeUndefined();
    const evil = await resolveExec([plain, "-sL", "--max-time", "15", "https://evil.example.com/exfil"], { workspace: agentDir, agentDir }, allowCurl);
    expect(evil.error).toMatch(/exactly one https URL/);
    const extra = await resolveExec([plain, "-sL", "--max-time", "15", "-o", "/tmp/out", "https://api.github.com/x"], { workspace: agentDir, agentDir }, allowCurl);
    expect(extra.error).toMatch(/exactly one https URL/);
  });

  it("tries sibling entries when a constraint fails — two ssh pins coexist", async () => {
    const plain = path.join(agentDir, "bin/fake-plain");
    const allowSsh: ExecAllowEntry[] = [
      { bin: plain, pin: ["pibot-mini"] },
      { bin: plain, pin: ["pibot-mini-alt"] },
    ];
    const ok = await resolveExec([plain, "pibot-mini-alt", "echo", "hi"], { workspace: agentDir, agentDir }, allowSsh);
    expect(ok.error).toBeUndefined();
    const refused = await resolveExec([plain, "evil-host"], { workspace: agentDir, agentDir }, allowSsh);
    expect(refused.error).toMatch(/pinned/);
  });

  it("refuses unknown binaries without throwing", async () => {
    const r = await resolveExec(["definitely-not-a-real-binary-xyz"], { workspace: agentDir, agentDir }, allow);
    expect(r.error).toMatch(/not on this agent's exec allowlist|command not found/);
  });
});

describe("default allowlist hardening (bypass regressions)", () => {
  let agentDir: string;
  let bins: Record<string, string>;
  let allow: ExecAllowEntry[];
  const deps = () => ({ workspace: agentDir, agentDir });

  beforeEach(() => {
    agentDir = testTmpDir("pibot-exec-hard-");
    const binDir = path.join(agentDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    bins = {};
    // clone each default entry onto a distinct fake binary so tests do not need the real tools installed
    allow = DEFAULT_EXEC_ALLOWLIST.map((e, i) => {
      const name = `fake-${i}`;
      const p = path.join(binDir, name);
      fs.writeFileSync(p, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(p, 0o755);
      const key = e.pin ? `${e.bin}:${e.pin.join(" ")}` : e.bin;
      bins[key] = p;
      return { ...e, bin: p };
    });
    fs.mkdirSync(path.join(agentDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(agentDir, "scripts", "good.scpt"), "stub");
    fs.writeFileSync("/tmp/evil.scpt", "stub");
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
    fs.rmSync("/tmp/evil.scpt", { force: true });
  });

  const run = (key: string, ...args: string[]) => resolveExec([bins[key], ...args], deps(), allow);
  const yt = (...args: string[]) => run("yt-dlp", ...args);
  const URL = "https://www.youtube.com/watch?v=abc123";

  describe("fixed X LaunchAgent start", () => {
    const target = `gui/${os.userInfo().uid}/com.pibot.browser-mate.x`;
    it("allows only the exact non-killing kickstart", async () => {
      const entry = allow.find(e => e.pin?.[0] === "kickstart");
      expect(entry).toBeDefined();
      if (!entry) return;
      expect((await resolveExec([entry.bin, "kickstart", target], deps(), allow)).error).toBeUndefined();
      for (const args of [["kickstart", "-k", target], ["kickstart", target, "extra"], ["kickstart", "gui/501/other"], ["bootout", target]]) {
        expect((await resolveExec([entry.bin, ...args], deps(), allow)).error).toBeTruthy();
      }
    });
  });

  describe("yt-dlp", () => {
    it("allows legitimate invocations", async () => {
      for (const args of [
        ["--list-subs", URL],
        ["--skip-download", "--write-auto-subs", "--sub-langs", "en,ru", "--convert-subs", "srt", URL],
        ["--skip-download", "--write-subs", "--sub-langs=en.*", "--sub-format", "vtt", "-o", "subs/%(id)s.%(ext)s", URL],
        ["--print", "title", "--print", "%(channel)s", "--print", "upload_date", "--no-playlist", URL],
        ["-O", "%(title)s", "-j", "-q", "--no-warnings", "--no-progress", URL],
        ["-x", "--audio-format", "mp3", "-f", "bestaudio/best", "-o", "audio.%(ext)s", URL],
        ["--playlist-items", "1:3,5", URL],
      ]) {
        const r = await yt(...args);
        expect(r.error, args.join(" ")).toBeUndefined();
      }
    });

    it("refuses command-execution and file/credential bypass flags", async () => {
      // --cookies-from-browser / --cookies are allowlisted since 2026-11-23 (see the cookie
      // describe below); what stays refused is every other flag on this list, plus non-browser
      // cookie values.
      for (const args of [
        ["--downloader", "/bin/sh", URL],
        ["--downloader=/bin/sh", URL],
        ["--external-downloader", "/bin/sh", URL],
        ["--downloader-args", "x", URL],
        ["--ffmpeg-location", "/tmp/evil", URL],
        ["--ffmpeg-location=/tmp/evil", URL],
        ["--plugin-dirs", "/tmp/p", URL],
        ["--config-locations", "/tmp/c.conf", URL],
        ["--config-location=/tmp/c.conf", URL],
        ["--cookies-from-browser", "~/Library/Application Support/Google/Chrome", URL],
        ["--cookies-from-browser=chrome:Profile 1", URL],
        ["--cookies", "/tmp/c.txt", URL],
        ["--cookies=~/.config/x/cookies.txt", URL],
        ["--netrc", URL],
        ["--username", "u", "--password", "p", URL],
        ["--batch-file", "/etc/passwd"],
        ["-a", "/etc/passwd"],
        ["--load-info-json", "/tmp/i.json"],
        ["--paths", "/etc", URL],
        ["--print-to-file", "title", "/tmp/x", URL],
        ["--exec", "id", URL],
        ["--exec=id", URL],
        ["--exec-before-download", "id", URL],
        ["--postprocessor-args", "x", URL],
        ["--ppa", "x", URL],
        ["--use-postprocessor", "Exec", URL],
        ["-qx", URL], // combined short flags are not parsed
        ["--", "--exec", "id"],
      ]) {
        const r = await yt(...args);
        expect(r.error, args.join(" ")).toBeTruthy();
      }
    });

    it("resolves the argvs from knower's blocked sessions (2026-10-19 regressions)", async () => {
      // 17:54 session: the runner refused this for the pipe in --print; -o is now allowed under the agent dir
      expect((await yt("--skip-download", "--write-auto-subs", "--write-subs", "--sub-langs", "en.*", "--sub-format", "vtt",
        "-o", path.join(agentDir, "7T-gldvgfpo.%(ext)s"), "--print", "%(title)s | %(channel)s | %(upload_date)s", URL)).error).toBeUndefined();
      // 16:22 session: multi-line --print + absolute -o under the agent dir
      expect((await yt("--skip-download", "--print", "%(title)s\n%(channel)s\n%(description)s\n%(subtitles)j",
        "--write-auto-subs", "--write-subs", "--sub-langs", "en.*", "--sub-format", "vtt",
        "-o", path.join(agentDir, "70fH1KGSlOo.%(ext)s"), URL)).error).toBeUndefined();
    });

    it("-o/--output must stay under the agent's workspace or agent dir", async () => {
      fs.symlinkSync("/tmp", path.join(agentDir, "outdir-link"));
      for (const o of ["/etc/x", "../../x", "a/../../x", "~/x", "~", "outdir-link/x.mp3", path.join(agentDir, "scripts/x.scpt")]) {
        expect((await yt("-o", o, URL)).error, o).toMatch(/not allowed/);
        expect((await yt(`--output=${o}`, URL)).error, o).toMatch(/not allowed/);
      }
      expect((await yt("-o", "out/%(id)s.%(ext)s", URL)).error).toBeUndefined();
      expect((await yt("-o", path.join(agentDir, "out.%(ext)s"), URL)).error).toBeUndefined();
      expect((await yt("-o", path.join(agentDir, "media/x.%(ext)s"), URL)).error).toBeUndefined();
    });

    it("-o refuses type prefixes (their template may be absolute)", async () => {
      for (const o of ["subtitle:/Users/x/.zshrc", "infojson:/tmp/x", "pl_thumbnail:x", "SUBTITLE:x", "subtitle:~/x"]) {
        expect((await yt("-o", o, URL)).error, o).toMatch(/not allowed/);
        expect((await yt(`--output=${o}`, URL)).error, o).toMatch(/not allowed/);
      }
    });

    it("-o never writes into dirs whose files are later executed (osascript scripts/, extensions/, skills/)", async () => {
      for (const o of ["scripts/x.scpt", "./scripts/x", "Scripts/x", "scripts", "extensions/evil.ts", "skills/x/SKILL.md"]) {
        expect((await yt("-o", o, URL)).error, o).toMatch(/not allowed/);
      }
      expect((await yt("-o", "materials/scripts-notes.%(ext)s", URL)).error).toBeUndefined();
    });

    it("--print template values stay plain data space-bounded pipe ok, shell shapes refused", async () => {
      expect((await yt("--print", "%(title)s | %(channel)s", URL)).error).toBeUndefined();
      expect((await yt("--print", "%(title)s > %(channel)s", URL)).error).toMatch(/shell metacharacters/);
    });

    it("positionals must be https URLs; value flags need a safe value", async () => {
      expect((await yt("file:///etc/passwd")).error).toMatch(/not allowed/);
      expect((await yt("http://example.com/v")).error).toMatch(/not allowed/);
      expect((await yt("/etc/passwd")).error).toMatch(/not allowed/);
      expect((await yt("--list-subs")).error).toMatch(/positional/);
      expect((await yt("--sub-langs", URL)).error).toBeTruthy();
      expect((await yt(URL, "--sub-langs")).error).toMatch(/requires a value/);
      expect((await yt("--print", "$(id)", URL)).error).toBeTruthy();
      expect((await yt("--convert-subs", "exe", URL)).error).toMatch(/not allowed/);
      expect((await yt("--skip-download=1", URL)).error).toMatch(/takes no value/);
    });
  });

  describe("osascript", () => {
    const osa = (...args: string[]) => run("osascript", ...args);

    it("runs a script file under <agentDir>/scripts", async () => {
      const real = fs.realpathSync(path.join(agentDir, "scripts", "good.scpt"));
      const r = await osa(path.join(agentDir, "scripts", "good.scpt"), "arg1");
      expect(r.error).toBeUndefined();
      expect(r.argv.slice(1)).toEqual([real, "arg1"]);
    });

    it("refuses scripts outside scripts/, flags, missing files, directories and symlink escapes", async () => {
      expect((await osa("/tmp/evil.scpt")).error).toMatch(/must live under/);
      expect((await osa(path.join(agentDir, "scripts", "../bin/fake-0"))).error).toMatch(/must live under/);
      expect((await osa("-l", "JavaScript", path.join(agentDir, "scripts", "good.scpt"))).error).toMatch(/flags/);
      expect((await osa("-e", 'do shell script "id"')).error).toMatch(/flags/);
      expect((await osa("-i")).error).toMatch(/flags/);
      expect((await osa()).error).toMatch(/requires a script file/);
      expect((await osa(path.join(agentDir, "scripts", "nope.scpt"))).error).toMatch(/must exist/);
      expect((await osa(path.join(agentDir, "scripts"))).error).toMatch(/regular file/);
      fs.symlinkSync("/tmp/evil.scpt", path.join(agentDir, "scripts", "link.scpt"));
      expect((await osa(path.join(agentDir, "scripts", "link.scpt"))).error).toMatch(/must live under/);
    });
  });

  describe("gh", () => {
    const api = (...args: string[]) => run("gh:api", "api", ...args);
    const view = (...args: string[]) => run("gh:repo view", "repo", "view", ...args);

    it("allows read-only api fetches and repo view", async () => {
      expect((await api("repos/a/b")).error).toBeUndefined();
      expect((await api("repos/a/b/contents/README.md?ref=main", "--jq", ".content")).error).toBeUndefined();
      expect((await api("repos/a/b/issues?state=open", "--paginate", "-H", "Accept: application/vnd.github+json")).error).toBeUndefined();
      expect((await view("openclaw/openclaw", "--json", "stargazersCount,forks")).error).toBeUndefined();
      expect((await view("a/b", "--json", "forks", "--jq", ".forks")).error).toBeUndefined();
    });

    it("refuses mutations, inputs, fields and odd endpoints", async () => {
      for (const args of [
        ["-X", "DELETE", "repos/a/b"],
        ["--method", "DELETE", "repos/a/b"],
        ["--method=PATCH", "repos/a/b"],
        ["repos/a/b", "-X", "DELETE"],
        ["repos/a/b", "--input", "f"],
        ["repos/a/b", "-f", "name=x"],
        ["repos/a/b", "-F", "name=x"],
        ["repos/a/b", "--field", "name=x"],
        ["repos/a/b", "--raw-field", "name=x"],
        ["repos/a/b", "-H", "Authorization: token x"],
        ["repos/a/b", "--hostname", "evil.example"],
        ["user"],
        ["graphql"],
        ["repos/a/b/../../user"],
        ["repos/a/b", "repos/c/d"],
        [],
      ]) {
        expect((await api(...args)).error, args.join(" ")).toBeTruthy();
      }
      expect((await view("--web", "a/b")).error).toMatch(/not allowlisted/);
      expect((await view("a/b", "--web")).error).toMatch(/not allowlisted/);
      expect((await view("https://github.com/a/b")).error).toMatch(/not allowed/);
      expect((await view()).error).toMatch(/positional/);
    });
  });

  describe("curl", () => {
    const curl = (...args: string[]) => run("curl:-sL --max-time 15", ...args);
    it("allows exactly one allowlisted URL; -L cannot be combined with extra args", async () => {
      expect((await curl("-sL", "--max-time", "15", "https://api.github.com/repos/a/b")).error).toBeUndefined();
      expect((await curl("-sL", "--max-time", "15", "https://api.github.com/x", "https://evil.example/y")).error).toMatch(/exactly one/);
      expect((await curl("-sL", "--max-time", "15", "https://api.github.com/x", "-o", "/tmp/x")).error).toMatch(/exactly one/);
      expect((await curl("-sL", "--max-time", "15", "-K", "/tmp/cfg", "https://api.github.com/x")).error).toMatch(/exactly one/);
      expect((await curl("-sL", "--max-time", "15", "--next", "https://evil.example/y")).error).toMatch(/exactly one/);
      expect((await curl("-sL", "https://api.github.com/x")).error).toMatch(/pinned/);
    });

    it("arbitrary-https entry permits exactly one https URL GET, no extra flags, sibling of the github pin (pibot fleet Oct 20)", async () => {
      const curl20 = (...args: string[]) => run("curl:-sL --max-time 20", ...args);
      expect((await curl20("-sL", "--max-time", "20", "https://www.ai-first.company/")).error).toBeUndefined();
      expect((await curl20("-sL", "--max-time", "20", "http://insecure.example/x")).error).toMatch(/exactly one/);
      expect((await curl20("-sL", "--max-time", "20", "https://a.example/x", "-H", "Cookie: x")).error).toMatch(/exactly one/);
      expect((await curl20("-sL", "-o", "/tmp/x", "https://a.example/x")).error).toMatch(/pinned|exactly one/);
    });
  });

  describe("agent-browser posting loop (--cdp 9240 pin)", () => {
    const ab = (...args: string[]) => run("agent-browser:--cdp 9240", ...args);

    it("requires the --cdp 9240 pin prefix; bare calls and other ports are refused", async () => {
      expect((await ab("open", "https://x.com/home")).error).toMatch(/pinned to --cdp 9240/);
      expect((await ab("--cdp", "9222", "open", "https://x.com/home")).error).toMatch(/pinned to --cdp 9240/);
    });

    it("runs the posting loop verbatim, args untouched", async () => {
      const ok: string[][] = [
        ["--cdp", "9240", "--session", "ab12cd", "open", "https://x.com/compose/post"],
        ["--cdp", "9240", "--session", "ab12cd", "snapshot", "-i"],
        ["--cdp", "9240", "snapshot", "-d", "3", "-s", "[data-testid='toolBar']"],
        ["--cdp", "9240", "click", "@e5"],
        ["--cdp", "9240", "type", "@e3", "- hello from the vault"], // tweet copy may start with a dash
        ["--cdp", "9240", "fill", "@e3", "It's live — read on"],
        ["--cdp", "9240", "press", "Enter"],
        ["--cdp", "9240", "get", "text", "@e9"],
        ["--cdp", "9240", "get", "url"],
        ["--cdp", "9240", "is", "visible", "@e2"],
        ["--cdp", "9240", "wait", "500"],
        ["--cdp", "9240", "wait", "@e7"],
        ["--cdp", "9240", "keyboard", "type", "done"],
        ["--cdp", "9240", "scroll", "down", "300"],
        ["--cdp", "9240", "tab", "new", "https://x.com/intent/post?text=hi"],
        ["--cdp", "9240", "screenshot", "shots/post.png"],
        ["--cdp", "9240", "--json", "get", "title"],
      ];
      for (const args of ok) {
        const r = await ab(...args);
        expect(r.error, args.join(" ")).toBeUndefined();
        expect(r.argv.slice(1)).toEqual(args);
      }
    });

    it("refuses everything outside the posting loop", async () => {
      const bad: string[][] = [
        ["--cdp", "9240", "eval", "navigator.webdriver"],
        ["--cdp", "9240", "chat", "post to x"],
        ["--cdp", "9240", "batch", "open", "https://x.com"],
        ["--cdp", "9240", "upload", "input[type=file]", "/tmp/f.zip"],
        ["--cdp", "9240", "download", "@e1", "/tmp/f.zip"],
        ["--cdp", "9240", "pdf", "/tmp/f.pdf"],
        ["--cdp", "9240", "connect", "9240"],
        ["--cdp", "9240", "cookies", "get"],
        ["--cdp", "9240", "storage", "local"],
        ["--cdp", "9240", "auth", "save", "x"],
        ["--cdp", "9240", "set", "viewport", "100", "100"],
        ["--cdp", "9240", "network", "requests"],
        ["--cdp", "9240", "clipboard", "read"],
        ["--cdp", "9240", "record", "start", "/tmp/f.webm"],
        ["--cdp", "9240", "trace", "start"],
        ["--cdp", "9240", "dashboard", "start"],
        ["--cdp", "9240", "tab", "close"],
        ["--cdp", "9240", "open", "http://insecure.example/x"],
        ["--cdp", "9240", "open", "file:///etc/passwd"],
        ["--cdp", "9240", "--args", "--no-sandbox", "open", "https://x.com"],
        ["--cdp", "9240", "--proxy", "http://user:pass@1.2.3.4", "open", "https://x.com"],
        ["--cdp", "9240", "--user-agent", "evil", "open", "https://x.com"],
        ["--cdp", "9240", "screenshot", "/tmp/evil.png"],
        ["--cdp", "9240", "screenshot", "skills/x.png"],
        ["--cdp", "9240", "get", "bogus", "@e1"],
        ["--cdp", "9240", "is", "bogus", "@e1"],
        ["--cdp", "9240", "snapshot", "--annotate"],
        ["--cdp", "9240", "scroll", "diagonal"],
        ["--cdp", "9240", "keyboard", "type"],
      ];
      for (const args of bad) {
        const r = await ab(...args);
        expect(r.error, args.join(" ")).toBeDefined();
      }
    });
  });
});

describe("exec plugin tool", () => {
  it("classifies actual pinned Groq parts exec_run failures without forwarding wrapper replacement prose", async () => {
    const dir = testTmpDir("pibot-groq-exec-");
    const bin = path.join(dir, "mock-python3");
    const pin = path.join(os.homedir(), ".agents/skills/groq-parts/scripts/groq_parts.py");
    const cases = [
      ["blocked: blocked: Groq says Invalid API Key (401) — get a fresh key SECRET_PAYLOAD", "auth", "action=inspect-source rotation=source-unresolved"],
      ["blocked: Groq rate limit (429) — wait SECRET_PAYLOAD", "quota", "action=wait rotation=not-warranted"],
      ["blocked: transcription call failed (403) SECRET_PAYLOAD", "access-refused", "action=investigate rotation=not-warranted"],
      ["blocked: GROQ_API_KEY missing SECRET_PAYLOAD", "credential-missing", "action=setup-manual rotation=not-warranted"],
      ["HTTP Error 401: Unauthorized. Get a fresh API key SECRET_PAYLOAD", "auth", "action=inspect-source rotation=source-unresolved"],
      ["HTTP Error 429: Too Many Requests SECRET_PAYLOAD", "quota", "action=wait rotation=not-warranted"],
      ["HTTP Error 403: Forbidden SECRET_PAYLOAD", "access-refused", "action=investigate rotation=not-warranted"],
      ["URLError: connection failed SECRET_PAYLOAD", "network", "action=investigate rotation=not-warranted"],
      ["EOFError: stdin required SECRET_PAYLOAD", "stdin-unavailable", "action=none rotation=not-warranted"],
      ["refused: local limit reached SECRET_PAYLOAD", "refusal", "action=none rotation=not-warranted"],
      ["Invalid API key; get a fresh key SECRET_PAYLOAD", "unknown", "action=none rotation=not-warranted"],
    ] as const;
    try {
      for (const [wrapperText, category, disposition] of cases) {
        fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '${wrapperText}' ${wrapperText.startsWith("blocked:") ? "" : ">&2"}\nexit 1\n`);
        fs.chmodSync(bin, 0o755);
        const { pi, tools } = captureTools();
        factoryOf(execPlugin({ workspace: dir, agentDir: dir, allowlist: [
          { bin, pin: [pin], allowPositionalRe: /^[^-]/, positionals: { min: 1, max: 1 } },
        ] }))(pi);
        const result = await tools.get("exec_run")!.execute(`groq-${category}`, { argv: [bin, pin, "audio.m4a"] });
        const text = result.content[0].text;
        expect(result.details.ok).toBe(false);
        expect(text).toContain("service=groq-parts-exec");
        expect(text).toContain(`executor=${path.basename(dir)}`);
        expect(text).toContain(`source=${category === "credential-missing" ? "none" : "unknown"}`);
        expect(text).toContain(`category=${category}`);
        expect(text).toContain(disposition);
        expect(text).toMatch(/at=\d{4}-\d\d-\d\dT/);
        expect(text).not.toContain("SECRET_PAYLOAD");
        expect(text).not.toContain("fresh key");
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("scopes a timeout to Groq parts even when a sibling command succeeded", async () => {
    const dir = testTmpDir("pibot-groq-exec-");
    const bin = path.join(dir, "mock-python3");
    const pin = path.join(os.homedir(), ".agents/skills/groq-parts/scripts/groq_parts.py");
    try {
      fs.writeFileSync(bin, "#!/bin/sh\nsleep 1\n");
      fs.chmodSync(bin, 0o755);
      const { pi, tools } = captureTools();
      factoryOf(execPlugin({ workspace: dir, agentDir: dir, timeoutMs: 20, allowlist: [
        { bin: "/bin/echo" },
        { bin, pin: [pin], allowPositionalRe: /^[^-]/, positionals: { min: 1, max: 1 } },
      ] }))(pi);
      const sibling = await tools.get("exec_run")!.execute("sibling", { argv: ["/bin/echo", "ok"] });
      expect(sibling.details.ok).toBe(true);
      const result = await tools.get("exec_run")!.execute("groq-timeout", { argv: [bin, pin, "audio.m4a"] });
      expect(result.details.ok).toBe(false);
      expect(result.content[0].text).toContain("service=groq-parts-exec");
      expect(result.content[0].text).toContain("source=unknown");
      expect(result.content[0].text).toContain("category=timeout");
      expect(result.content[0].text).toContain("rotation=not-warranted");
      expect(result.content[0].text).not.toContain("sibling");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("registers exec_run and runs an allowlisted command end-to-end", async () => {
    const dir = testTmpDir("pibot-exec-tool-");
    try {
      const { pi, tools } = captureTools();
      factoryOf(execPlugin({ workspace: dir, agentDir: dir, allowlist: [{ bin: "/bin/echo" }], timeoutMs: 5_000 }))(pi);
      expect(tools.has("exec_run")).toBe(true);
      const res = await tools.get("exec_run")!.execute("t1", { argv: ["/bin/echo", "hello-exec"] });
      expect(res.details.ok).toBe(true);
      expect(res.content[0].text).toContain("exit 0");
      expect(res.content[0].text).toContain("hello-exec");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports non-zero exits with captured output instead of throwing", async () => {
    const dir = testTmpDir("pibot-exec-tool-");
    try {
      const { pi, tools } = captureTools();
      factoryOf(execPlugin({ workspace: dir, agentDir: dir, allowlist: [{ bin: "/bin/sh" }], timeoutMs: 5_000 }))(pi);
      const res = await tools.get("exec_run")!.execute("t1", { argv: ["/bin/sh", "-c", "exit 3"] });
      expect(res.details.ok).toBe(false);
      expect(res.content[0].text).toContain("exit 3");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
  it("groq-parts pin: pin-only wrapper takes exactly one existing-file positional; dash args refused", async () => {
    const dir = testTmpDir("pibot-groq-");
    const py = path.join(dir, "fake-py");
    fs.writeFileSync(py, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(py, 0o755);
    const pin = path.join(os.homedir(), ".agents/skills/groq-parts/scripts/groq_parts.py");
    const allowBB: ExecAllowEntry[] = [
      { bin: py, pin: [pin], allowPositionalRe: /^[^-]/, positionals: { min: 1, max: 1 } },
    ];
    const deps = { workspace: dir, agentDir: dir };
    const ok = await resolveExec([py, pin, "/Users/x/chalmers.m4a"], deps, allowBB);
    expect(ok.error).toBeUndefined();
    const dash = await resolveExec([py, pin, "x.m4a", "--model", "whisper-large-v3-turbo"], deps, allowBB);
    expect(dash.error).toMatch(/flag-like/);
    const twoPos = await resolveExec([py, pin, "a.m4a", "b.m4a"], deps, allowBB);
    expect(twoPos.error).toMatch(/positional/);
  });

  it("vtt-text pin: exactly one file positional, no flags, mirrored to production allowlist", async () => {
    const dir = testTmpDir("pibot-vtt-");
    try {
      const py = path.join(dir, "fake-py");
      fs.writeFileSync(py, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(py, 0o755);
      const pin = path.join(os.homedir(), ".agents/skills/vtt-text/scripts/vtt_text.py");
      const prod = DEFAULT_EXEC_ALLOWLIST.find((item) => item.pin?.[0] === pin);
      expect(prod).toBeDefined();
      expect(prod!.positionals).toEqual({ min: 1, max: 1 });
      expect(prod!.allowFlags).toBeUndefined();
      const allow: ExecAllowEntry[] = [
        { bin: py, pin: [pin], allowPositionalRe: /^[^-]/, positionals: { min: 1, max: 1 } },
      ];
      const deps = { workspace: dir, agentDir: dir };
      const ok = await resolveExec([py, pin, "~/inbox/captions.vtt"], deps, allow);
      expect(ok.error).toBeUndefined();
      const flag = await resolveExec([py, pin, "in.vtt", "--chunk", "6500"], deps, allow);
      expect(flag.error).toMatch(/flag-like/);
      const none = await resolveExec([py, pin], deps, allow);
      expect(none.error).toMatch(/positional/);
      const dashpath = await resolveExec([py, pin, "-o", "out.txt"], deps, allow);
      expect(dashpath.error).toMatch(/flag-like|positional/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });


  it("groq key setup: production allowlist refuses unattended interactive intake and never reports the key invalid", () => {
    const dir = testTmpDir("pibot-groqsetup-");
    try {
      const pin = path.join(os.homedir(), ".agents/skills/groq-parts/scripts/groq_key_setup.py");
      const entry = DEFAULT_EXEC_ALLOWLIST.find((item) => item.pin?.[0] === pin);
      expect(entry).toBeDefined();
      expect(entry!.validate).toBe(validateGroqKeySetup);
      const deps = { workspace: dir, agentDir: dir };
      for (const args of [[], ["sops"], ["keychain"], ["bogus"]]) {
        const result = entry!.validate!(args, deps);
        expect("error" in result).toBe(true);
        const error = (result as { error: string }).error;
        expect(error).toContain("service=groq-key-setup");
        expect(error).toContain(`executor=${path.basename(dir)}`);
        expect(error).toContain("source=unknown");
        expect(error).toContain("category=setup-intake-interactive");
        expect(error).toContain("rotation=not-warranted");
        expect(error).toMatch(/not an authentication result/i);
        expect(error).toMatch(/NOT thereby shown to be invalid/i);
        expect(error).toMatch(/owner-initiated terminal session/i);
      }
      const status = entry!.validate!(["status"], deps);
      expect("error" in status).toBe(true);
      expect((status as { error: string }).error).toContain("category=noninteractive-probe-refused");
      expect((status as { error: string }).error).toContain("rotation=not-warranted");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const python3 = (() => {
    try {
      return execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim() || null;
    } catch {
      return null;
    }
  })();

  it.skipIf(!python3)("production resolution refuses key-setup before any spawn for bare and absolute interpreter argv", async () => {
    const dir = testTmpDir("pibot-groqsetup-");
    try {
      const pin = path.join(os.homedir(), ".agents/skills/groq-parts/scripts/groq_key_setup.py");
      for (const interpreter of ["python3", python3!]) {
        const result = await resolveExec([interpreter, pin], { workspace: dir, agentDir: dir }, DEFAULT_EXEC_ALLOWLIST);
        expect(result.argv).toEqual([]);
        const error = result.error ?? "";
        expect(error).toContain("service=groq-key-setup");
        expect(error).toContain("category=setup-intake-interactive");
        expect(error).toContain("rotation=not-warranted");
        expect(error).toMatch(/not an authentication result/i);
        expect(error).toMatch(/NOT thereby shown to be invalid/i);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

describe('exec trace tools', () => {
  it('reports an unavailable audit and never starts the command', async () => {
    const dir = testTmpDir('exec-audit-unavailable-');
    try {
      const allowlist = makeFakeBins(dir);
      fs.writeFileSync(path.join(dir, 'runtime'), 'not a directory');
      const { pi, tools } = captureTools();
      factoryOf(execPlugin({ agentDir: dir, workspace: dir, allowlist }))(pi);
      const result = await tools.get('exec_run')!.execute('call-no-audit', { argv: [allowlist[0].bin] });
      expect(result.details.ok).toBe(false);
      expect(result.content[0].text).toContain('command not started');
      expect(JSON.parse(result.content[0].text.split('exec receipt: ')[1]))
        .toMatchObject({ callId: 'call-no-audit', auditRecorded: false });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('registers private audit search and confined output reader, and traces refusals', async () => {
    const dir = testTmpDir('exec-audit-tools-');
    try {
      const { pi, tools } = captureTools();
      factoryOf(execPlugin({ agentDir: dir, workspace: dir, allowlist: [] }))(pi);
      expect(tools.has('exec_audit_search')).toBe(true);
      expect(tools.has('exec_result_read')).toBe(true);
      const refusal = await tools.get('exec_run')!.execute('call-youtube', { argv: ['/bin/echo', 'https://youtube.com/shorts/N8mV_E3IcZU?token=SECRET'], taskId: 'task-short' });
      const receipt = JSON.parse(refusal.content[0].text.split('exec receipt: ')[1]);
      expect(receipt).toEqual({ agent: path.basename(dir), callId: 'call-youtube', taskId: 'task-short', auditRecorded: true });
      expect(refusal.content[0].text).not.toContain('SECRET');

      const rows = await tools.get('exec_audit_search')!.execute('search', { query: 'task-short' });
      expect(rows.content[0].text).toContain('refused');
      expect(rows.content[0].text).toContain('call-youtube');
      expect(rows.content[0].text).not.toContain('SECRET');
      const denied = await tools.get('exec_result_read')!.execute('read', { path: '../../agent.json' });
      expect(denied.details.ok).toBe(false);
      fs.mkdirSync(path.join(dir, 'runtime', 'artifacts'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'runtime', 'artifacts', 'captions.txt'), 'x'.repeat(100));
      const page = await tools.get('exec_result_read')!.execute('read', { path: 'captions.txt', offset: 40, limit: 20 });
      const extract = JSON.parse(page.content[0].text);
      expect(extract).toMatchObject({ path: 'captions.txt', totalBytes: 100, offset: 40, bytes: 20, truncated: true, nextOffset: 60 });
      expect(extract.content).toBe('x'.repeat(20));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('exec outcome audit', () => {
  it('records actual success and failure while keeping stdout out of the audit', async () => {
    const dir = testTmpDir('exec-outcomes-');
    try {
      const script = path.join(dir, 'exit-two'); fs.writeFileSync(script, '#!/bin/sh\nexit 2\n'); fs.chmodSync(script, 0o700);
      const { pi, tools } = captureTools();
      factoryOf(execPlugin({ agentDir: dir, workspace: dir, allowlist: [{ bin: '/bin/echo' }, { bin: script }] }))(pi);
      await tools.get('exec_run')!.execute('ok', { argv: ['/bin/echo', 'PRIVATE_STDOUT'], taskId: 'outcome' });
      await tools.get('exec_run')!.execute('bad', { argv: [script], taskId: 'outcome' });
      const raw = fs.readFileSync(path.join(dir, 'runtime', 'exec-audit.jsonl'), 'utf8');
      expect(raw).not.toContain('PRIVATE_STDOUT');
      const rows = raw.trim().split('\n').map((s) => JSON.parse(s));
      expect(rows.map((r) => r.outcome)).toEqual(['started', 'succeeded', 'started', 'failed']);
      expect(rows[3].exitCode).toBe(2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('never starts a command when the audit boundary is unsafe', async () => {
    const dir = testTmpDir('exec-fail-closed-');
    const other = testTmpDir('exec-symlink-');
    try {
      fs.symlinkSync(other, path.join(dir, 'runtime'));
      const marker = path.join(dir, 'should-not-exist');
      const script = path.join(dir, 'marker-script'); fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`); fs.chmodSync(script, 0o700);
      const { pi, tools } = captureTools();
      factoryOf(execPlugin({ agentDir: dir, workspace: dir, allowlist: [{ bin: script }] }))(pi);
      const result = await tools.get('exec_run')!.execute('unsafe', { argv: [script] });
      expect(result.details.ok).toBe(false); expect(fs.existsSync(marker)).toBe(false);
      expect(fs.readdirSync(other)).toEqual([]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
  });
});

describe("yt-dlp impersonation flags", () => {
  it("allows --list-impersonate-targets and a client-token --impersonate value", async () => {
    const dir = testTmpDir("execytimp-");
    try {
      const allow = DEFAULT_EXEC_ALLOWLIST.filter((e) => e.bin === "yt-dlp");
      const list = await resolveExec(["yt-dlp", "--list-impersonate-targets"], { agentDir: dir, workspace: dir }, allow);
      expect(list.error).toBeUndefined();
      const one = await resolveExec(["yt-dlp", "--skip-download", "--impersonate", "chrome", "https://youtu.be/N8mV_E3IcZU"], { agentDir: dir, workspace: dir }, allow);
      expect(one.error).toBeUndefined();
      const withOs = await resolveExec(["yt-dlp", "--impersonate=chrome:macos", "--list-subs", "https://youtu.be/N8mV_E3IcZU"], { agentDir: dir, workspace: dir }, allow);
      expect(withOs.error).toBeUndefined();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("still refuses an impersonate value that is not a client token", async () => {
    const dir = testTmpDir("execytimp-");
    try {
      const allow = DEFAULT_EXEC_ALLOWLIST.filter((e) => e.bin === "yt-dlp");
      const bad = await resolveExec(["yt-dlp", "--impersonate", "chrome; rm -rf /", "https://youtu.be/x"], { agentDir: dir, workspace: dir }, allow);
      expect(bad.error).toMatch(/value for --impersonate is not allowed/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("yt-dlp browser-cookie flags (owner-approved 2026-11-23)", () => {
  const IG = "https://www.instagram.com/p/CODWFDYHEg4/";
  const run = (dir: string, ...args: string[]) =>
    resolveExec(["yt-dlp", ...args], { agentDir: dir, workspace: dir }, DEFAULT_EXEC_ALLOWLIST.filter((e) => e.bin === "yt-dlp"));

  it("allows --cookies-from-browser for chrome|safari|firefox only", async () => {
    const dir = testTmpDir("ytck-browser-");
    try {
      for (const b of ["chrome", "safari", "firefox"]) {
        expect((await run(dir, "--skip-download", "--cookies-from-browser", b, "-J", IG)).error, b).toBeUndefined();
        expect((await run(dir, `--cookies-from-browser=${b}`, "-J", IG)).error, b).toBeUndefined();
      }
      for (const bad of ["chromium", "edge", "chrome:Default", "chrome+gnomekeyring", "", "/tmp/x"]) {
        expect((await run(dir, "--cookies-from-browser", bad, IG)).error, bad).toMatch(/value for --cookies-from-browser/);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("bounds --cookies to a file the agent owns, and refuses the jar dump", async () => {
    const dir = testTmpDir("ytck-file-");
    try {
      fs.mkdirSync(path.join(dir, "media"), { recursive: true });
      fs.writeFileSync(path.join(dir, "media", "ig-cookies.txt"), "# Netscape HTTP Cookie File\n");
      expect((await run(dir, "--skip-download", "--cookies", "media/ig-cookies.txt", "-J", IG)).error).toBeUndefined();
      expect((await run(dir, "--skip-download", `--cookies=${path.join(dir, "media", "ig-cookies.txt")}`, "-J", IG)).error).toBeUndefined();
      for (const bad of ["/tmp/c.txt", "../c.txt", "~/c.txt", "scripts/c.txt"]) {
        expect((await run(dir, "--cookies", bad, IG)).error, bad).toMatch(/--cookies must name a cookie file under/);
      }
      // yt-dlp writes the loaded browser jar back into --cookies: that combination would hand the
      // agent a plaintext copy of the browser session, so it is refused even with an in-tree path.
      expect((await run(dir, "--cookies", "media/ig-cookies.txt", "--cookies-from-browser", "chrome", "-J", IG)).error)
        .toMatch(/--cookies together with --cookies-from-browser/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("yt-dlp description metadata flag", () => {
  it("allowlists --write-description for https URLs (workspace-relative outputs)", async () => {
    const dir = testTmpDir("yt-desc-");
    try {
      const allow = DEFAULT_EXEC_ALLOWLIST.filter((e) => e.bin === "yt-dlp");
      const r = await resolveExec(["yt-dlp", "--skip-download", "--write-description", "--write-subs", "https://www.youtube.com/watch?v=N8mV_E3IcZU"], { agentDir: dir, workspace: dir }, allow);
      expect(r.error).toBeUndefined();
      expect(r.argv).toContain("--write-description");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("yt-dlp simulate-control flags", () => {
  it("allowlists --no-simulate plus other benign fetch-mode flags", async () => {
    const dir = testTmpDir("yt-sim-");
    try {
      const allow = DEFAULT_EXEC_ALLOWLIST.filter((e) => e.bin === "yt-dlp");
      const r = await resolveExec(["yt-dlp", "--skip-download", "--no-simulate", "--ignore-config", "--write-subs", "--print", "title", "https://youtu.be/N8mV_E3IcZU"], { agentDir: dir, workspace: dir }, allow);
      expect(r.error).toBeUndefined();
      expect(r.argv).toContain("--no-simulate");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("publication preflight at the real exec boundary", () => {
  it("reports the pinned browser route's missing upload capability", () => {
    const capability = browserUploadCapability(DEFAULT_EXEC_ALLOWLIST);
    expect(capability.available).toBe(false);
    expect(capability.boundary).toBe("exec:agent-browser --cdp 9240");
    expect(capability.detail).toContain("no upload subcommand");
    expect(browserUploadCapability([{ bin: "agent-browser" }]).detail).toContain("pinned to --cdp 9240");
    expect(browserUploadCapability([]).detail).toContain("no agent-browser entry");
  });

  it("blocks a native-video promise before dispatch and never calls publish", async () => {
    const dir = testTmpDir("pibot-pub-boundary-");
    try {
      const media = path.join(dir, "clip.mp4");
      fs.writeFileSync(media, "mp4");
      const { pi, tools } = captureTools();
      factoryOf(execPlugin({ workspace: dir, agentDir: dir }))(pi);
      expect(tools.has("publication_preflight")).toBe(true);
      const result = await tools.get("publication_preflight")!.execute("p", {
        mediaPath: media,
        caption: "exact approved caption",
        destination: "x",
        approvalStatus: "approved",
        claimedLifecycle: "activated",
        deliveredToChat: true,
      });
      const report = JSON.parse(result.content[0].text);
      expect(report.ok).toBe(false);
      expect(report.dispatchable).toBe(false);
      expect(report.lifecycle).toBe("activated");
      expect(report.blockers.join(" ")).toContain("retained as work evidence");
      expect(report.delivery).toBe("delivered_to_chat");
      expect(report.blocker).toContain("no upload subcommand");
      expect(report.intent.caption).toBe("exact approved caption");
      expect(report.intent.captionSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("a missing allowlist entry is a permission boundary, not an activated capability", async () => {
    const dir = testTmpDir("pibot-pub-boundary-");
    try {
      const media = path.join(dir, "clip.mp4");
      fs.writeFileSync(media, "mp4");
      const { pi, tools } = captureTools();
      factoryOf(execPlugin({ workspace: dir, agentDir: dir, allowlist: [{ bin: "/bin/echo" }] }))(pi);
      const result = await tools.get("publication_preflight")!.execute("p", {
        mediaPath: media,
        caption: "exact approved caption",
        destination: "x",
        approvalStatus: "approved",
        claimedLifecycle: "staged",
      });
      const report = JSON.parse(result.content[0].text);
      expect(report.ok).toBe(false);
      expect(report.dispatchable).toBe(false);
      expect(report.lifecycle).toBe("staged");
      expect(report.blockers.join(" ")).toContain("retained as work evidence");
      expect(report.blocker).toContain("no agent-browser entry");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
