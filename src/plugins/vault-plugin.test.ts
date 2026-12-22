import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { vaultPlugin } from "./vault-plugin.js";

function factoryOf(ext: InlineExtension): (pi: ExtensionAPI) => void {
  return typeof ext === "function" ? ext : ext.factory;
}

type CapturedTool = ToolDefinition & { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details: Record<string, unknown> }> };

function captureTools(): { pi: ExtensionAPI; tools: Map<string, CapturedTool> } {
  const tools = new Map<string, CapturedTool>();
  const pi = {
    registerTool: (t: ToolDefinition) => tools.set(t.name, t as CapturedTool),
    registerCommand: vi.fn(),
    on: vi.fn(),
  } as unknown as ExtensionAPI;
  return { pi, tools };
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

const DAILY_TEMPLATE = [
  "---",
  "date: 2026-11-14",
  "tags:",
  "  - daily",
  "---",
  "",
  "# 2026-11-14",
  "",
  "## Log",
  "",
  "- 08:00 existing entry",
  "",
  "## Projects",
  "",
  "- untouched project note",
  "",
].join("\n");

describe("vault plugin", () => {
  let vaultDir: string;
  let outsideDir: string;

  beforeEach(() => {
    vaultDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pibot-vault-")));
    outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pibot-outside-")));
  });

  afterEach(() => {
    fs.rmSync(vaultDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it("discovers newly written content from a fresh instance without shell access", async () => {
    const first = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(first.pi);
    await first.tools.get("vault_write")!.execute("w", { path: "Sources/browser.md", content: "# Browser survey\nComet and Dia" });
    const fresh = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(fresh.pi);
    const result = await fresh.tools.get("vault_search")!.execute("s", { query: "comet" });
    expect(result.content[0].text).toContain("Sources/browser.md");
    expect(result.content[0].text).toContain('"complete":true');
  });

  it("search denies escaped scopes and skips hidden directories and symlinks", async () => {
    fs.writeFileSync(path.join(outsideDir, "secret.md"), "needle");
    fs.symlinkSync(outsideDir, path.join(vaultDir, "escape"));
    fs.mkdirSync(path.join(vaultDir, ".private"));
    fs.writeFileSync(path.join(vaultDir, ".private/hidden.md"), "needle");
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const refused = await tools.get("vault_search")!.execute("s", { query: "needle", path: "../" });
    expect(refused.details.ok).toBe(false);
    const result = await tools.get("vault_search")!.execute("s", { query: "needle" });
    expect(result.content[0].text).not.toContain("secret.md");
    expect(result.content[0].text).not.toContain("hidden.md");
  });

  it("reports bounded results and permits a narrower live search", async () => {
    fs.mkdirSync(path.join(vaultDir, "Sources"));
    for (let i = 0; i < 32; i++) fs.writeFileSync(path.join(vaultDir, `Sources/note-${i}.md`), "needle");
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const result = await tools.get("vault_search")!.execute("s", { query: "needle" });
    const report = JSON.parse(result.content[0].text);
    expect(report.matches).toHaveLength(30);
    expect(report.complete).toBe(false);
    expect(report.nextOffset).toBeGreaterThan(0);
    expect(report.next).toContain("same query/path");
    const narrow = await tools.get("vault_search")!.execute("s", { query: "note-31", path: "Sources" });
    expect(JSON.parse(narrow.content[0].text).matches[0].path).toBe("Sources/note-31.md");
  });

  it("continues beyond the byte cap instead of rescanning the first prefix", async () => {
    const sources = path.join(vaultDir, "Sources");
    fs.mkdirSync(sources);
    for (let i = 0; i < 48; i++) fs.writeFileSync(path.join(sources, `filler-${i}.md`), "unrelated ".repeat(22_000));
    // Choose the last actual enumeration entry, not an assumed alphabetical order.
    const names: string[] = [];
    for await (const entry of await fs.promises.opendir(sources)) names.push(entry.name);
    const target = names.at(-1)!;
    fs.writeFileSync(path.join(sources, target), "# Needle — the desired talk\nhttps://example.com/talk");
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const search = tools.get("vault_search")!;
    const first = JSON.parse((await search.execute("s", { path: "Sources", query: "needle" })).content[0].text);
    expect(first).toMatchObject({ complete: false, matches: [], offset: 0 });
    expect(first.nextOffset).toBeGreaterThan(0);
    const next = JSON.parse((await search.execute("s", { path: "Sources", query: "needle", offset: first.nextOffset })).content[0].text);
    expect(next).toMatchObject({ complete: false, pageComplete: true, nextOffset: null });
    expect(next.matches.map((m: { path: string }) => m.path)).toEqual([`Sources/${target}`]);
    expect(next.bytes).toBeLessThan(8 * 1024 * 1024);
  });

  it("continues nested result-limit pages without duplicating or losing unchanged files", async () => {
    fs.mkdirSync(path.join(vaultDir, "Sources", "nested"), { recursive: true });
    for (let i = 0; i < 35; i++) fs.writeFileSync(path.join(vaultDir, "Sources", "nested", `note-${i}.md`), "needle");
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const first = JSON.parse((await tools.get("vault_search")!.execute("s", { query: "needle" })).content[0].text);
    const second = JSON.parse((await tools.get("vault_search")!.execute("s", { query: "needle", offset: first.nextOffset })).content[0].text);
    expect(first.matches).toHaveLength(30);
    expect(second.matches).toHaveLength(5);
    expect(new Set([...first.matches, ...second.matches].map(m => m.path)).size).toBe(35);
    expect(second).toMatchObject({ complete: false, pageComplete: true, nextOffset: null });
  });

  it("host-continues empty pages for Knower and keeps strict per-page limits", async () => {
    const sources = path.join(vaultDir, "Sources");
    fs.mkdirSync(sources);
    for (let i = 0; i < 48; i++) fs.writeFileSync(path.join(sources, `filler-${i}.md`), "unrelated ".repeat(22_000));
    const names: string[] = [];
    for await (const entry of await fs.promises.opendir(sources)) names.push(entry.name);
    const target = names.at(-1)!;
    fs.writeFileSync(path.join(sources, target), "needle https://example.com/talk");
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir, emptySearchPages: 6 }))(pi);
    const result = JSON.parse((await tools.get("vault_search")!.execute("s", { path: "Sources", query: "needle" })).content[0].text);
    expect(result.matches[0].path).toBe(`Sources/${target}`);
    expect(result.pagesScanned).toBe(2);
    expect(result.pageOffsets[1]).toBeGreaterThan(result.pageOffsets[0]);
    expect(result).toMatchObject({ complete: true, skipped: 0, nextOffset: null });
    expect(result.bytes).toBeGreaterThan(8 * 1024 * 1024);
    expect(result.pageLimits).toEqual({ bytes: 8 * 1024 * 1024, entries: 5000, ms: 2000, maxPages: 6 });
  });

  it("matches typographic recalled titles and refuses invalid or saved-search offsets", async () => {
    fs.writeFileSync(path.join(vaultDir, "talk.md"), "Let's Open Source the World");
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const search = tools.get("vault_search")!;
    const result = JSON.parse((await search.execute("s", { query: "“Let’s Open Source the World”." })).content[0].text);
    expect(result.matches[0].path).toBe("talk.md");
    for (const offset of [-1, 0.5, 1_000_001]) expect((await search.execute("s", { query: "needle", offset })).details.ok).toBe(false);
    expect((await search.execute("s", { query: "needle", saved: true, offset: 1 })).details.ok).toBe(false);
  });

  it("marks oversized text as incomplete rather than claiming absence", async () => {
    fs.writeFileSync(path.join(vaultDir, "large.md"), "needle".repeat(100));
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir, maxBytes: 20 }))(pi);
    const result = await tools.get("vault_search")!.execute("s", { query: "needle" });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ complete: false, skipped: 1, matches: [] });
  });

  it("registers read, stat, write and section-append tools", () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    expect([...tools.keys()].sort()).toEqual(["vault_log_append", "vault_read", "vault_search", "vault_stat", "vault_write"]);
  });

  it("saved search ranks fresh source notes and excludes nested, hidden and escaped files", async () => {
    fs.mkdirSync(path.join(vaultDir, "Sources", "nested"), { recursive: true });
    fs.mkdirSync(path.join(vaultDir, "Tools"));
    fs.writeFileSync(path.join(vaultDir, "Sources", "artcraft.md"), "# ArtCraft\nPhotoshop InDesign Premiere\nhttps://example.com/talk");
    fs.writeFileSync(path.join(vaultDir, "Sources", "nested", "other.md"), "ArtCraft");
    fs.writeFileSync(path.join(vaultDir, "Sources", ".hidden.md"), "ArtCraft");
    fs.writeFileSync(path.join(outsideDir, "outside.md"), "ArtCraft");
    fs.symlinkSync(path.join(outsideDir, "outside.md"), path.join(vaultDir, "Sources", "escape.md"));
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const result = JSON.parse((await tools.get("vault_search")!.execute("s", { query: "ArtCraft", saved: true })).content[0].text);
    expect(result.matches.map((m: { path: string }) => m.path)).toEqual(["Sources/artcraft.md"]);
    expect(result.matches[0].sha256).toBe(hash(fs.readFileSync(path.join(vaultDir, "Sources", "artcraft.md"), "utf8")));
    expect(result.matches[0].line).toBe(1);
    expect(result.complete).toBe(false); // The escaped file is a coverage gap, not access.
    expect(result.next).toContain("does not establish absence");
  });

  it("vault_write creates parent dirs and writes a new note", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const res = await tools.get("vault_write")!.execute("t1", { path: "Sources/20260901-knowledge-graph-creator.md", content: "---\nsource: x\n---\n# Title" });
    expect(res.details.ok).toBe(true);
    expect(res.details.created).toBe(true);
    const written = path.join(vaultDir, "Sources/20260901-knowledge-graph-creator.md");
    expect(fs.readFileSync(written, "utf8")).toContain("# Title");
    expect(res.content[0].text).toContain("Sources/20260901-knowledge-graph-creator.md");
  });

  it("refuses to overwrite an existing note without an explicit replacement", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    fs.mkdirSync(path.join(vaultDir, "Daily"), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, "Daily/20260901.md"), DAILY_TEMPLATE);
    const res = await tools.get("vault_write")!.execute("t1", { path: "Daily/20260901.md", content: "new" });
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain("vault_log_append");
    expect(fs.readFileSync(path.join(vaultDir, "Daily/20260901.md"), "utf8")).toBe(DAILY_TEMPLATE);
  });

  it("replaces an existing note only with replace:true and the matching sha256", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20260901.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, DAILY_TEMPLATE);
    const noHash = await tools.get("vault_write")!.execute("t1", { path: "Daily/20260901.md", content: "new", replace: true });
    expect(noHash.details.ok).toBe(false);
    const stale = await tools.get("vault_write")!.execute("t1", { path: "Daily/20260901.md", content: "new", replace: true, expectedSha256: hash("something else") });
    expect(stale.details.ok).toBe(false);
    expect(stale.content[0].text).toContain("version conflict");
    expect(fs.readFileSync(file, "utf8")).toBe(DAILY_TEMPLATE);
    const ok = await tools.get("vault_write")!.execute("t1", { path: "Daily/20260901.md", content: "new", replace: true, expectedSha256: hash(DAILY_TEMPLATE) });
    expect(ok.details.ok).toBe(true);
    expect(ok.details.replaced).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("new");
  });

  it("vault_read returns file content with a hash only for a complete view", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    fs.writeFileSync(path.join(vaultDir, "note.md"), "hello vault");
    const res = await tools.get("vault_read")!.execute("t1", { path: "note.md" });
    expect(res.details.ok).toBe(true);
    expect(res.content[0].text).toContain("hello vault");
    expect(res.details.sha256).toBe(hash("hello vault"));
    expect(res.details.truncated).toBe(false);
  });

  it("does not hand out a hash for a truncated read", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    fs.writeFileSync(path.join(vaultDir, "long.md"), `# Long\n\n${"x".repeat(25_000)}`);
    const read = await tools.get("vault_read")!.execute("t1", { path: "long.md" });
    expect(read.details.truncated).toBe(true);
    expect(read.details.sha256).toBeUndefined();
    expect(read.content[0].text).toContain("[truncated");
    const stat = await tools.get("vault_stat")!.execute("t1", { path: "long.md" });
    expect(JSON.parse(stat.content[0].text).sha256).toBe(hash(fs.readFileSync(path.join(vaultDir, "long.md"), "utf8")));
  });

  it("refuses traversal outside the vault for every path tool", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    for (const tool of ["vault_read", "vault_stat", "vault_write", "vault_log_append"]) {
      const res = await tools.get(tool)!.execute("t1", { path: "../outside/secret.md", content: "x", entry: "x" });
      expect(res.details.ok, tool).toBe(false);
      expect(res.content[0].text).toContain("refused");
    }
  });

  it("refuses absolute paths outside the vault", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    for (const requested of ["/etc/passwd", path.join(outsideDir, "note.md")]) {
      const res = await tools.get("vault_write")!.execute("t1", { path: requested, content: "x" });
      expect(res.details.ok).toBe(false);
      expect(res.content[0].text).toContain("refused");
    }
  });

  it("refuses symlink escapes for read, write, stat and append", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const target = path.join(outsideDir, "escape.md");
    fs.writeFileSync(target, "outside");
    const link = path.join(vaultDir, "escape-link.md");
    fs.symlinkSync(target, link);
    expect((await tools.get("vault_read")!.execute("t1", { path: "escape-link.md" })).details.ok).toBe(false);
    expect((await tools.get("vault_stat")!.execute("t1", { path: "escape-link.md" })).details.ok).toBe(false);
    expect((await tools.get("vault_write")!.execute("t1", { path: "escape-link.md", content: "x" })).details.ok).toBe(false);
    expect((await tools.get("vault_log_append")!.execute("t1", { path: "escape-link.md", entry: "x" })).details.ok).toBe(false);
    expect(fs.readFileSync(target, "utf8")).toBe("outside");
  });

  it("refuses the vault root itself", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const res = await tools.get("vault_write")!.execute("t1", { path: ".", content: "x" });
    expect(res.details.ok).toBe(false);
  });

  it("refuses missing files on read", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const res = await tools.get("vault_read")!.execute("t1", { path: "nope.md" });
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain("read failed");
  });

  it("enforces the byte cap on read and write", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir, maxBytes: 16 }))(pi);
    const big = "x".repeat(64);
    const write = await tools.get("vault_write")!.execute("t1", { path: "big.md", content: big });
    expect(write.details.ok).toBe(false);
    fs.writeFileSync(path.join(vaultDir, "big.md"), big);
    const read = await tools.get("vault_read")!.execute("t1", { path: "big.md" });
    expect(read.details.ok).toBe(false);
  });

  it("refuses everything when the vault directory does not exist", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir: path.join(vaultDir, "does-not-exist") }))(pi);
    const res = await tools.get("vault_write")!.execute("t1", { path: "note.md", content: "x" });
    expect(res.details.ok).toBe(false);
  });

  it("appends one section entry and preserves every unrelated byte", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, DAILY_TEMPLATE);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- 08:30 new entry" });
    expect(res.details.ok).toBe(true);
    expect(res.details.appended).toBe(true);
    const expected = DAILY_TEMPLATE.replace("- 08:00 existing entry\n", "- 08:00 existing entry\n- 08:30 new entry\n");
    expect(fs.readFileSync(file, "utf8")).toBe(expected);
  });

  it("skips an identical entry without touching the file", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, DAILY_TEMPLATE);
    const before = fs.statSync(file).mtimeMs;
    const first = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- 08:30 new entry" });
    expect(first.details.duplicate).toBe(false);
    const snapshot = fs.readFileSync(file, "utf8");
    const second = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- 08:30 new entry" });
    expect(second.details.ok).toBe(true);
    expect(second.details.duplicate).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(snapshot);
    expect(fs.statSync(file).mtimeMs).toBeGreaterThanOrEqual(before);
  });

  it("serializes concurrent in-process appends without losing either entry", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, DAILY_TEMPLATE);
    const results = await Promise.all([
      tools.get("vault_log_append")!.execute("a", { path: "Daily/20261114.md", entry: "- 09:00 first" }),
      tools.get("vault_log_append")!.execute("b", { path: "Daily/20261114.md", entry: "- 09:01 second" }),
      tools.get("vault_log_append")!.execute("c", { path: "Daily/20261114.md", entry: "- 09:02 third" }),
    ]);
    expect(results.every((result) => result.details.ok)).toBe(true);
    const text = fs.readFileSync(file, "utf8");
    for (const entry of ["- 09:00 first", "- 09:01 second", "- 09:02 third"]) expect(text).toContain(entry);
    expect(text.startsWith("---\ndate: 2026-11-14")).toBe(true);
    expect(text).toContain("## Projects\n\n- untouched project note\n");
  });

  it("refuses a stale concurrent writer instead of overwriting the winner", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, DAILY_TEMPLATE);
    const version = hash(DAILY_TEMPLATE);
    const results = await Promise.all([
      tools.get("vault_log_append")!.execute("a", { path: "Daily/20261114.md", entry: "- 09:00 winner", expectedSha256: version }),
      tools.get("vault_log_append")!.execute("b", { path: "Daily/20261114.md", entry: "- 09:01 loser", expectedSha256: version }),
    ]);
    expect(results.filter((result) => result.details.ok)).toHaveLength(1);
    const refused = results.find((result) => !result.details.ok)!;
    expect(refused.content[0].text).toContain("version conflict");
    const text = fs.readFileSync(file, "utf8");
    expect(text).toContain("- 09:00 winner");
    expect(text).not.toContain("- 09:01 loser");
  });

  it("refuses to rewrite a file it cannot read completely", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir, maxBytes: 80 }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const oversized = `${DAILY_TEMPLATE}\n${"padding ".repeat(40)}`;
    fs.writeFileSync(file, oversized);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- 09:00 new" });
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain("complete read caps");
    expect(fs.readFileSync(file, "utf8")).toBe(oversized);
  });

  it("refuses a missing section rather than inventing one", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, DAILY_TEMPLATE);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- 09:00 new", section: "Journal" });
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain('section "Journal" not found');
    expect(res.content[0].text).toContain("Log");
    expect(fs.readFileSync(file, "utf8")).toBe(DAILY_TEMPLATE);
  });

  it("creates a note with the section when appending to a missing path", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261115.md", entry: "- 07:00 first" });
    expect(res.details.ok).toBe(true);
    expect(res.details.created).toBe(true);
    expect(fs.readFileSync(path.join(vaultDir, "Daily/20261115.md"), "utf8")).toBe("## Log\n\n- 07:00 first\n");
  });

  it("refuses an append whose merged result would exceed the byte cap", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir, maxBytes: 100 }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const note = `## Log\n\n- ${"x".repeat(77)}\n`;
    expect(Buffer.byteLength(note, "utf8")).toBe(88);
    fs.writeFileSync(file, note);
    const entry = `- ${"y".repeat(28)}`;
    expect(Buffer.byteLength(entry, "utf8")).toBe(30);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry });
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain("exceeds the 100-byte cap");
    expect(fs.readFileSync(file, "utf8")).toBe(note);
    const read = await tools.get("vault_read")!.execute("t1", { path: "Daily/20261114.md" });
    expect(read.details.ok).toBe(true);
  });

  it("allows an append exactly at the cap and refuses the next byte", async () => {
    const note = `## Log\n\n- ${"x".repeat(77)}\n`;
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, note);
    const first = captureTools();
    factoryOf(vaultPlugin({ vaultDir, maxBytes: 119 }))(first.pi);
    const appended = await first.tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: `- ${"y".repeat(28)}` });
    expect(appended.details.ok).toBe(true);
    expect(fs.statSync(file).size).toBe(119);
    const snapshot = fs.readFileSync(file, "utf8");
    const second = await first.tools.get("vault_log_append")!.execute("t2", { path: "Daily/20261114.md", entry: "- z" });
    expect(second.details.ok).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(snapshot);
  });

  it("counts UTF-8 bytes, not characters, at the cap boundary", async () => {
    const note = "## Log\n\n- a\n";
    const entry = "é".repeat(10);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, note);
    const tooSmall = captureTools();
    factoryOf(vaultPlugin({ vaultDir, maxBytes: 32 }))(tooSmall.pi);
    const refused = await tooSmall.tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry });
    expect(refused.details.ok).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(note);

    const exact = captureTools();
    factoryOf(vaultPlugin({ vaultDir, maxBytes: 33 }))(exact.pi);
    const allowed = await exact.tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry });
    expect(allowed.details.ok).toBe(true);
    expect(Buffer.byteLength(fs.readFileSync(file, "utf8"), "utf8")).toBe(33);
    expect(fs.readFileSync(file, "utf8").length).toBeLessThan(33);
  });

  it("refuses a new note whose heading overhead exceeds the cap", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir, maxBytes: 10 }))(pi);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261115.md", entry: "123456789" });
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain("including the heading");
    expect(fs.existsSync(path.join(vaultDir, "Daily/20261115.md"))).toBe(false);
  });

  it("ignores headings inside fenced code and appends to the real section", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const note = [
      "## Notes",
      "",
      "```md",
      "## Log",
      "example only",
      "```",
      "",
      "## Log",
      "",
      "- real entry",
      "",
    ].join("\n");
    fs.writeFileSync(file, note);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- 09:30 after fence" });
    expect(res.details.ok).toBe(true);
    const text = fs.readFileSync(file, "utf8");
    expect(text).toBe(note.replace("- real entry\n", "- real entry\n- 09:30 after fence\n"));
    expect(text).toContain("```md\n## Log\nexample only\n```");
    expect(text.indexOf("- 09:30 after fence")).toBeGreaterThan(text.lastIndexOf("## Log"));
  });

  it("ignores tilde fences and longer outer fences wrapping an example fence", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const note = [
      "#### Examples",
      "",
      "~~~~markdown",
      "```md",
      "## Log",
      "```",
      "~~~~",
      "",
      "## Log",
      "",
      "- real",
      "",
    ].join("\n");
    fs.writeFileSync(file, note);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- after example" });
    expect(res.details.ok).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(note.replace("- real\n", "- real\n- after example\n"));
  });

  it("refuses ambiguous duplicate real headings instead of editing one", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const note = "## Log\n\n- one\n\n## Notes\n\n## Log\n\n- two\n";
    fs.writeFileSync(file, note);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- 09:00 new" });
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text).toContain("ambiguous");
    expect(res.content[0].text).toContain("lines 1, 7");
    expect(fs.readFileSync(file, "utf8")).toBe(note);
  });

  it("preserves CRLF line endings when appending outside a fenced example", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const file = path.join(vaultDir, "Daily/20261114.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const note = "## Notes\r\n\r\n```md\r\n## Log\r\n```\r\n\r\n## Log\r\n\r\n- a\r\n";
    fs.writeFileSync(file, note);
    const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- b" });
    expect(res.details.ok).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe("## Notes\r\n\r\n```md\r\n## Log\r\n```\r\n\r\n## Log\r\n\r\n- a\r\n- b\r\n");
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)("leaves the prior file intact when persistence fails", async () => {
    const { pi, tools } = captureTools();
    factoryOf(vaultPlugin({ vaultDir }))(pi);
    const dir = path.join(vaultDir, "Daily");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "20261114.md");
    fs.writeFileSync(file, DAILY_TEMPLATE);
    fs.chmodSync(dir, 0o500);
    try {
      const res = await tools.get("vault_log_append")!.execute("t1", { path: "Daily/20261114.md", entry: "- 09:00 new" });
      expect(res.details.ok).toBe(false);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(fs.readFileSync(file, "utf8")).toBe(DAILY_TEMPLATE);
  });
});
