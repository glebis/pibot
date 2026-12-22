import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { savedExamples } from "../core/saved-vault-search.js";
import { truncate } from "../core/util.js";

const DEFAULT_MAX_BYTES = 256 * 1024;
// Match typographic apostrophes/quotes in recalled titles without changing token AND semantics.
const searchText = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'");
const READ_CHAR_LIMIT = 20_000;
const DEFAULT_LOG_SECTION = "Log";
/** A lock whose recorded holder is provably gone may be reclaimed after this long. */
const LOCK_STALE_MS = 30_000;
const LOCK_MAX_ATTEMPTS = 3;
/** Vault lock files are hidden so vault_search (which skips dot entries) never indexes them. */
const lockPathFor = (target: string) => path.join(path.dirname(target), `.${path.basename(target)}.pibot.lock`);

export interface VaultPluginDeps {
  /** absolute path to the owner's Obsidian vault; the only accessible root */
  vaultDir: string;
  /** max bytes accepted by vault_read and vault_write */
  maxBytes?: number;
  /** Host-bounded automatic continuation of empty search pages (1–6, default1). */
  emptySearchPages?: number;
}

type ReadSnapshot =
  | { ok: true; text: string; bytes: number; sha256: string }
  | { ok: false; reason: string };

interface Heading {
  /** character offset of the heading line start */
  lineStart: number;
  /** character offset of the heading line end (before the newline) */
  lineEnd: number;
  /** 1-based line number, for ambiguity messages */
  line: number;
  level: number;
  title: string;
}

interface LockHolder {
  pid: number;
  host: string;
  acquiredAt: number;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function isHash(value: string): boolean {
  return /^[a-f0-9]{64}$/i.test(value);
}

/** Per-target in-process queue: concurrent tool calls in this daemon serialize instead of racing. */
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  queues.set(key, next.catch(() => undefined));
  return next;
}

function readLockHolder(lockPath: string): LockHolder | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<LockHolder>;
    if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return undefined;
    return {
      pid: raw.pid,
      host: typeof raw.host === "string" ? raw.host : "unknown",
      acquiredAt: typeof raw.acquiredAt === "number" ? raw.acquiredAt : 0,
    };
  } catch {
    return undefined;
  }
}

function holderIsAlive(holder: LockHolder | undefined): boolean {
  if (!holder) return false;
  if (holder.host !== os.hostname()) return true; // cannot disprove a live holder on another host: never steal
  try {
    process.kill(holder.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Cross-process advisory lock for one vault file. Deliberately conservative: a live
 * holder makes the caller fail closed instead of waiting, and a lock from another host
 * is never stolen. A process that ignores this lock can still race the final rename;
 * the expected-hash precondition is the second line of defence. See the note on
 * cross-process limits in the tool descriptions.
 */
function acquireFileLock(target: string): () => void {
  const lockPath = lockPathFor(target);
  const payload = JSON.stringify({ pid: process.pid, host: os.hostname(), acquiredAt: Date.now() } satisfies LockHolder);
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(lockPath, payload, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = readLockHolder(lockPath);
      const age = Date.now() - (holder?.acquiredAt ?? 0);
      if (holderIsAlive(holder) || age < LOCK_STALE_MS) {
        throw new Error(
          holder?.pid
            ? `another writer (pid ${holder.pid} on ${holder.host}) holds ${path.basename(lockPath)}`
            : `another writer holds ${path.basename(lockPath)}`,
        );
      }
      if (attempt >= LOCK_MAX_ATTEMPTS) throw new Error(`could not reclaim stale lock ${path.basename(lockPath)}`);
      try { fs.unlinkSync(lockPath); } catch { /* another process may have reclaimed it */ }
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const holder = readLockHolder(lockPath);
      if (holder && holder.pid !== process.pid) return; // a takeover must not be undone here
      fs.unlinkSync(lockPath);
    } catch { /* already gone */ }
  };
}

/**
 * Read the whole file under a byte cap. A short/oversized read is never returned as
 * content to be written back: that is exactly how a truncated view becomes a full
 * replacement. O_NOFOLLOW closes the symlink-swap window between confinement and read.
 */
function readComplete(target: string, cap: number): ReadSnapshot {
  let fd: number | undefined;
  try {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return { ok: false, reason: "missing" };
    if (stat.isSymbolicLink()) return { ok: false, reason: "target is a symlink" };
    if (!stat.isFile()) return { ok: false, reason: "target is not a regular file" };
    if (stat.size > cap) return { ok: false, reason: `file is ${stat.size} bytes, complete read caps at ${cap}; refusing to rewrite an incomplete read` };
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) return { ok: false, reason: "target is not a regular file" };
    if (fstat.size > cap) return { ok: false, reason: `file is ${fstat.size} bytes, complete read caps at ${cap}; refusing to rewrite an incomplete read` };
    const buffer = Buffer.alloc(fstat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const read = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    if (offset !== buffer.length) return { ok: false, reason: "short read; refusing to rewrite an incomplete read" };
    if (buffer.includes(0)) return { ok: false, reason: "file contains NUL bytes (not a text note)" };
    return { ok: true, text: buffer.toString("utf8"), bytes: buffer.length, sha256: sha256(buffer) };
  } catch (error) {
    return { ok: false, reason: `read failed: ${String(error)}` };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

/** Temp-file + fsync + rename. A failure before the rename leaves the prior file untouched. */
function writeAtomic(target: string, content: string): void {
  const dir = path.dirname(target);
  const temporary = path.join(dir, `.${path.basename(target)}.${randomUUID()}.tmp`);
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  const mode = existing && existing.isFile() ? existing.mode & 0o777 : 0o600;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", mode);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, target);
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(temporary); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Real ATX headings only: fenced code (``` / ~~~) is skipped so a documented
 * example such as "## Log" is never mistaken for the note's actual section.
 * Fence length and character must match on close, which also handles a longer
 * outer fence wrapping a shorter example fence.
 */
function findHeadings(text: string): Heading[] {
  const headings: Heading[] = [];
  let lineStart = 0;
  let line = 1;
  let fence: { char: string; length: number } | undefined;
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const raw = text.slice(lineStart, lineEnd);
    const content = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(content);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = undefined;
    } else {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
      if (open && (open[1][0] === "~" || !open[2].includes("`"))) {
        fence = { char: open[1][0], length: open[1].length };
      } else {
        const match = /^(#{1,6})[ \t]+(.+?)[ \t]*$/.exec(content);
        if (match) headings.push({ lineStart, lineEnd, line, level: match[1].length, title: match[2].trim() });
      }
    }
    if (newline === -1) break;
    lineStart = newline + 1;
    line++;
  }
  return headings;
}

interface SectionSlice {
  bodyStart: number;
  bodyEnd: number;
  /** true when there is another heading at or above this section's level after it */
  hasNext: boolean;
}

type SectionLookup =
  | { kind: "found"; slice: SectionSlice }
  | { kind: "missing" }
  | { kind: "ambiguous"; lines: number[] };

function findSection(text: string, headings: Heading[], name: string): SectionLookup {
  const wanted = name.trim().toLowerCase();
  const matches = headings.filter((heading) => heading.title.toLowerCase() === wanted);
  if (matches.length === 0) return { kind: "missing" };
  // Two real headings with the same title are two plausible targets. Choosing the
  // first would silently edit the wrong one, so the caller must disambiguate.
  if (matches.length > 1) return { kind: "ambiguous", lines: matches.map((heading) => heading.line) };
  const index = headings.indexOf(matches[0]);
  const heading = matches[0];
  const next = headings.slice(index + 1).find((candidate) => candidate.level <= heading.level);
  let bodyStart = heading.lineEnd;
  if (text[bodyStart] === "\r") bodyStart++;
  if (text[bodyStart] === "\n") bodyStart++;
  return { kind: "found", slice: { bodyStart, bodyEnd: next ? next.lineStart : text.length, hasNext: Boolean(next) } };
}

function entryAlreadyPresent(sectionText: string, entry: string): boolean {
  const normalize = (value: string) => value.replace(/\r\n/g, "\n").split("\n").map((line) => line.trimEnd());
  const haystack = normalize(sectionText);
  const needle = normalize(entry).filter((line, index, all) => !(index === all.length - 1 && line === ""));
  if (needle.length === 0) return false;
  return haystack.some((_, start) => needle.every((line, offset) => (haystack[start + offset] ?? "") === line));
}

type AppendResult =
  | { ok: true; text: string; duplicate: boolean }
  | { ok: false; reason: string };

/**
 * Insert an entry at the end of a named Markdown section without touching any other
 * byte. The section is bounded by the next heading at the same or a higher level.
 * A missing section is an error: inventing a structure is a rewrite, not an append.
 */
function appendToSection(text: string, sectionName: string, entry: string): AppendResult {
  const headings = findHeadings(text);
  const lookup = findSection(text, headings, sectionName);
  if (lookup.kind === "ambiguous") {
    return {
      ok: false,
      reason: `section "${sectionName}" is ambiguous: ${lookup.lines.length} real headings match (lines ${lookup.lines.join(", ")}); refusing to choose one — edit the note so exactly one "${sectionName}" section remains`,
    };
  }
  if (lookup.kind === "missing") {
    const available = headings.map((heading) => heading.title);
    return {
      ok: false,
      reason: available.length
        ? `section "${sectionName}" not found; available sections: ${available.join(", ")}`
        : `section "${sectionName}" not found; the note has no Markdown headings`,
    };
  }
  const slice = lookup.slice;
  const sectionText = text.slice(slice.bodyStart, slice.bodyEnd);
  if (entryAlreadyPresent(sectionText, entry)) return { ok: true, text, duplicate: true };

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const entryText = entry.replace(/\r\n/g, "\n").trim();
  const entryLines = entryText.split("\n").join(eol);
  let insertAt = slice.bodyEnd;
  while (insertAt > slice.bodyStart && /\s/.test(text[insertAt - 1])) insertAt--;

  let inserted: string;
  if (insertAt === slice.bodyStart) {
    // Empty section: keep the heading/newline structure, add a blank line only before a following heading.
    const needsLeading = !(slice.bodyStart > 0 && text[slice.bodyStart - 1] === "\n");
    inserted = `${needsLeading ? eol : ""}${entryLines}${eol}${slice.hasNext ? eol : ""}`;
  } else {
    // Insert after the last non-whitespace byte and let the section's existing trailing
    // whitespace provide the blank line before the next heading.
    const tail = text.slice(insertAt, slice.bodyEnd);
    inserted = `${eol}${entryLines}${tail.includes("\n") ? "" : eol}`;
  }
  return { ok: true, text: text.slice(0, insertAt) + inserted + text.slice(insertAt), duplicate: false };
}

export function vaultPlugin(deps: VaultPluginDeps): InlineExtension {
  const vaultDir = path.resolve(deps.vaultDir);
  const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES;

  /**
   * Resolve a requested path against the vault and refuse anything that does
   * not stay strictly inside it — including `..` traversal, absolute paths
   * outside the vault, and symlink escapes (realpath of the nearest existing
   * ancestor catches symlinked directories; lstat catches symlinked leaves).
   * Returns the resolved absolute path, or null when refused.
   */
  const resolveInsideVault = (requested: string): string | null => {
    if (typeof requested !== "string" || requested.length === 0 || requested.includes("\0")) return null;
    if (!fs.existsSync(vaultDir)) return null;
    const resolved = path.resolve(vaultDir, requested);
    const rel = path.relative(vaultDir, resolved);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    let probe = resolved;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      probe = parent;
    }
    const realVault = fs.realpathSync(vaultDir);
    const real = fs.realpathSync(probe);
    if (real !== realVault && !real.startsWith(realVault + path.sep)) return null;
    const leaf = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (leaf?.isSymbolicLink()) return null;
    return resolved;
  };

  const refuse = (reason: string) => ({ content: [{ type: "text" as const, text: `refused: ${reason}` }], details: { ok: false } });

  return {
    name: "vault-file",
    factory: (pi) => {
      pi.registerTool({
        name: "vault_search",
        label: "Search vault",
        description: "Discover exact vault-relative note paths by case-insensitive words in filenames or text. Use short distinctive keywords, not a whole question: every word must match. Searches live files, not an index. When nextOffset is returned, continue with the same query/path and that offset before claiming absence. Hidden directories and symlinks are excluded.",
        parameters: Type.Object({
          query: Type.String({ minLength: 1, maxLength: 200 }),
          saved: Type.Optional(Type.Boolean({description:"Search only top-level Tools and Sources notes for up to three ranked examples with line, hash and modified time. Do not combine with path."})),
          path: Type.Optional(Type.String({ description: "Vault-relative directory to search; omit for vault root" })),
          offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000, description: "Continuation entry offset from nextOffset; keep the same query and path. Not supported for saved:true." })),
        }),
        async execute(_tcid, params) {
          if (params.saved) {
            if (params.path || params.offset !== undefined) return refuse("saved search has fixed roots and no offset; use a scoped ordinary search for continuation");
            try {
              const data = await savedExamples(vaultDir,params.query,maxBytes);
              return { content:[{type:"text",text:JSON.stringify(data)}],details:{ok:true} };
            } catch { return refuse("saved examples unavailable or query invalid"); }
          }
          const scope = params.path && params.path !== "." ? resolveInsideVault(params.path) : vaultDir;
          if (!scope || !fs.existsSync(scope)) return refuse("search scope must be an existing directory inside the vault");
          const words = searchText(params.query).trim().split(/\s+/).map(word => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean);
          if (!words.length) return refuse("query must contain words");
          const offset = params.offset ?? 0;
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) return refuse("invalid search offset");
          const scanPage = async (offset: number) => {
            const matches: Array<{ path: string; excerpt: string }> = [];
            let entries = 0, bytes = 0, skipped = 0, complete = true;
            let nextOffset: number | null = null;
            const started = Date.now();
            const walk = async (dir: string): Promise<void> => {
              if (!complete) return;
              let handle;
              try {
                handle = await fs.promises.opendir(dir);
                for await (const entry of handle) {
                  entries++;
                  // Resume enumeration without rereading the same first 8MiB. Enumeration itself
                  // stays time-bounded; if the prefix cannot be resumed, return no advancing cursor.
                  if (entries <= offset && Date.now() - started > 2000) { complete = false; break; }
                  if (entries <= offset) {
                    // A directory still needs walking to count the same recursive entry stream.
                    if (!entry.name.startsWith(".") && !entry.isSymbolicLink() && entry.isDirectory()) {
                      const target = resolveInsideVault(path.join(dir, entry.name));
                      if (target) { await walk(target); if (!complete) break; }
                    }
                    continue;
                  }
                  if (entries - offset > 5000 || Date.now() - started > 2000 || matches.length >= 30) { complete = false; nextOffset = entries - 1; break; }
                  if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
                  const target = resolveInsideVault(path.join(dir, entry.name));
                  if (!target) { skipped++; continue; }
                  if (entry.isDirectory()) { await walk(target); if (!complete) break; continue; }
                  if (!entry.isFile() || !/\.(md|txt|mdx)$/i.test(entry.name)) continue;
                  let file;
                  try {
                    file = await fs.promises.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
                    const stat = await file.stat();
                    if (!stat.isFile() || stat.size > maxBytes) { skipped++; continue; }
                    if (bytes + stat.size > 8 * 1024 * 1024) { complete = false; nextOffset = entries - 1; break; }
                    const buffer = Buffer.alloc(stat.size);
                    const read = await file.read(buffer, 0, buffer.length, 0);
                    bytes += read.bytesRead;
                    const text = buffer.subarray(0, read.bytesRead).toString("utf8");
                    if (text.includes("\0")) { skipped++; continue; }
                    const relative = path.relative(vaultDir, target);
                    const haystack = searchText(relative + "\n" + text);
                    if (words.every(word => haystack.includes(word))) {
                      const at = Math.max(0, text.toLowerCase().indexOf(words[0]));
                      matches.push({ path: relative, excerpt: text.slice(Math.max(0, at - 80), at + 240) });
                    }
                  } catch { skipped++; }
                  finally { await file?.close(); }
                }
              } catch { skipped++; }
            };
            await walk(scope);
            if (nextOffset !== null && nextOffset <= offset) nextOffset = null;
            const report = { scope: path.relative(vaultDir, scope) || ".", source: "live-files", searchedAt: new Date().toISOString(), complete: offset === 0 && complete && skipped === 0, pageComplete: complete && skipped === 0, scanComplete: complete, offset, nextOffset, entries, bytes, skipped, matches,
              coverage: "Markdown/text files only; hidden entries and symlinks excluded. Continuation uses filesystem enumeration order; concurrent changes can shift entries, so pages are not a consistent snapshot.",
              next: nextOffset !== null ? "Partial page: call vault_search with the same query/path and offset=nextOffset. Do not repeat offset 0 or infer absence. Read promising matched paths now."
                : offset > 0 && complete && skipped === 0 ? "End of continuation. This page excludes earlier entries: combine it with prior pages. It is not a new complete scan of the scope. Read a matched exact path with vault_read."
                : !complete || skipped ? "Partial coverage without a continuation: narrow path, report unreadable/skipped files or the enumeration time limit; do not infer vault-wide absence."
                : "Read a matched exact path with vault_read." };
            return report;
          };
          const pageLimit = Number.isSafeInteger(deps.emptySearchPages) ? Math.max(1, Math.min(6, deps.emptySearchPages!)) : 1;
          let report = await scanPage(offset);
          const pageOffsets = [offset];
          let totalBytes = report.bytes, totalSkipped = report.skipped;
          // The host, not the model, advances zero-result pages. Stop at a hit or the
          // explicit resource cap; never change the query or widen the authorized scope.
          while (!report.matches.length && report.nextOffset !== null && pageOffsets.length < pageLimit) {
            const next = report.nextOffset;
            if (next <= pageOffsets[pageOffsets.length - 1]) break;
            report = await scanPage(next);
            pageOffsets.push(next);
            totalBytes += report.bytes;
            totalSkipped += report.skipped;
          }
          const result = { ...report, offset, complete: offset === 0 && report.scanComplete && totalSkipped === 0,
            pageComplete: report.scanComplete && totalSkipped === 0, bytes: totalBytes, skipped: totalSkipped,
            next: offset === 0 && report.scanComplete && totalSkipped === 0 ? "The host scanned all reported pages in this scope. Read a matched exact path with vault_read. A keyword miss does not establish save history." : report.next,
            pagesScanned: pageOffsets.length, pageOffsets,
            pageLimits: { bytes: 8 * 1024 * 1024, entries: 5000, ms: 2000, maxPages: pageLimit } };
          return { content: [{ type: "text", text: JSON.stringify(result) }], details: { ok: true } };
        },
      });

      pi.registerTool({
        name: "vault_read",
        label: "Read vault file",
        description:
          "Read a text file from the owner's Obsidian vault. Accepts vault-relative or absolute paths; the resolved path must stay inside the vault. Use for ground-truth personal context (notes, Sources/, Daily notes, templates). A truncated read reports `truncated` and no sha256; never write that view back as a full replacement.",
        parameters: Type.Object({
          path: Type.String({ description: "Path relative to the vault root (or absolute inside the vault), e.g. 'Sources/20260901-knowledge-graph-creator.md'" }),
        }),
        async execute(_tcid, params) {
          const target = resolveInsideVault(params.path);
          if (!target) return refuse("path must resolve to a file inside the vault");
          try {
            const stat = fs.statSync(target);
            if (!stat.isFile()) return refuse("not a file");
            if (stat.size > maxBytes) return refuse(`file is ${stat.size} bytes, vault_read caps at ${maxBytes}`);
            const buffer = fs.readFileSync(target);
            const raw = buffer.toString("utf8");
            const truncated = raw.length > READ_CHAR_LIMIT;
            const text = truncated ? `${truncate(raw, READ_CHAR_LIMIT)}\n\n[truncated — read in sections via smaller files or ask the owner]` : raw;
            return {
              content: [{ type: "text", text }],
              details: { ok: true, path: path.relative(vaultDir, target), bytes: stat.size, truncated, ...(truncated ? {} : { sha256: sha256(buffer) }) },
            };
          } catch (e) {
            return { content: [{ type: "text", text: `read failed: ${String(e)}` }], details: { ok: false } };
          }
        },
      });

      pi.registerTool({
        name: "vault_stat",
        label: "Stat vault file",
        description:
          "Return a file's byte size, modification time and sha256 inside the vault without reading it into the conversation. Use the sha256 as the version precondition for vault_write replacement or vault_log_append. A file above the read cap reports complete:false and no hash; it cannot be rewritten safely.",
        parameters: Type.Object({
          path: Type.String({ description: "Path relative to the vault root (or absolute inside the vault)" }),
        }),
        async execute(_tcid, params) {
          const target = resolveInsideVault(params.path);
          if (!target) return refuse("path must resolve to a file inside the vault");
          const stat = fs.lstatSync(target, { throwIfNoEntry: false });
          if (!stat) return { content: [{ type: "text", text: `not found: ${params.path}` }], details: { ok: false, exists: false } };
          if (stat.isSymbolicLink() || !stat.isFile()) return refuse("not a regular file inside the vault");
          const snapshot = readComplete(target, maxBytes);
          const report = {
            path: path.relative(vaultDir, target),
            bytes: stat.size,
            mtimeMs: stat.mtimeMs,
            complete: snapshot.ok,
            sha256: snapshot.ok ? snapshot.sha256 : null,
            ...(snapshot.ok ? {} : { reason: snapshot.reason }),
          };
          return { content: [{ type: "text", text: JSON.stringify(report) }], details: { ok: true, ...report } };
        },
      });

      pi.registerTool({
        name: "vault_write",
        label: "Write vault file",
        description:
          "Create a new note inside the owner's Obsidian vault, or deliberately REPLACE an existing note. A new path is created. Replacing an existing file requires replace:true AND expectedSha256 from vault_stat/vault_read (the file version you saw); a mismatch is refused and leaves the file intact. Routine additions to an existing note (e.g. a Daily log line) must use vault_log_append instead. Resolved paths must stay inside the vault.",
        parameters: Type.Object({
          path: Type.String({ description: "Path relative to the vault root (or absolute inside the vault)" }),
          content: Type.String({ description: "Full file content. Only used to create a new note or to replace an existing one with replace:true." }),
          replace: Type.Optional(Type.Boolean({ description: "Explicitly replace an existing file. Requires expectedSha256." })),
          expectedSha256: Type.Optional(Type.String({ description: "sha256 of the existing file as returned by vault_stat or a complete vault_read." })),
        }),
        async execute(_tcid, params) {
          const target = resolveInsideVault(params.path);
          if (!target) return refuse("path must resolve to a file inside the vault");
          const bytes = Buffer.byteLength(params.content, "utf8");
          if (bytes > maxBytes) return refuse(`content is ${bytes} bytes, vault_write caps at ${maxBytes}`);
          try {
            return await serialize(target, async () => {
              const existing = fs.lstatSync(target, { throwIfNoEntry: false });
              if (existing?.isDirectory()) return refuse("target is a directory");
              if (existing?.isSymbolicLink()) return refuse("target is a symlink");
              if (!existing) {
                fs.mkdirSync(path.dirname(target), { recursive: true });
                const reconfined = resolveInsideVault(params.path);
                if (!reconfined || reconfined !== target) return refuse("path escaped the vault while creating the note");
                const release = acquireFileLock(target);
                try {
                  if (fs.lstatSync(target, { throwIfNoEntry: false })) return refuse("target appeared while creating the note; nothing written");
                  writeAtomic(target, params.content);
                } finally { release(); }
                const digest = sha256(params.content);
                return {
                  content: [{ type: "text", text: `Created ${bytes} bytes at ${path.relative(vaultDir, target)} (sha256 ${digest.slice(0, 12)}…)` }],
                  details: { ok: true, created: true, path: path.relative(vaultDir, target), bytes, sha256: digest },
                };
              }
              if (params.replace !== true) {
                return refuse(`"${path.relative(vaultDir, target)}" already exists. Use vault_log_append for a routine addition, or pass replace:true with expectedSha256 for an intentional full replacement.`);
              }
              if (typeof params.expectedSha256 !== "string" || !isHash(params.expectedSha256)) {
                return refuse("replacing an existing file requires expectedSha256 (64 hex chars) from vault_stat or a complete vault_read");
              }
              const expected = params.expectedSha256.toLowerCase();
              const release = acquireFileLock(target);
              try {
                const current = readComplete(target, maxBytes);
                if (!current.ok) return refuse(current.reason);
                if (current.sha256 !== expected) {
                  return refuse(`version conflict: ${path.relative(vaultDir, target)} changed since the expected sha256 (now ${current.sha256.slice(0, 12)}…); nothing written — re-read the current version before replacing`);
                }
                writeAtomic(target, params.content);
              } finally { release(); }
              return {
                content: [{ type: "text", text: `Replaced ${path.relative(vaultDir, target)} (${bytes} bytes, sha256 ${sha256(params.content).slice(0, 12)}…)` }],
                details: { ok: true, created: false, replaced: true, path: path.relative(vaultDir, target), bytes, sha256: sha256(params.content) },
              };
            });
          } catch (e) {
            return { content: [{ type: "text", text: `write failed: ${String(e)}` }], details: { ok: false } };
          }
        },
      });

      pi.registerTool({
        name: "vault_log_append",
        label: "Append to vault note section",
        description:
          "Append one entry to a named section of an existing Markdown note (default section \"Log\"). Section-aware and idempotent: the exact entry already present is skipped, all other bytes (frontmatter, template, other sections) are preserved, headings inside fenced code examples are ignored, duplicate real sections are refused rather than guessed, and a file that cannot be read completely is refused rather than rewritten. An append that would make the note exceed the byte cap is refused, leaving the prior bytes intact. Same-process writers serialize; another PiBot process honors an advisory lock. A foreign writer that ignores the lock can still race the final rename, so pass expectedSha256 when the version matters. Use this for Daily log lines and other routine additions; never rewrite the whole note.",
        parameters: Type.Object({
          path: Type.String({ description: "Path relative to the vault root (or absolute inside the vault)" }),
          entry: Type.String({ description: "Entry text to append (one or more lines)" }),
          section: Type.Optional(Type.String({ description: "Markdown heading text without the leading '#', e.g. 'Log' (default)" })),
          expectedSha256: Type.Optional(Type.String({ description: "Optional version precondition from vault_stat; a mismatch is refused as a stale-writer conflict." })),
        }),
        async execute(_tcid, params) {
          const target = resolveInsideVault(params.path);
          if (!target) return refuse("path must resolve to a file inside the vault");
          const section = (params.section ?? DEFAULT_LOG_SECTION).trim();
          if (!section || section.length > 120 || /[\r\n\0]/.test(section)) return refuse("section must be a single heading line of at most 120 characters");
          const entry = params.entry.replace(/\r\n/g, "\n").trim();
          if (!entry) return refuse("entry must contain text");
          if (Buffer.byteLength(entry, "utf8") > maxBytes) return refuse(`entry is ${Buffer.byteLength(entry, "utf8")} bytes, vault_log_append caps at ${maxBytes}`);
          try {
            return await serialize(target, async () => {
              const existing = fs.lstatSync(target, { throwIfNoEntry: false });
              if (existing?.isDirectory()) return refuse("target is a directory");
              if (existing?.isSymbolicLink()) return refuse("target is a symlink");
              if (!existing) {
                const newNote = `## ${section}\n\n${entry}\n`;
                const newNoteBytes = Buffer.byteLength(newNote, "utf8");
                if (newNoteBytes > maxBytes) {
                  return refuse(`a new "${section}" note would be ${newNoteBytes} bytes (including the heading), which exceeds the ${maxBytes}-byte cap; nothing written`);
                }
                fs.mkdirSync(path.dirname(target), { recursive: true });
                const reconfined = resolveInsideVault(params.path);
                if (!reconfined || reconfined !== target) return refuse("path escaped the vault while creating the note");
                const release = acquireFileLock(target);
                try {
                  if (fs.lstatSync(target, { throwIfNoEntry: false })) return refuse("target appeared while creating the note; nothing written");
                  writeAtomic(target, newNote);
                } finally { release(); }
                return {
                  content: [{ type: "text", text: `Created ${path.relative(vaultDir, target)} with the first "${section}" entry.` }],
                  details: { ok: true, created: true, appended: true, duplicate: false, path: path.relative(vaultDir, target), section },
                };
              }
              const release = acquireFileLock(target);
              try {
                const current = readComplete(target, maxBytes);
                if (!current.ok) return refuse(current.reason);
                if (params.expectedSha256 !== undefined) {
                  if (!isHash(params.expectedSha256)) return refuse("expectedSha256 must be 64 hex characters");
                  if (current.sha256 !== params.expectedSha256.toLowerCase()) {
                    return refuse(`version conflict: ${path.relative(vaultDir, target)} changed since the expected sha256 (now ${current.sha256.slice(0, 12)}…); nothing written`);
                  }
                }
                const result = appendToSection(current.text, section, entry);
                if (!result.ok) return refuse(result.reason);
                if (result.duplicate) {
                  return {
                    content: [{ type: "text", text: `Skipped duplicate entry in "${section}" of ${path.relative(vaultDir, target)}; file unchanged.` }],
                    details: { ok: true, created: false, appended: false, duplicate: true, path: path.relative(vaultDir, target), section },
                  };
                }
                // The read cap only bounds the old file. Validate the merged UTF-8 size so
                // an append can never produce a note that vault_read/readComplete refuses.
                const finalBytes = Buffer.byteLength(result.text, "utf8");
                if (finalBytes > maxBytes) {
                  return refuse(`appending would make ${path.relative(vaultDir, target)} ${finalBytes} bytes, which exceeds the ${maxBytes}-byte cap; nothing written`);
                }
                writeAtomic(target, result.text);
                return {
                  content: [{ type: "text", text: `Appended to "${section}" in ${path.relative(vaultDir, target)} (${Buffer.byteLength(entry, "utf8")} bytes; ${Buffer.byteLength(result.text, "utf8")} bytes total, sha256 ${sha256(result.text).slice(0, 12)}…)` }],
                  details: { ok: true, created: false, appended: true, duplicate: false, path: path.relative(vaultDir, target), section, bytes: Buffer.byteLength(result.text, "utf8"), sha256: sha256(result.text) },
                };
              } finally { release(); }
            });
          } catch (e) {
            return { content: [{ type: "text", text: `append failed: ${String(e)}` }], details: { ok: false } };
          }
        },
      });
    },
  };
}
