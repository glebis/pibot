import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * DiskGuard — catches ENOSPC ("no space left on device") failures anywhere in the
 * daemon and automatically reclaims space by running the safe preset of the
 * owner's disk-cleanup skill (default ~/.claude/skills/disk-cleanup).
 *
 * What the automatic response runs (deterministic, audited inside clean.py):
 *
 *   python3 <skill>/scripts/clean.py --preset safe --go --no-quit [--empty-trash] --json
 *
 *   - risk:"safe" targets only (regenerable caches, crash dumps, …). risk:"medium"
 *     and risk:"never" targets are refused by the script itself; advisory targets
 *     only print guidance.
 *   - every trashed path passes clean.py's preflight: canonical realpath under an
 *     allowed root, never a symlink, never $HOME or /; files are trashed via the
 *     `trash` CLI, never rm.
 *   - --no-quit: never auto-quits the user's running apps; targets that need their
 *     app closed are skipped instead.
 *   - --empty-trash (owner-authorized): without it trashed bytes would sit in the
 *     Trash and free nothing on an already-full disk.
 *
 * Triggers:
 *   - process-level uncaughtException / unhandledRejection carrying ENOSPC
 *   - any error funnelled through noteDiskError (wired into util.errorMessage)
 *   - a low-water watcher (default: free space under 2 GB, checked every 10 min
 *     and once at boot) — catches pressure before writes start failing
 *
 * Durable state (data/disk-guard.json) enforces a cooldown (default 30 min), so a
 * full disk can never turn into a cleanup loop and a restart cannot bypass it.
 * Non-ENOSPC uncaught errors keep the previous behavior: log + exit(1).
 *
 * Pressure episodes: repeated low-water inside a decision window (default 6 h) is
 * one episode, not a new incident. A temporary recovery followed by a refill stays
 * inside the same episode; unchanged observations are logged but not pushed, while
 * critical deterioration and one recovery per episode are still reported.
 */

// ─── detection ──────────────────────────────────────────────────────────────

/** True when an error (or its cause chain) is a disk-full error. */
export function isEnospc(err: unknown): boolean {
  if (typeof err === "string") return /ENOSPC|no space left on device/i.test(err);
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown; cause?: unknown };
  if (e.code === "ENOSPC") return true;
  if (typeof e.message === "string" && /ENOSPC|no space left on device/i.test(e.message)) return true;
  if (e.cause !== undefined && e.cause !== err) return isEnospc(e.cause);
  return false;
}

/** Free bytes on a mounted filesystem, or null when unknowable. */
export function freeBytes(mount = "/"): number | null {
  try {
    const s = fs.statfsSync(mount);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Minimum of the known low and every non-null sample; null only when nothing is known. */
function foldLowest(lowest: number | null, samples: ReadonlyArray<number | null>): number | null {
  let min = lowest;
  for (const s of samples) {
    if (s === null || !Number.isFinite(s)) continue;
    min = min === null ? s : Math.min(min, s);
  }
  return min;
}

function humanBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 10 || u === 0 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

// ─── options & state ────────────────────────────────────────────────────────

export interface ExecuteResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export type ExecuteFn = (cmd: string, args: string[], timeoutMs: number) => Promise<ExecuteResult>;

export interface DiskGuardOptions {
  /** runtime data dir — guard state persists here as disk-guard.json */
  dataDir: string;
  /** disk-cleanup skill dir (default ~/.claude/skills/disk-cleanup, PIBOT_DISK_CLEANUP_DIR overrides) */
  skillDir?: string;
  /** append --empty-trash after the safe preset (owner-authorized). Default true. */
  emptyTrash?: boolean;
  /** min interval between automatic runs. Default 30 min. */
  cooldownMs?: number;
  /** low-water threshold in bytes. Default 2 GiB. */
  minFreeBytes?: number;
  /** free bytes below which pressure is critical. Default min(512 MiB, minFreeBytes / 2). */
  criticalFreeBytes?: number;
  /** decision window for treating recovery + refill as one episode. Default 6 h. */
  episodeWindowMs?: number;
  /** low-water poll interval. Default 10 min. */
  watchIntervalMs?: number;
  /** periodic low-water check. Default true. */
  watch?: boolean;
  /** owner-facing push (wired to the bot after construction). */
  notify?: (text: string) => void | Promise<void>;
  log?: (...args: unknown[]) => void;
  /** injectable executor (tests). */
  execute?: ExecuteFn;
  /** injectable free-space probe (tests). */
  statfsFree?: () => number | null;
  /** injectable clock (tests). Default Date.now. */
  now?: () => number;
  /** injectable exit for non-ENOSPC fatal errors (tests). Default process.exit. */
  exit?: (code: number) => void;
}

export interface GuardRun {
  at: string;
  reason: string;
  ok: boolean;
  freedHuman?: string;
  diskBeforeGb?: number;
  diskAfterGb?: number;
  /** free bytes probed immediately before the cleanup run. */
  freeBeforeBytes?: number;
  /** free bytes probed immediately after the cleanup run. */
  freeAfterBytes?: number;
  error?: string;
}

export type DiskSeverity = "healthy" | "pressure" | "critical";

/**
 * One pressure episode, kept open across a temporary recovery for the decision
 * window. Fixed-size on purpose: the recovery notice reports counters, never a
 * consumer or path list.
 */
export interface EpisodeState {
  startedAt: string;
  lowestFreeBytes: number | null;
  worstSeverity: "pressure" | "critical";
  lastNoticeAt?: string;
  lastNoticeKind?: "pressure" | "critical" | "recovery" | "escalation";
  lastNoticeFreeBytes?: number | null;
  recoveredAt?: string;
  recoveryNotified?: boolean;
}

interface GuardState {
  lastRunAt?: string;
  /** Last sustained-pressure escalation, so the window is honoured across restarts. */
  lastEscalationAt?: string;
  runs: GuardRun[];
  /** Current pressure episode; absent when no pressure has been seen. */
  episode?: EpisodeState;
}

export type ResponseOutcome =
  | { ran: true; freedHuman: string; diskBeforeGb?: number; diskAfterGb?: number }
  | { ran: false; skipped: "cooldown" | "in-flight" | "missing-script" | "failed"; error?: string };

interface ScriptResult {
  freed_human?: string;
  trash_emptied?: boolean;
  refused?: unknown[];
  disk_before?: { avail_gb?: number };
  disk_after?: { avail_gb?: number };
}

const DEFAULT_MIN_FREE = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_COOLDOWN = 30 * 60_000;
/**
 * How many runs stay in data/disk-guard.json. Ten was a day's worth on a quiet day and
 * silently truncated the Oct 30 incident at 11 runs, which is exactly the count the
 * owner needed to see that pressure was recurring rather than a one-off.
 */
const RUN_RETENTION = 50;
/**
 * Recurring low-water inside this window is degradation, not an incident: the same
 * cleanup succeeded 11 times on Oct 30 and pushed 11 near-identical "still low on
 * space" messages. Escalation is announced once per window instead.
 */
const SUSTAINED_WINDOW_MS = 6 * 3600e3;
const SUSTAINED_MIN_RUNS = 3;
/** Same span as the sustained window: one recovery + refill is one episode. */
const DEFAULT_EPISODE_WINDOW = SUSTAINED_WINDOW_MS;
const DEFAULT_CRITICAL_FREE = 512 * 1024 * 1024; // 512 MiB
/** A 25 % drop below the last announced level is deterioration, not an unchanged run. */
const DETERIORATION_RATIO = 0.75;
const DEFAULT_WATCH = 10 * 60_000;
const RUN_TIMEOUT_MS = 15 * 60_000; // clean.py caps each target at 300s

// ─── guard ──────────────────────────────────────────────────────────────────

export class DiskGuard {
  readonly opts: Required<Pick<DiskGuardOptions, "dataDir" | "emptyTrash" | "cooldownMs" | "minFreeBytes" | "criticalFreeBytes" | "episodeWindowMs" | "watchIntervalMs" | "watch">> & DiskGuardOptions;
  private state: GuardState;
  private inFlight: Promise<ResponseOutcome> | null = null;
  private missingScriptNotified = false;
  private watchTimer: NodeJS.Timeout | null = null;
  private onUncaught: (err: Error) => void;
  private onRejection: (reason: unknown) => void;

  constructor(opts: DiskGuardOptions) {
    const minFreeBytes = opts.minFreeBytes ?? DEFAULT_MIN_FREE;
    this.opts = {
      emptyTrash: true,
      cooldownMs: DEFAULT_COOLDOWN,
      watchIntervalMs: DEFAULT_WATCH,
      watch: true,
      ...opts,
      minFreeBytes,
      criticalFreeBytes: opts.criticalFreeBytes ?? Math.min(DEFAULT_CRITICAL_FREE, Math.floor(minFreeBytes / 2)),
      episodeWindowMs: opts.episodeWindowMs ?? DEFAULT_EPISODE_WINDOW,
    };
    this.state = this.loadState();
    this.onUncaught = (err: Error) => {
      if (isEnospc(err)) {
        this.log(`[disk-guard] ENOSPC reached the process level: ${err.message}`);
        this.checkNow("uncaughtException");
        return;
      }
      this.opts.log?.("[pibot] uncaught exception:", err);
      this.opts.exit?.(1);
    };
    this.onRejection = (reason: unknown) => {
      if (isEnospc(reason)) {
        this.log(`[disk-guard] ENOSPC in an unhandled rejection: ${errText(reason)}`);
        this.checkNow("unhandledRejection");
        return;
      }
      this.opts.log?.("[pibot] unhandled rejection:", reason);
      this.opts.exit?.(1);
    };
  }

  private get log(): (...args: unknown[]) => void {
    return this.opts.log ?? (() => {});
  }

  private get nowMs(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private probeFree(): number | null {
    return this.opts.statfsFree?.() ?? freeBytes();
  }

  private get statePath(): string {
    return path.join(this.opts.dataDir, "disk-guard.json");
  }

  private get skillDir(): string {
    return path.resolve(
      this.opts.skillDir
        ?? process.env.PIBOT_DISK_CLEANUP_DIR
        ?? path.join(os.homedir(), ".claude", "skills", "disk-cleanup"),
    );
  }

  private get scriptPath(): string {
    return path.join(this.skillDir, "scripts", "clean.py");
  }

  private loadState(): GuardState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as GuardState;
      if (raw && Array.isArray(raw.runs)) {
        return {
          lastRunAt: raw.lastRunAt,
          lastEscalationAt: raw.lastEscalationAt,
          runs: raw.runs.slice(0, RUN_RETENTION),
          ...(raw.episode && typeof raw.episode === "object" ? { episode: raw.episode } : {}),
        };
      }
    } catch {
      /* fresh state */
    }
    return { runs: [] };
  }

  private saveState(): void {
    try {
      fs.mkdirSync(this.opts.dataDir, { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
    } catch (e) {
      this.log("[disk-guard] could not persist state:", errText(e));
    }
  }

  setNotify(notify: DiskGuardOptions["notify"]): void {
    this.opts.notify = notify;
  }

  /** Fire-and-forget trigger used from sync contexts (error hooks, process events). */
  checkNow(reason: string): void {
    void this.respondToDiskPressure(reason).catch((e) => this.log("[disk-guard] response failed:", e));
  }

  /**
   * Run the safe cleanup if the cooldown allows it. Concurrent triggers coalesce.
   *
   * Admission (may cleanup run?) and observation (what does the disk look like now?)
   * are separate: a cooldown or an in-flight run still evaluates the current level, so
   * a critical or material decline is never hidden just because no second cleanup is
   * allowed. Observation never starts cleanup and only emits what is new.
   */
  async respondToDiskPressure(reason: string): Promise<ResponseOutcome> {
    const now = this.nowMs;
    if (this.inFlight) {
      await this.observeWithoutCleanup(reason, "in-flight", now);
      return { ran: false, skipped: "in-flight" };
    }
    const last = this.state.lastRunAt ? Date.parse(this.state.lastRunAt) : NaN;
    if (Number.isFinite(last) && now - last < this.opts.cooldownMs) {
      this.log(`[disk-guard] cleanup skipped — cooldown active (last run ${this.state.lastRunAt})`);
      await this.observeWithoutCleanup(reason, "cooldown", now);
      return { ran: false, skipped: "cooldown" };
    }

    const job = this.runCleanup(reason).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = job;
    return job;
  }

  private async runCleanup(reason: string): Promise<ResponseOutcome> {
    if (!fs.existsSync(this.scriptPath)) {
      this.log(`[disk-guard] cleanup script missing: ${this.scriptPath} — install the disk-cleanup skill or set PIBOT_DISK_CLEANUP_DIR`);
      if (!this.missingScriptNotified) {
        this.missingScriptNotified = true;
        await this.push(`⚠︎ Disk pressure detected but the disk-cleanup skill was not found at ${this.skillDir} — no automatic cleanup is possible.`);
      }
      return { ran: false, skipped: "missing-script" };
    }

    const args = [this.scriptPath, "--preset", "safe", "--go", "--no-quit", "--json"];
    if (this.opts.emptyTrash) args.push("--empty-trash");

    const freeBefore = this.probeFree();
    this.log(`[disk-guard] ENOSPC response (${reason}): running safe disk cleanup…`);
    const r = await (this.opts.execute ?? defaultExecute)("python3", args, RUN_TIMEOUT_MS);
    let outcome: ResponseOutcome;
    if (r.error || r.code !== 0) {
      const error = r.error || `clean.py exited ${r.code}: ${r.stderr.slice(-300) || "(no stderr)"}`;
      this.log("[disk-guard] cleanup failed:", error);
      outcome = { ran: false, skipped: "failed", error };
    } else {
      let parsed: ScriptResult = {};
      try {
        parsed = JSON.parse(r.stdout) as ScriptResult;
      } catch {
        this.log("[disk-guard] could not parse clean.py output");
      }
      const freedHuman = parsed.freed_human ?? "0 B";
      const diskBeforeGb = parsed.disk_before?.avail_gb;
      const diskAfterGb = parsed.disk_after?.avail_gb;
      outcome = { ran: true, freedHuman, diskBeforeGb, diskAfterGb };
      this.log(
        `[disk-guard] cleanup done: freed ${freedHuman} (trash emptied: ${parsed.trash_emptied ?? false})`,
        diskBeforeGb !== undefined && diskAfterGb !== undefined ? `· disk ${diskBeforeGb} GB → ${diskAfterGb} GB free` : "",
        parsed.refused?.length ? `· ${parsed.refused.length} target(s) refused` : "",
      );
    }

    const freeAfter = this.probeFree();
    const at = this.nowMs;
    const now = Number.isFinite(at) ? at : Date.now();
    const run: GuardRun = {
      at: new Date(now).toISOString(),
      reason,
      ok: outcome.ran,
      ...(outcome.ran ? { freedHuman: outcome.freedHuman, diskBeforeGb: outcome.diskBeforeGb, diskAfterGb: outcome.diskAfterGb } : { error: outcome.error }),
      ...(freeBefore !== null ? { freeBeforeBytes: freeBefore } : {}),
      ...(freeAfter !== null ? { freeAfterBytes: freeAfter } : {}),
    };
    this.state = {
      ...this.state,
      lastRunAt: run.at,
      runs: [run, ...this.state.runs].slice(0, RUN_RETENTION),
    };

    const free = freeAfter ?? freeBefore;
    // Severity, dedup and the announced level stay on the post-cleanup reading; the
    // episode low folds every probe of this run (bd pibot-78qw).
    const episode = this.advanceEpisode(free, now, outcome, [freeBefore, freeAfter]);
    const escalation = this.sustainedEscalation(now);
    if (escalation) {
      this.markEpisodeNotice("escalation", free, now);
      this.log(`[disk-guard] sustained pressure: ${escalation.runs} runs in ${Math.round(escalation.windowMs / 60_000)} min`);
      await this.push(escalation.text);
      this.saveState();
      return outcome;
    }
    if (episode.notify) {
      this.saveState();
      await this.push(resultMessage(reason, outcome, free, this.opts.minFreeBytes, this.scriptPath, episode.kind === "critical"));
      return outcome;
    }
    this.saveState();
    this.log(
      `[disk-guard] cleanup ran (${outcome.ran ? `freed ${outcome.freedHuman}` : "no run"}); unchanged inside the ` +
        `${Math.round(this.opts.episodeWindowMs / 60_000)}-min episode window — notice suppressed`,
    );
    return outcome;
  }

  /**
   * Evaluate the current level when cleanup is not admitted (cooldown or in-flight).
   * This is observation only: no executor call, no scheduler/queue side effect.
   *
   * It emits at most one of the genuinely new events for an active episode — the
   * first critical of the episode, a material decline from the last announced level,
   * or the episode's single recovery. Unchanged readings stay silent, including an
   * unchanged zero-free level: `materialDrop` treats a non-positive reference as "no
   * baseline", so `0 <= 0` can never re-alert every cooldown.
   */
  private async observeWithoutCleanup(
    reason: string,
    skipped: "cooldown" | "in-flight",
    now: number,
  ): Promise<void> {
    const freeNow = this.probeFree();
    if (freeNow === null) return; // no reading, no observation

    // The cooldown path can still report the episode's one recovery; an in-flight
    // run is mid-flight, so only deterioration is evaluated there.
    if (freeNow >= this.opts.minFreeBytes) {
      if (skipped === "cooldown" && this.state.episode) this.observeHealthy(freeNow, now);
      return;
    }

    const ep = this.state.episode;
    const started = ep ? Date.parse(ep.startedAt) : NaN;
    if (!ep || !Number.isFinite(started) || now - started > this.opts.episodeWindowMs) {
      // Ordinary pressure waits for the next admitted cleanup, which opens and
      // announces the episode. A critical reading is news even without a baseline.
      if (this.severityOf(freeNow) !== "critical") return;
      const at = new Date(now).toISOString();
      this.state.episode = {
        startedAt: at,
        lowestFreeBytes: freeNow,
        worstSeverity: "critical",
        lastNoticeAt: at,
        lastNoticeKind: "critical",
        lastNoticeFreeBytes: freeNow,
      };
      this.saveState();
      this.log(`[disk-guard] critical observation while ${skipped} — ${humanBytes(freeNow)} free`);
      await this.push(observedPressureMessage(reason, "critical", freeNow, this.opts.minFreeBytes, this.scriptPath, skipped));
      return;
    }

    // Reference is taken before the low-water update: a recovery notice is high, so a
    // refill must be compared with the episode low rather than the recovery level.
    const reference = ep.lastNoticeKind === "recovery" || ep.lastNoticeFreeBytes == null
      ? ep.lowestFreeBytes
      : ep.lastNoticeFreeBytes;
    if (ep.lowestFreeBytes === null || freeNow < ep.lowestFreeBytes) ep.lowestFreeBytes = freeNow;

    const severity = this.severityOf(freeNow);
    const criticalEscalation = severity === "critical" && ep.worstSeverity !== "critical";
    if (!criticalEscalation && !isMaterialDrop(freeNow, reference)) return;

    const kind: "pressure" | "critical" = severity === "critical" ? "critical" : "pressure";
    if (severity === "critical") ep.worstSeverity = "critical";
    ep.lastNoticeAt = new Date(now).toISOString();
    ep.lastNoticeKind = kind;
    ep.lastNoticeFreeBytes = freeNow;
    this.saveState();
    this.log(`[disk-guard] ${kind} observation while ${skipped} — ${humanBytes(freeNow)} free`);
    await this.push(observedPressureMessage(reason, kind, freeNow, this.opts.minFreeBytes, this.scriptPath, skipped));
  }

  /**
   * Open, continue, or suppress one pressure episode. A cleanup run is at least
   * `pressure` even when the probe reads healthy: the trigger itself proves pressure
   * (ENOSPC can look healthy once kernel reservations are released). `notify` is true
   * only for the first notice of an episode, a critical deterioration, or a failed run.
   */
  private advanceEpisode(
    freeNow: number | null,
    now: number,
    outcome: ResponseOutcome,
    samples: ReadonlyArray<number | null> = [freeNow],
  ): { notify: boolean; kind: "pressure" | "critical" | "failure" } {
    const severity = this.severityOf(freeNow);
    const effective: "pressure" | "critical" = severity === "critical" ? "critical" : "pressure";
    let ep = this.state.episode;
    const started = ep ? Date.parse(ep.startedAt) : NaN;
    const expired = !ep || !Number.isFinite(started) || now - started > this.opts.episodeWindowMs;

    if (!ep || expired) {
      ep = {
        startedAt: new Date(now).toISOString(),
        // a fresh episode never inherits the expired one's low
        lowestFreeBytes: foldLowest(null, samples),
        worstSeverity: effective,
        lastNoticeAt: new Date(now).toISOString(),
        lastNoticeKind: effective,
        lastNoticeFreeBytes: freeNow,
      };
      this.state.episode = ep;
      return { notify: true, kind: outcome.ran ? effective : "failure" };
    }

    // Compare against the last announced pressure level. A recovery notice is high,
    // so a refill must not look like a 99 % drop against it.
    const reference = ep.lastNoticeKind === "recovery" || ep.lastNoticeFreeBytes == null
      ? ep.lowestFreeBytes
      : ep.lastNoticeFreeBytes;
    ep.lowestFreeBytes = foldLowest(ep.lowestFreeBytes, samples);

    if (!outcome.ran) {
      ep.lastNoticeAt = new Date(now).toISOString();
      ep.lastNoticeKind = effective;
      ep.lastNoticeFreeBytes = freeNow;
      return { notify: true, kind: "failure" };
    }

    const criticalEscalation = effective === "critical" && ep.worstSeverity !== "critical";
    const materialDrop = isMaterialDrop(freeNow, reference);
    if (criticalEscalation || materialDrop) {
      ep.worstSeverity = effective === "critical" ? "critical" : ep.worstSeverity;
      ep.lastNoticeAt = new Date(now).toISOString();
      ep.lastNoticeKind = effective;
      ep.lastNoticeFreeBytes = freeNow;
      return { notify: true, kind: effective };
    }

    return { notify: false, kind: effective };
  }

  private severityOf(free: number | null): DiskSeverity {
    if (free === null) return "pressure";
    if (free >= this.opts.minFreeBytes) return "healthy";
    if (free < this.opts.criticalFreeBytes) return "critical";
    return "pressure";
  }

  private markEpisodeNotice(
    kind: NonNullable<EpisodeState["lastNoticeKind"]>,
    freeNow: number | null,
    now: number,
  ): void {
    const ep = this.state.episode;
    if (!ep) return;
    ep.lastNoticeAt = new Date(now).toISOString();
    ep.lastNoticeKind = kind;
    if (freeNow !== null) ep.lastNoticeFreeBytes = freeNow;
  }

  /** Healthy watcher observation: one recovery notice per episode, then close after the window. */
  private observeHealthy(freeNow: number, now: number): void {
    const ep = this.state.episode;
    if (!ep) return;
    const started = Date.parse(ep.startedAt);
    if (!Number.isFinite(started) || now - started > this.opts.episodeWindowMs) {
      delete this.state.episode;
      this.saveState();
      this.log("[disk-guard] pressure episode closed after the decision window");
      return;
    }
    // A healthy sample is still a sample of this episode: fold it before any notice
    // renders "lowest …" (bd pibot-78qw). Persisted only when it changes the low.
    const lowest = foldLowest(ep.lowestFreeBytes, [freeNow]);
    if (ep.recoveryNotified) {
      if (lowest !== ep.lowestFreeBytes) {
        ep.lowestFreeBytes = lowest;
        this.saveState();
      }
      return;
    }
    ep.lowestFreeBytes = lowest;

    ep.recoveredAt = new Date(now).toISOString();
    ep.recoveryNotified = true;
    ep.lastNoticeAt = ep.recoveredAt;
    ep.lastNoticeKind = "recovery";
    ep.lastNoticeFreeBytes = freeNow;
    this.saveState();
    this.log(`[disk-guard] recovered: ${humanBytes(freeNow)} free (episode low ${ep.lowestFreeBytes !== null ? humanBytes(ep.lowestFreeBytes) : "unknown"})`);
    void this.push(recoveryMessage(ep, freeNow, this.episodeRunCount(ep), this.opts.episodeWindowMs));
  }

  private episodeRunCount(ep: EpisodeState): number {
    const started = Date.parse(ep.startedAt);
    if (!Number.isFinite(started)) return 1;
    return Math.max(1, this.state.runs.filter((r) => Date.parse(r.at) >= started).length);
  }

  /**
   * Recurring low-water is a different failure from one low-water event: cleanup keeps
   * succeeding, so every run looks healthy while the disk refills faster than the
   * cooldown can act. Report that once per window instead of pushing "still low on
   * space" every 30 minutes (bd pibot-4wm).
   */
  private sustainedEscalation(now: number): { runs: number; windowMs: number; text: string } | null {
    if (!Number.isFinite(now)) return null;
    const recent = this.state.runs.filter((r) => now - Date.parse(r.at) <= SUSTAINED_WINDOW_MS);
    if (recent.length < SUSTAINED_MIN_RUNS) return null;
    const last = this.state.lastEscalationAt ? Date.parse(this.state.lastEscalationAt) : NaN;
    if (Number.isFinite(last) && now - last < SUSTAINED_WINDOW_MS) return null;
    this.state.lastEscalationAt = new Date(now).toISOString();
    this.saveState(); // honour the window across a restart, like the cooldown

    const spanMs = now - Date.parse(recent[recent.length - 1]!.at);
    const freed = recent.reduce((sum, r) => {
      const m = /([\d.]+)\s*([KMGT]?)i?B/i.exec(r.freedHuman ?? "");
      if (!m) return sum;
      const mult = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4, "": 1 }[m[2]!.toUpperCase() as "K" | "M" | "G" | "T" | ""] ?? 1;
      return sum + Number(m[1]) * mult;
    }, 0);
    const lowest = recent.reduce<number | null>((min, r) => {
      const gb = r.diskBeforeGb;
      return gb === undefined ? min : min === null ? gb : Math.min(min, gb);
    }, null);

    const every = Math.max(1, Math.round(spanMs / Math.max(1, recent.length - 1) / 60_000));
    return {
      runs: recent.length,
      windowMs: SUSTAINED_WINDOW_MS,
      text: [
        `💾 Disk pressure is recurring, not a one-off: ${recent.length} cleanup runs in ${Math.round(spanMs / 60_000)} min (about one every ${every} min),`,
        freed > 0 ? `freed ${humanBytes(freed)} total,` : null,
        lowest !== null ? `lowest seen ${lowest} GB free,` : null,
        `and it is still filling at least as fast as cleanup drains it.`,
        `Automatic cleanup is working but cannot keep up — this needs a decision about what is consuming the space, not another cleanup run.`,
        `Inspect: python3 ${this.scriptPath} --preset full --go --dry-run --json  (medium targets: ML models, project node_modules)`,
      ].filter(Boolean).join(" "),
    };
  }

  private async push(text: string): Promise<void> {
    try {
      await this.opts.notify?.(text);
    } catch {
      /* notification is best effort */
    }
  }

  /** Low-water check: run the same auto-cleanup when free space is below threshold. */
  checkLowWater(): void {
    const free = this.probeFree();
    if (free === null) return;
    if (free >= this.opts.minFreeBytes) {
      this.observeHealthy(free, this.nowMs);
      return;
    }
    this.log(`[disk-guard] low water: ${humanBytes(free)} free (threshold ${humanBytes(this.opts.minFreeBytes)})`);
    this.checkNow("low-water");
  }

  /** Register process-level hooks + start the low-water watcher. */
  install(): this {
    process.on("uncaughtException", this.onUncaught);
    process.on("unhandledRejection", this.onRejection);
    if (this.opts.watch) {
      this.watchTimer = setInterval(() => this.checkLowWater(), this.opts.watchIntervalMs);
      this.watchTimer.unref?.();
      this.checkLowWater(); // boot check — the durable cooldown prevents restart abuse
    }
    return this;
  }

  dispose(): void {
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    process.off("uncaughtException", this.onUncaught);
    process.off("unhandledRejection", this.onRejection);
    if (active === this) active = null;
  }
}

/**
 * A ≥25 % drop from the last announced level. A non-positive reference means there
 * is no usable baseline (notably a zero-free reading), so `0 <= 0` must never count
 * as a fresh decline and re-alert on every observation.
 */
function isMaterialDrop(freeNow: number | null, reference: number | null): boolean {
  if (freeNow === null || reference === null || reference <= 0) return false;
  return freeNow <= reference * DETERIORATION_RATIO;
}

function resultMessage(
  reason: string,
  outcome: ResponseOutcome,
  freeNow: number | null,
  minFreeBytes: number,
  scriptPath: string,
  critical = false,
): string {
  if (!outcome.ran) {
    const why = outcome.skipped === "cooldown"
      ? "cleanup skipped (cooldown active — will retry on the next check)"
      : outcome.skipped === "in-flight"
        ? "cleanup already running"
        : `cleanup failed: ${outcome.error ?? "unknown error"}`;
    return `💾 Disk pressure (${reason}) — ${why}`;
  }
  const disk = outcome.diskBeforeGb !== undefined && outcome.diskAfterGb !== undefined
    ? ` · disk ${outcome.diskBeforeGb} GB → ${outcome.diskAfterGb} GB free`
    : freeNow !== null
      ? ` · ${humanBytes(freeNow)} free now`
      : "";
  const label = critical ? "💾 Disk pressure (critical)" : "💾 Disk pressure";
  let text = `${label} (${reason}) — ran the disk-cleanup safe preset. Freed ${outcome.freedHuman}${disk}. Details in daemon.log.`;
  const stillLow = freeNow !== null && freeNow < minFreeBytes
    || (outcome.diskAfterGb !== undefined && outcome.diskAfterGb * 1e9 < minFreeBytes);
  if (stillLow) {
    text += `\n⚠︎ Still low on space. Medium targets (ML models, project node_modules) need a human call:\npython3 ${scriptPath} --preset full --allow-medium --go --empty-trash`;
  }
  return text;
}

/**
 * One bounded line for a level observed while cleanup is not admitted. It must never
 * claim a cleanup ran: the executor was deliberately not invoked.
 */
function observedPressureMessage(
  reason: string,
  kind: "pressure" | "critical",
  freeNow: number,
  minFreeBytes: number,
  scriptPath: string,
  skipped: "cooldown" | "in-flight",
): string {
  const label = kind === "critical" ? "💾 Disk pressure (critical)" : "💾 Disk pressure";
  const why = skipped === "in-flight" ? "cleanup is already running" : "cleanup is on cooldown";
  let text = `${label} (${reason}) — ${humanBytes(freeNow)} free now; ${why}, so this is an observation, not another cleanup run.`;
  if (freeNow < minFreeBytes) {
    text += `\n⚠︎ Still low on space. Medium targets (ML models, project node_modules) need a human call:\npython3 ${scriptPath} --preset full --allow-medium --go --empty-trash`;
  }
  return text;
}

/** One bounded recovery line: current free, episode low, run count, window. */
function recoveryMessage(ep: EpisodeState, freeNow: number, runs: number, windowMs: number): string {
  const low = ep.lowestFreeBytes !== null ? `, lowest ${humanBytes(ep.lowestFreeBytes)}` : "";
  const recoveredAt = ep.recoveredAt ? Date.parse(ep.recoveredAt) : NaN;
  const startedAt = Date.parse(ep.startedAt);
  const spanMin = Number.isFinite(recoveredAt) && Number.isFinite(startedAt)
    ? Math.max(1, Math.round((recoveredAt - startedAt) / 60_000))
    : null;
  return `💾 Disk recovered — ${humanBytes(freeNow)} free now${low}; ${runs} cleanup run${runs === 1 ? "" : "s"}${spanMin !== null ? ` over ${spanMin} min` : ""}. ` +
    `This stays one pressure episode: no repeat notices unless space deteriorates critically within the ${Math.round(windowMs / 60_000)}-min decision window.`;
}

// ─── default executor ───────────────────────────────────────────────────────

function defaultExecute(cmd: string, args: string[], timeoutMs: number): Promise<ExecuteResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: null, stdout: "", stderr: "", error: errText(e) });
      return;
    }
    const done = (r: ExecuteResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already dead */ }
      done({ code: child.exitCode, stdout, stderr, error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", (e) => done({ code: null, stdout, stderr, error: errText(e) }));
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
}

// ─── global hook (wired into util.errorMessage) ─────────────────────────────

let active: DiskGuard | null = null;

/**
 * Tripwire for the app-wide error formatter: reacts only to ENOSPC, only while a
 * guard is installed, never throws. Errors swallowed by inner catch blocks (agent
 * runs, transports, plugins) reach the harness through here.
 */
export function noteDiskError(err: unknown): void {
  if (!active || !isEnospc(err)) return;
  try {
    active.checkNow("error-hook");
  } catch {
    /* never throw from an error formatter */
  }
}

/** Install the process-level guard. A previously installed guard is disposed. */
export function installDiskGuard(opts: DiskGuardOptions): DiskGuard {
  active?.dispose();
  const guard = new DiskGuard(opts);
  active = guard;
  return guard.install();
}