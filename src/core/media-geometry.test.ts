import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  deriveDisplayGeometry,
  isPlaceholderProbe,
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
});
