import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  deriveDisplayGeometry,
  isPlaceholderProbe,
  normalizeRotation,
  parseFfprobeJson,
  probeVideoGeometry,
  uploadMetadata,
  usableMasterGap,
  verifyAdvertisedMetadata,
} from "./media-geometry.js";
import { testTmpDir } from "../test-temp.js";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("display geometry (bd pibot-0xpf.10)", () => {
  it("keeps landscape proportions", () => {
    const g = deriveDisplayGeometry({ width: 1920, height: 1080, sampleAspectRatio: "1:1", durationSec: 12 });
    expect(g).toMatchObject({ displayWidth: 1920, displayHeight: 1080, aspectRatio: "16:9", sarSource: "reported" });
  });

  it("keeps portrait proportions", () => {
    const g = deriveDisplayGeometry({ width: 1080, height: 1920, sampleAspectRatio: "1:1", durationSec: 12 });
    expect(g).toMatchObject({ displayWidth: 1080, displayHeight: 1920, aspectRatio: "9:16" });
  });

  it("applies non-square SAR instead of advertising coded pixels", () => {
    const g = deriveDisplayGeometry({ width: 720, height: 480, sampleAspectRatio: "32:27", displayAspectRatio: "16:9", durationSec: 30 });
    expect(g.displayWidth).toBe(853);
    expect(g.displayHeight).toBe(480);
    expect(g.sarSource).toBe("reported");
    expect(g.darMismatch).toBeUndefined();
    expect(g.displayWidth / g.displayHeight).toBeCloseTo(16 / 9, 2);
  });

  it("treats an unknown SAR as 1:1 but records that it was assumed", () => {
    const g = deriveDisplayGeometry({ width: 640, height: 360, sampleAspectRatio: "0:1", durationSec: 1 });
    expect(g).toMatchObject({ displayWidth: 640, displayHeight: 360, sarSource: "assumed", aspectRatio: "16:9" });
  });

  it("flags a DAR that contradicts the SAR-derived display ratio", () => {
    const g = deriveDisplayGeometry({ width: 720, height: 480, sampleAspectRatio: "1:1", displayAspectRatio: "16:9", durationSec: 30 });
    expect(g.darMismatch).toContain("but DAR says 16:9");
  });

  it("refuses placeholder 1x1 geometry instead of deriving a square frame", () => {
    expect(isPlaceholderProbe({ width: 1, height: 1, durationSec: 0 })).toBe(true);
    expect(() => deriveDisplayGeometry({ width: 1, height: 1, durationSec: 12 })).toThrow(/placeholder or invalid/);
  });

  // bd pibot-0xpf.10: a display-matrix rotation is a VIEWER operation, not a coded change.
  it("normalizes a raw display-matrix angle to a quarter turn", () => {
    expect(normalizeRotation(90)).toBe(90);
    expect(normalizeRotation(-90)).toBe(270);
    expect(normalizeRotation(450)).toBe(90);
    expect(normalizeRotation(360)).toBe(0);
    expect(normalizeRotation(undefined)).toBe(0);
  });

  // review fix (bd pibot-0xpf.10): a 45° display matrix is NOT a quarter turn and must not be
  // rounded into one — rounding advertised a portrait box for a landscape clip and claimed a
  // rotation the source does not support.
  it("does not round a non-quarter-turn angle into a fabricated rotation", () => {
    expect(normalizeRotation(37)).toBeUndefined();
    expect(normalizeRotation(45)).toBeUndefined();
    expect(normalizeRotation(135)).toBeUndefined();
    expect(() => deriveDisplayGeometry({ width: 320, height: 180, sampleAspectRatio: "1:1", durationSec: 1, rotation: 45 }))
      .toThrow(/not a quarter turn/);
    expect(() => uploadMetadata({ width: 320, height: 180, sampleAspectRatio: "1:1", durationSec: 1, rotation: 45 }))
      .toThrow(/not a quarter turn/);
  });

  it("accepts quarter turns within a float tolerance but not real intermediate angles", () => {
    expect(normalizeRotation(89.7)).toBe(90);
    expect(normalizeRotation(270.4)).toBe(270);
    expect(normalizeRotation(44.6)).toBeUndefined();
  });

  it("swaps the displayed box for a 90°/270° rotation so portrait stays portrait", () => {
    const rotated = deriveDisplayGeometry({ width: 1920, height: 1080, sampleAspectRatio: "1:1", durationSec: 12, rotation: 90 });
    expect(rotated).toMatchObject({ codedWidth: 1920, codedHeight: 1080, displayWidth: 1080, displayHeight: 1920, aspectRatio: "9:16", rotation: 90 });
    const reversed = deriveDisplayGeometry({ width: 1920, height: 1080, sampleAspectRatio: "1:1", durationSec: 12, rotation: 270 });
    expect(reversed).toMatchObject({ displayWidth: 1080, displayHeight: 1920, rotation: 270 });
  });

  it("applies rotation AFTER SAR so an anamorphic rotated clip keeps its display ratio", () => {
    // coded 720x480, SAR 32:27 → 853x480 SAR-corrected; rotated 90° → 480x853
    const g = deriveDisplayGeometry({ width: 720, height: 480, sampleAspectRatio: "32:27", durationSec: 30, rotation: 90 });
    expect(g).toMatchObject({ displayWidth: 480, displayHeight: 853, rotation: 90 });
  });

  it("leaves a 180° rotation's box unchanged but records it", () => {
    const g = deriveDisplayGeometry({ width: 640, height: 360, sampleAspectRatio: "1:1", durationSec: 1, rotation: 180 });
    expect(g).toMatchObject({ displayWidth: 640, displayHeight: 360, rotation: 180 });
  });

  // review fix (bd pibot-0xpf.10): ffprobe's DAR describes the CODED (pre-rotation) frame, so a
  // rotated portrait clip with SAR 1:1 and DAR 16:9 is consistent, not contradictory.
  it("does not flag a rotated clip's pre-rotation DAR as contradictory", () => {
    const rot90 = deriveDisplayGeometry({ width: 320, height: 180, sampleAspectRatio: "1:1", displayAspectRatio: "16:9", durationSec: 1, rotation: 90 });
    expect(rot90).toMatchObject({ displayWidth: 180, displayHeight: 320, rotation: 90 });
    expect(rot90.darMismatch).toBeUndefined();

    const rot270 = deriveDisplayGeometry({ width: 320, height: 180, sampleAspectRatio: "1:1", displayAspectRatio: "16:9", durationSec: 1, rotation: 270 });
    expect(rot270).toMatchObject({ displayWidth: 180, displayHeight: 320, rotation: 270 });
    expect(rot270.darMismatch).toBeUndefined();
  });

  it("still flags a truly contradictory DAR after accounting for rotation", () => {
    // coded 320x180 with SAR 1:1 is 16:9; a DAR of 4:3 is wrong for the coded frame even rotated.
    const g = deriveDisplayGeometry({ width: 320, height: 180, sampleAspectRatio: "1:1", displayAspectRatio: "4:3", durationSec: 1, rotation: 90 });
    expect(g.darMismatch).toContain("but DAR says 4:3");
  });

  it("compares SAR-and-rotation display geometry against the DAR consistently", () => {
    // coded 720x480, SAR 32:27 → 853x480 (16:9); rotated 90° → 480x853 (≈9:16). ffprobe's DAR for
    // such a stream is the coded 16:9, whose inverse is the displayed 9:16.
    const g = deriveDisplayGeometry({ width: 720, height: 480, sampleAspectRatio: "32:27", displayAspectRatio: "16:9", durationSec: 30, rotation: 90 });
    expect(g).toMatchObject({ displayWidth: 480, displayHeight: 853, rotation: 90 });
    expect(g.darMismatch).toBeUndefined();
  });
});

describe("upload metadata truthfulness (bd pibot-0xpf.10)", () => {
  it("advertises display dimensions and the probed duration, never 1x1/0", () => {
    const meta = uploadMetadata({ width: 1080, height: 1920, sampleAspectRatio: "1:1", durationSec: 12.3456 });
    expect(meta).toMatchObject({ width: 1080, height: 1920, durationSec: 12.346, aspectRatio: "9:16", rendition: "master" });
  });

  it("refuses to build upload metadata from a placeholder probe", () => {
    expect(() => uploadMetadata({ width: 1, height: 1, durationSec: 0 })).toThrow(/placeholder\/missing metadata/);
    expect(() => uploadMetadata({ width: 1920, height: 1080, durationSec: 0 })).toThrow(/placeholder\/missing metadata/);
  });

  it("distinguishes a labelled preview from a usable master", () => {
    const preview = uploadMetadata({ width: 480, height: 270, durationSec: 132.033 }, { rendition: "preview" });
    expect(usableMasterGap(preview)).toContain("labelled preview");
    const master = uploadMetadata({ width: 480, height: 270, durationSec: 132.033 });
    expect(usableMasterGap(master)).toBeUndefined();
  });

  it("verifies advertised metadata against an independent probe", () => {
    const probe = { width: 720, height: 480, sampleAspectRatio: "32:27", displayAspectRatio: "16:9", durationSec: 30.5 };
    expect(verifyAdvertisedMetadata({ width: 853, height: 480, durationSec: 30.5 }, probe)).toEqual([]);
    const gaps = verifyAdvertisedMetadata({ width: 720, height: 480, durationSec: 0 }, probe);
    expect(gaps[0]).toContain("display geometry is 853x480");
    expect(gaps.join("\n")).toContain("advertised duration 0s does not match probed 30.500s");
  });

  it("flags a preview that is presented as the master", () => {
    const gaps = verifyAdvertisedMetadata(
      { width: 480, height: 270, durationSec: 132.033 },
      { width: 480, height: 270, sampleAspectRatio: "1:1", durationSec: 132.033 },
      { rendition: "preview" },
    );
    expect(gaps).toEqual(["a preview rendition cannot satisfy a usable-master contract"]);
  });

  it("parses ffprobe JSON into a probe without inventing values", () => {
    const probe = parseFfprobeJson(JSON.stringify({
      streams: [{ width: 1080, height: 1920, sample_aspect_ratio: "1:1", display_aspect_ratio: "9:16" }],
      format: { duration: "132.033021" },
    }));
    expect(probe).toEqual({ width: 1080, height: 1920, sampleAspectRatio: "1:1", displayAspectRatio: "9:16", durationSec: 132.033021 });
  });

  it("reads a display-matrix rotation from ffprobe side data", () => {
    const probe = parseFfprobeJson(JSON.stringify({
      streams: [{ width: 1920, height: 1080, sample_aspect_ratio: "1:1", display_aspect_ratio: "16:9", side_data_list: [{ side_data_type: "Display Matrix", rotation: 90 }] }],
      format: { duration: "12.0" },
    }));
    expect(probe.rotation).toBe(90);
    expect(deriveDisplayGeometry(probe)).toMatchObject({ displayWidth: 1080, displayHeight: 1920, rotation: 90 });
  });
});

describe.skipIf(!hasFfmpeg)("synthetic local media probing (bd pibot-0xpf.10)", () => {
  const dir = testTmpDir("pibot-media-geometry-");
  const make = (name: string, size: string, sar?: string) => {
    const file = path.join(dir, name);
    const args = ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc=size=${size}:rate=10`, "-t", "1"];
    if (sar) args.push("-vf", `setsar=${sar}`);
    args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", file);
    execFileSync("ffmpeg", args, { stdio: "ignore" });
    return file;
  };
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it("probes landscape, portrait and anamorphic fixtures independently", async () => {
    const landscape = await probeVideoGeometry(make("landscape.mp4", "320x180"));
    expect(deriveDisplayGeometry(landscape)).toMatchObject({ displayWidth: 320, displayHeight: 180, aspectRatio: "16:9" });

    const portrait = await probeVideoGeometry(make("portrait.mp4", "180x320"));
    expect(deriveDisplayGeometry(portrait)).toMatchObject({ displayWidth: 180, displayHeight: 320, aspectRatio: "9:16" });

    const anamorphicProbe = await probeVideoGeometry(make("anamorphic.mp4", "720x480", "32/27"));
    const anamorphic = deriveDisplayGeometry(anamorphicProbe);
    expect(anamorphic.displayHeight).toBe(480);
    expect(anamorphic.displayWidth).toBeGreaterThan(720);
    expect(anamorphic.displayWidth / anamorphic.displayHeight).toBeCloseTo(16 / 9, 1);
  });

  it("verifies metadata generated from the probe against the same independent probe", async () => {
    const probe = await probeVideoGeometry(make("verified.mp4", "180x320"));
    const meta = uploadMetadata(probe);
    expect(meta.durationSec).toBeGreaterThan(0);
    expect(verifyAdvertisedMetadata(meta, probe)).toEqual([]);
  });

  it("rejects advertising the legacy 1x1/0 placeholder for a real file", async () => {
    const probe = await probeVideoGeometry(make("placeholder-check.mp4", "320x180"));
    const gaps = verifyAdvertisedMetadata({ width: 1, height: 1, durationSec: 0 }, probe);
    expect(gaps.join("\n")).toContain("display geometry is 320x180");
  });

  it("probes a display-matrix rotation on a real file and advertises the rotated box", async () => {
    // landscape source re-tagged with a 90° display matrix (as a portrait phone clip is stored)
    const rotated = path.join(dir, "rotated.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-display_rotation", "90", "-i", make("rotated-src.mp4", "320x180"), "-c", "copy", rotated], { stdio: "ignore" });
    const probe = await probeVideoGeometry(rotated);
    expect(probe.rotation).toBe(90);
    // ffprobe reports the pre-rotation DAR (16:9) for this stream; the rotated display box is
    // 9:16 and must NOT be flagged as contradicting it (review fix).
    expect(probe.displayAspectRatio).toBe("16:9");
    expect(deriveDisplayGeometry(probe).darMismatch).toBeUndefined();
    const meta = uploadMetadata(probe);
    expect(meta).toMatchObject({ width: 180, height: 320, rotation: 90 });
    expect(meta.durationSec).toBeGreaterThan(0);
    // the advertised metadata verifies against the same independent probe with no gaps
    expect(verifyAdvertisedMetadata(meta, probe)).toEqual([]);
  });

  // review fix (bd pibot-0xpf.10): a real 45° display matrix must not be rounded into 90°.
  it("refuses to fabricate a quarter turn for a real 45° display matrix", async () => {
    const angled = path.join(dir, "angled-45.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-display_rotation", "45", "-i", make("angled-src.mp4", "320x180"), "-c", "copy", angled], { stdio: "ignore" });
    const probe = await probeVideoGeometry(angled);
    expect(probe.rotation).toBe(45);
    // the actual upload geometry would be 320x180, never a fabricated 180x320 portrait
    expect(() => deriveDisplayGeometry(probe)).toThrow(/not a quarter turn/);
    expect(() => uploadMetadata(probe)).toThrow(/not a quarter turn/);
  });
});
