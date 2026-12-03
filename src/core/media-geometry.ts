// ─── Truthful video geometry and upload metadata (bd pibot-0xpf.10) ──────────
//
// Nov 10 23:43 CET: delivered interview clips looked square/distorted. Independent review of
// the Telegram metadata showed width=1, height=1, duration=0 — defective ADVERTISED metadata,
// not proof of square decoded pixels. The original clips travelled through a user-account
// uploader (out=true), so the producer is outside this repository's Bot API path; this module
// is the truthful contract + probe an uploader must use instead of 1×1/0 placeholders.
//
// Rules:
//  • Display geometry is SAR/DAR aware: coded 720×480 with SAR 32:27 displays as 853×480
//    (≈16:9). Advertising coded dimensions would change the apparent aspect ratio.
//  • A probe with missing/placeholder width, height or duration is refused, never uploaded
//    with 1×1/0 defaults.
//  • `master` and `preview` are explicit. A labelled low-quality preview can never silently
//    satisfy a usable-master contract.
//  • Only local files are probed. Callers must reuse an existing bounded task/session/artifact
//    reference; this module never downloads or transcodes media.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface MediaProbe {
  /** coded pixel width from the stream */
  width: number;
  /** coded pixel height from the stream */
  height: number;
  /** ffprobe sample_aspect_ratio, e.g. "32:27"; absent/0:1 means unknown */
  sampleAspectRatio?: string;
  /** ffprobe display_aspect_ratio, e.g. "16:9" */
  displayAspectRatio?: string;
  /** container duration in seconds; 0/absent is a placeholder, not a usable master */
  durationSec?: number;
  /** display-matrix rotation in degrees (0/90/180/270), when the container carries one */
  rotation?: number;
}

export interface Ratio {
  num: number;
  den: number;
}

export interface DisplayGeometry {
  codedWidth: number;
  codedHeight: number;
  /** displayed pixel dimensions after applying SAR */
  displayWidth: number;
  displayHeight: number;
  sar: Ratio;
  /** "reported" when ffprobe supplied a usable SAR; "assumed" for 1:1 fallbacks */
  sarSource: "reported" | "assumed";
  /** reduced display aspect ratio, e.g. "16:9" */
  aspectRatio: string;
  /** present when ffprobe's DAR contradicts the SAR-derived display ratio */
  darMismatch?: string;
  /** normalized display-matrix rotation (0/90/180/270); 0 when none */
  rotation: number;
}

/** A display-matrix angle this close to a quarter turn is read as that quarter turn; anything
 *  further off is UNSUPPORTED and never rounded into one (review fix). Encoders write exact
 *  multiples of 90, so this tolerance only absorbs float representation, not real angles. */
const ROTATION_TOLERANCE_DEGREES = 1;

/**
 * Normalize a display-matrix angle to the quarter turn it actually is, or `undefined` when the
 * angle is a supported number but NOT a quarter turn. `undefined` as the INPUT means "no rotation
 * data" and is upright (0). The distinction matters: rounding 45° to 90° would advertise a
 * portrait box for a clip nobody asked to present portrait, i.e. fabricate a quarter turn. A
 * caller that cannot honour an arbitrary angle must withhold geometry, not invent it.
 */
export function normalizeRotation(degrees: number | undefined): 0 | 90 | 180 | 270 | undefined {
  if (!Number.isFinite(degrees)) return 0; // no rotation data → upright
  const angle = degrees as number;
  const nearestQuarter = Math.round(angle / 90) * 90;
  if (Math.abs(angle - nearestQuarter) > ROTATION_TOLERANCE_DEGREES) return undefined;
  const normalized = ((nearestQuarter % 360) + 360) % 360;
  return (normalized === 90 || normalized === 180 || normalized === 270 ? normalized : 0) as 0 | 90 | 180 | 270;
}

export type Rendition = "master" | "preview";

export interface UploadMetadata {
  /** display width the platform should advertise (never coded width on anamorphic/rotated media) */
  width: number;
  height: number;
  durationSec: number;
  aspectRatio: string;
  /** coded dimensions kept as provenance for review, not for upload */
  codedWidth: number;
  codedHeight: number;
  sar: string;
  rendition: Rendition;
  /** display-matrix rotation normalized to a quarter turn (0/90/180/270); sent as metadata only */
  rotation: number;
}

/** Parse "32:27", "32/27" or "1.185"; unusable/zero values return undefined. */
export function parseRatio(value: string | undefined): Ratio | undefined {
  if (!value) return undefined;
  const text = value.trim();
  if (!text || /^(?:n\/a|unknown|0:1|0\/1|0:0)$/i.test(text)) return undefined;
  const match = text.match(/^(\d+(?:\.\d+)?)\s*[:\/]\s*(\d+(?:\.\d+)?)$/);
  if (!match) {
    const single = Number(text);
    return Number.isFinite(single) && single > 0 ? { num: single, den: 1 } : undefined;
  }
  const num = Number(match[1]);
  const den = Number(match[2]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return undefined;
  return { num, den };
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

function ratioLabel(width: number, height: number): string {
  const divisor = gcd(Math.round(width), Math.round(height)) || 1;
  return `${Math.round(width) / divisor}:${Math.round(height) / divisor}`;
}

/** True when dimensions/duration look like the 1×1/0 placeholder that started this bead. */
export function isPlaceholderProbe(probe: MediaProbe): boolean {
  return !Number.isFinite(probe.width) || !Number.isFinite(probe.height)
    || probe.width <= 1 || probe.height <= 1
    || !Number.isFinite(probe.durationSec) || (probe.durationSec ?? 0) <= 0;
}

/**
 * Apply SAR to coded pixels. Refuses placeholder geometry so an uploader cannot "successfully"
 * derive 1×1 or a zero-length clip. A valid portrait, landscape or anamorphic source passes.
 */
export function deriveDisplayGeometry(probe: MediaProbe): DisplayGeometry {
  if (!Number.isSafeInteger(probe.width) || !Number.isSafeInteger(probe.height) || probe.width <= 1 || probe.height <= 1) {
    throw new Error(`refused: video geometry ${probe.width}x${probe.height} is a placeholder or invalid, not a real frame size`);
  }
  const reported = parseRatio(probe.sampleAspectRatio);
  const sar = reported ?? { num: 1, den: 1 };
  // Rotation is a DISPLAY operation applied after SAR: rotate the SAR-corrected frame by a
  // quarter turn, swapping width/height for 90°/270° so the advertised box matches what a
  // viewer actually sees (a portrait phone clip stored landscape+rotated stays portrait).
  // A NON-quarter-turn display matrix is refused rather than rounded: we cannot express it in
  // the Bot API's integer geometry, and inventing a quarter turn would mislabel the aspect
  // ratio (review fix). Callers that catch this fall back to streaming-only, which is truthful.
  const rotation = normalizeRotation(probe.rotation);
  if (rotation === undefined) {
    throw new Error(`refused: display-matrix rotation ${probe.rotation}° is not a quarter turn; refusing to advertise geometry that would misrepresent the video`);
  }
  const rotated = rotation === 90 || rotation === 270;
  const sarWidth = (probe.width * sar.num) / sar.den;
  const displayWidth = Math.max(1, Math.round(rotated ? probe.height : sarWidth));
  const displayHeight = Math.max(1, Math.round(rotated ? sarWidth : probe.height));
  const aspectRatio = ratioLabel(displayWidth, displayHeight);

  let darMismatch: string | undefined;
  const dar = parseRatio(probe.displayAspectRatio);
  if (dar) {
    // ffprobe's DAR is computed from the CODED frame's SAR, i.e. BEFORE the display matrix turns
    // it. Compare like with like: under a 90°/270° rotation the displayed ratio is the coded
    // DAR's inverse, so invert the declared ratio too before the check. Comparing the rotated
    // box against the unrotated DAR falsely flagged a perfectly consistent portrait clip whose
    // DAR is 16:9, SAR 1:1 and rotation 90° (review fix). A truly contradictory DAR — wrong for
    // the coded frame — still differs after this adjustment and is still flagged.
    const declared = (rotation === 90 || rotation === 270) ? dar.den / dar.num : dar.num / dar.den;
    const derived = displayWidth / displayHeight;
    if (Math.abs(derived - declared) / declared > 0.02) {
      darMismatch = `stream ${probe.width}x${probe.height} with SAR ${sar.num}:${sar.den}${rotation ? ` rotated ${rotation}°` : ""} displays as ${aspectRatio} (${displayWidth}x${displayHeight}), but DAR says ${dar.num}:${dar.den}`;
    }
  }

  return {
    codedWidth: probe.width,
    codedHeight: probe.height,
    displayWidth,
    displayHeight,
    sar,
    sarSource: reported ? "reported" : "assumed",
    aspectRatio,
    rotation,
    ...(darMismatch ? { darMismatch } : {}),
  };
}

/**
 * The metadata an uploader may advertise. Width/height are DISPLAY dimensions (what a viewer
 * sees) and duration must come from the probe. Refuses placeholders instead of writing 1×1/0.
 */
export function uploadMetadata(probe: MediaProbe, opts: { rendition?: Rendition } = {}): UploadMetadata {
  if (isPlaceholderProbe(probe)) {
    throw new Error(
      `refused: video probe ${probe.width ?? "?"}x${probe.height ?? "?"} duration ${probe.durationSec ?? "?"}s is placeholder/missing metadata; probe the real file instead of advertising 1x1/0`,
    );
  }
  const geometry = deriveDisplayGeometry(probe);
  return {
    width: geometry.displayWidth,
    height: geometry.displayHeight,
    durationSec: Number((probe.durationSec as number).toFixed(3)),
    aspectRatio: geometry.aspectRatio,
    codedWidth: geometry.codedWidth,
    codedHeight: geometry.codedHeight,
    sar: `${geometry.sar.num}:${geometry.sar.den}`,
    rendition: opts.rendition ?? "master",
    rotation: geometry.rotation,
  };
}

/** A preview may be delivered as such, but it can never satisfy a usable-master contract. */
export function usableMasterGap(metadata: UploadMetadata): string | undefined {
  return metadata.rendition === "preview"
    ? "refused: this rendition is a labelled preview, not a usable master; deliver it as preview or produce the master"
    : undefined;
}

/**
 * Compare what an uploader ADVERTISED with an independent probe. Returns precise gaps.
 * A preview is also a gap when the contract asked for a master (`expectMaster`, default true).
 */
export function verifyAdvertisedMetadata(
  advertised: { width?: number; height?: number; durationSec?: number },
  probe: MediaProbe,
  opts: { expectMaster?: boolean; rendition?: Rendition } = {},
): string[] {
  const gaps: string[] = [];
  let geometry: DisplayGeometry;
  try {
    geometry = deriveDisplayGeometry(probe);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  if (advertised.width !== geometry.displayWidth || advertised.height !== geometry.displayHeight) {
    gaps.push(
      `advertised ${advertised.width ?? "?"}x${advertised.height ?? "?"} but display geometry is ${geometry.displayWidth}x${geometry.displayHeight} (coded ${probe.width}x${probe.height}, SAR ${geometry.sar.num}:${geometry.sar.den}, ${geometry.aspectRatio})`,
    );
  }
  const duration = probe.durationSec;
  if (!Number.isFinite(duration) || (duration as number) <= 0) {
    gaps.push("probe has no usable duration; advertised duration cannot be verified");
  } else if (!Number.isFinite(advertised.durationSec) || Math.abs((advertised.durationSec as number) - (duration as number)) > 0.5) {
    gaps.push(`advertised duration ${advertised.durationSec ?? "?"}s does not match probed ${(duration as number).toFixed(3)}s`);
  }
  if (geometry.darMismatch) gaps.push(geometry.darMismatch);
  if (opts.expectMaster !== false && opts.rendition === "preview") {
    gaps.push("a preview rendition cannot satisfy a usable-master contract");
  }
  return gaps;
}

/** Parse the compact JSON produced by probeVideoGeometry's ffprobe invocation. */
export function parseFfprobeJson(text: string): MediaProbe {
  const parsed = JSON.parse(text) as {
    streams?: Array<{
      width?: number;
      height?: number;
      sample_aspect_ratio?: string;
      display_aspect_ratio?: string;
      side_data_list?: Array<{ rotation?: number | string }>;
    }>;
    format?: { duration?: string };
  };
  const stream = parsed.streams?.find((candidate) => Number(candidate.width) > 0 && Number(candidate.height) > 0) ?? parsed.streams?.[0];
  const duration = Number(parsed.format?.duration);
  // Rotation arrives via the Display Matrix side data (`stream_side_data=rotation`); a legacy
  // `rotate` tag is read as a fallback. It is NOT the coded frame — it tells a viewer to turn
  // the picture, so display geometry must apply it (bd pibot-0xpf.10).
  const sideRotation = stream?.side_data_list?.find((side) => side.rotation !== undefined)?.rotation;
  const rotation = Number(sideRotation);
  return {
    width: Number(stream?.width ?? 0),
    height: Number(stream?.height ?? 0),
    ...(stream?.sample_aspect_ratio ? { sampleAspectRatio: stream.sample_aspect_ratio } : {}),
    ...(stream?.display_aspect_ratio ? { displayAspectRatio: stream.display_aspect_ratio } : {}),
    ...(Number.isFinite(duration) ? { durationSec: duration } : {}),
    ...(Number.isFinite(rotation) ? { rotation } : {}),
  };
}

/**
 * Probe one EXISTING local file with ffprobe (read-only; no network, no transcode). Callers
 * must pass a bounded task/session/artifact path, not re-download an original.
 */
export async function probeVideoGeometry(
  filePath: string,
  opts: { ffprobeBin?: string; run?: (bin: string, args: string[]) => Promise<{ stdout: string }> } = {},
): Promise<MediaProbe> {
  const bin = opts.ffprobeBin ?? "ffprobe";
  const args = [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height,sample_aspect_ratio,display_aspect_ratio:stream_side_data=rotation:format=duration",
    "-of", "json",
    filePath,
  ];
  const invoke = opts.run ?? ((command: string, argv: string[]) => run(command, argv, { timeout: 30_000, maxBuffer: 1_000_000 }));
  const { stdout } = await invoke(bin, args);
  const probe = parseFfprobeJson(stdout);
  if (!Number.isSafeInteger(probe.width) || !Number.isSafeInteger(probe.height) || probe.width <= 0 || probe.height <= 0) {
    throw new Error(`refused: no decodable video stream in ${filePath}`);
  }
  return probe;
}
