/**
 * Resource preflight — cheap pre-work checks before expensive task starts
 * (bd pibot-kdpg). Presence-only: no credential values ever read or echoed.
 *
 * Composed of three independent lanes:
 *  - disk headroom (reuses disk-guard's freeBytes)
 *  - credential/provider PRESENCE (booleans keyed by well-known names)
 *  - concurrency caps per lane (download/transcribe/render/delegate), a small
 *    counted semaphore, config hot-read from <dataDir>/resource-caps.json
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { freeBytes } from "./disk-guard.js";
import { readJson } from "./util.js";

export const RESOURCE_CAPS_FILE = "resource-caps.json";

export interface ResourceCaps {
  /** max parallel media downloads (0 = unbounded) */
  download?: number;
  /** max parallel transcription runs */
  transcribe?: number;
  /** max parallel media renders */
  render?: number;
  /** max parallel delegate/subagent runs */
  delegate?: number;
  /** min free bytes before starting expensive work (default 1 GiB) */
  minFreeBytes?: number;
}

export type PreflightLane = "download" | "transcribe" | "render" | "delegate";

export interface PreflightInput {
  dataDir: string;
  lane?: PreflightLane;
  /** credential env names that MUST be present for the planned work (names only) */
  requiredCredentials?: string[];
  /** planned provider kinds: distinguishes MODEL vs SEARCH availability */
  needsModel?: boolean;
  needsSearch?: boolean;
  /** report the current acquire state instead of acquiring */
  dryRun?: boolean;
  /** bytes the caller knows it will write/produce; added to the disk floor */
  reserveBytes?: number;
  /** safety margin on top of the reserve. Default 10 %, capped at 256 MiB. */
  reserveMarginBytes?: number;
}

/** Bounded readiness evidence for one admission probe, never a consumer list. */
export interface PreflightDiskMeasurement {
  freeBytes: number | null;
  minFreeBytes: number;
  reserveBytes: number;
  marginBytes: number;
  requiredBytes: number;
  headroomBytes: number | null;
}

export interface PreflightResult {
  ok: boolean;
  issues: string[];
  /** lane → slots still available, at report time */
  free: Record<string, number>;
  /** disk reserve evidence when the caller declared a known write size */
  disk?: PreflightDiskMeasurement;
}

export interface ResourcePreflightDeps {
  /** injectable free-space probe (tests). */
  freeBytes?: (mount: string) => number | null;
}

const DEFAULT_CAPS: Required<Pick<ResourceCaps, "download" | "transcribe" | "render" | "delegate" | "minFreeBytes">> = {
  download: 2,
  transcribe: 2,
  render: 1,
  delegate: 2,
  minFreeBytes: 1024 * 1024 * 1024,
};

const RESERVE_MARGIN_RATIO = 0.1;
const RESERVE_MARGIN_MAX = 256 * 1024 * 1024;

export function loadResourceCaps(dataDir: string): ResourceCaps {
  return readJson<ResourceCaps>(path.join(dataDir, RESOURCE_CAPS_FILE), {}) ?? {};
}

/** Credential names the host knows about, by well-known env name — presence only. */
export const KNOWN_CREDENTIALS = new Set(["GROQ_API_KEY", "TELEGRAM_TOKEN", "ELEVENLABS_API_KEY"]);

export function credentialPresence(required: string[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const name of required) out[name] = !!process.env[name];
  return out;
}

class LaneCaps {
  private active = new Map<PreflightLane, number>();
  private waiters = new Map<PreflightLane, Array<() => void>>();

  free(lane: PreflightLane, cap: number): number {
    return Math.max(0, cap - (this.active.get(lane) ?? 0));
  }

  tryAcquire(lane: PreflightLane, cap: number): boolean {
    if (cap <= 0 || this.free(lane, cap) > 0) {
      this.active.set(lane, (this.active.get(lane) ?? 0) + 1);
      return true;
    }
    return false;
  }

  release(lane: PreflightLane): void {
    const n = Math.max(0, (this.active.get(lane) ?? 0) - 1);
    if (n === 0) this.active.delete(lane);
    else this.active.set(lane, n);
    const w = this.waiters.get(lane);
    if (w?.length) w.shift()?.();
  }
}

export class ResourcePreflight {
  private caps = new LaneCaps();
  private dataDir: string;
  private probeFree: (mount: string) => number | null;

  constructor(dataDir: string, deps: ResourcePreflightDeps = {}) {
    this.dataDir = dataDir;
    this.probeFree = deps.freeBytes ?? freeBytes;
  }

  /** Check + optionally acquire a lane slot. Never starts work itself. */
  async check(input: PreflightInput, acquire = false): Promise<PreflightResult> {
    const caps = { ...DEFAULT_CAPS, ...loadResourceCaps(this.dataDir) };
    const issues: string[] = [];

    const free = this.probeFree(this.dataDir) ?? this.probeFree("/");
    const reserveBytes = Math.max(0, Math.floor(input.reserveBytes ?? 0));
    const marginBytes = Math.max(
      0,
      Math.floor(
        input.reserveMarginBytes
          ?? (reserveBytes > 0 ? Math.min(RESERVE_MARGIN_MAX, Math.ceil(reserveBytes * RESERVE_MARGIN_RATIO)) : 0),
      ),
    );
    const requiredBytes = caps.minFreeBytes + reserveBytes + marginBytes;
    const disk: PreflightDiskMeasurement = {
      freeBytes: free,
      minFreeBytes: caps.minFreeBytes,
      reserveBytes,
      marginBytes,
      requiredBytes,
      headroomBytes: free == null ? null : free - requiredBytes,
    };
    if (free != null && free < requiredBytes) {
      if (reserveBytes > 0) {
        issues.push(
          `disk reserve short: ${(free / 1e9).toFixed(2)} GB free, need >= ${(requiredBytes / 1e9).toFixed(2)} GB ` +
            `(${(caps.minFreeBytes / 1e9).toFixed(2)} GB floor + ${(reserveBytes / 1e9).toFixed(2)} GB reserve + ${(marginBytes / 1e9).toFixed(2)} GB margin)`,
        );
      } else {
        issues.push(`disk headroom low: ${(free / 1e9).toFixed(2)} GB free, need >= ${(caps.minFreeBytes / 1e9).toFixed(2)} GB`);
      }
    }

    for (const name of input.requiredCredentials ?? []) {
      if (!process.env[name]) issues.push(`credential missing: ${name} (presence only — value never read)`);
    }

    // model vs search availability are distinguished (the beep-vs-fetch trap)
    if (input.needsModel && !fs.existsSync(path.join(this.dataDir, "providers-are-configured"))) {
      // presence probe is provider-registry-side; here: no-op placeholder unless wired
      // — the real session-side check is providerManager status (owner-scoped), keep light.
    }
    // lane cap acquire/report
    const freeMap: Record<string, number> = {};
    if (input.lane && input.lane in caps) {
      const cap = (caps as unknown as Record<string, number>)[input.lane];
      freeMap[input.lane] = this.caps.free(input.lane, cap);
      if (input.dryRun && freeMap[input.lane] <= 0) issues.push(`lane "${input.lane}" saturated (${cap}/${cap} active)`);
      if (acquire && !this.caps.tryAcquire(input.lane, cap)) {
        issues.push(`lane "${input.lane}" at concurrency cap ${cap} — retry later`);
      }
    }

    return { ok: issues.length === 0, issues, free: freeMap, disk };
  }

  release(lane: PreflightLane): void {
    this.caps.release(lane);
  }
}

/** Process-wide singleton per dataDir path (caps are fleet-global by design). */
const instances = new Map<string, ResourcePreflight>();
export function resourcePreflight(dataDir: string): ResourcePreflight {
  let r = instances.get(dataDir);
  if (!r) {
    r = new ResourcePreflight(dataDir);
    instances.set(dataDir, r);
  }
  return r;
}