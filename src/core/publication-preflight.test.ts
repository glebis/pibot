import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  UPLOAD_PERMISSION_PROPOSAL,
  dispatchPublication,
  publicationPreflight,
  validateUploadPermissionRequest,
  type PublicationIntent,
  type UploadCapability,
} from "./publication-preflight.js";
import { testTmpDir } from "../test-temp.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function mediaFile(name = "clip.mp4", body = "fake-mp4-bytes"): string {
  const dir = testTmpDir("pibot-publication-");
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

const AVAILABLE: UploadCapability = {
  available: true,
  boundary: "exec:agent-browser --cdp 9240",
  detail: "an upload subcommand is allowlisted on the pinned endpoint",
};

const BLOCKED: UploadCapability = {
  available: false,
  boundary: "exec:agent-browser --cdp 9240",
  detail: "the curated posting-loop allowlist has no upload subcommand; only open/click/type/fill/snapshot/get/is/wait/screenshot/tab are allowed",
};

function intent(mediaPath: string): PublicationIntent {
  return { mediaPath, caption: "Exact approved caption — do not paraphrase", destination: "x" };
}

describe("publication preflight", () => {
  it("returns one precise blocker and blocks dispatch when upload is unavailable", async () => {
    const dispatch = vi.fn(async () => undefined);
    const report = publicationPreflight({
      intent: intent(mediaFile()),
      upload: BLOCKED,
      approval: { status: "approved" },
      claimedLifecycle: "activated",
    });
    expect(report.ok).toBe(false);
    expect(report.lifecycle).toBe("activated");
    expect(report.blockers.join(" ")).toContain("retained as work evidence");
    expect(report.blocker).toContain("no upload subcommand");
    const result = await dispatchPublication(report, dispatch);
    expect(result.dispatched).toBe(false);
    expect(result.blocker).toContain("no upload subcommand");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps the exact media and caption intent with a caption hash", () => {
    const file = mediaFile();
    const report = publicationPreflight({ intent: intent(file), upload: AVAILABLE, approval: { status: "approved" }, claimedLifecycle: "activated" });
    expect(report.intent.mediaPath).toBe(file);
    expect(report.intent.caption).toBe("Exact approved caption — do not paraphrase");
    expect(report.intent.captionSha256).toBe(hash("Exact approved caption — do not paraphrase"));
    expect(report.media).toMatchObject({ exists: true, regular: true, bytes: 14 });
  });

  it("treats downloaded media and chat delivery as not publication", () => {
    const downloaded = publicationPreflight({
      intent: intent(mediaFile()),
      upload: BLOCKED,
      observed: { downloaded: true },
    });
    expect(downloaded.delivery).toBe("downloaded");
    expect(downloaded.ok).toBe(false);

    const delivered = publicationPreflight({
      intent: intent(mediaFile()),
      upload: BLOCKED,
      observed: { downloaded: true, deliveredToChat: true },
    });
    expect(delivered.delivery).toBe("delivered_to_chat");
    expect(delivered.ok).toBe(false);
    expect(delivered.blocker).toContain("not publication");
  });

  it("clamps a claimed submission to verifiable local stage when upload is missing", () => {
    const report = publicationPreflight({
      intent: intent(mediaFile()),
      upload: BLOCKED,
      observed: { downloaded: true, deliveredToChat: true, submitted: true },
      claimedLifecycle: "staged",
    });
    expect(report.delivery).toBe("delivered_to_chat");
    expect(report.lifecycle).toBe("staged");
    expect(report.dispatchable).toBe(false);
    expect(report.blocker).toBeTruthy();
    expect(report.blockers.join(" ")).toContain("not a submission");
    expect(report.blockers.join(" ")).toContain("retained as work evidence");
  });

  it("reports a timed-out approval before any work as not started, never staged, and never recommends a restart", async () => {
    const dispatch = vi.fn(async () => undefined);
    const report = publicationPreflight({
      intent: intent(mediaFile()),
      upload: BLOCKED,
      approval: { status: "timed_out" },
    });
    expect(report.lifecycle).toBe("not_started");
    expect(report.ok).toBe(false);
    expect(report.dispatchable).toBe(false);
    expect(report.blocker).toContain("timed out");
    expect(report.blocker).toContain("nothing is staged");
    expect(report.blocker).toContain("do not recommend restarting");
    expect(report.unknowns.join(" ")).toContain("no historical evidence");
    const result = await dispatchPublication(report, dispatch);
    expect(result.dispatched).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not erase staged work when a later approval times out", () => {
    const report = publicationPreflight({
      intent: intent(mediaFile()),
      upload: BLOCKED,
      approval: { status: "timed_out" },
      claimedLifecycle: "staged",
    });
    expect(report.lifecycle).toBe("staged");
    expect(report.dispatchable).toBe(false);
    expect(report.blockers.join(" ")).toContain("does not erase");
    expect(report.blockers.join(" ")).toContain("not a restart issue");
    expect(report.unknowns.join(" ")).toContain("whether activation was ever approved is unknown");
  });

  it("retains reported staging when the current upload route is inactive", () => {
    const report = publicationPreflight({
      intent: intent(mediaFile()),
      upload: BLOCKED,
      approval: { status: "approved" },
      claimedLifecycle: "staged",
    });
    expect(report.lifecycle).toBe("staged");
    expect(report.dispatchable).toBe(false);
    expect(report.blocker).toContain("no upload subcommand");
    expect(report.blockers.join(" ")).toContain("retained as work evidence");
    expect(report.blockers.join(" ")).not.toContain("cannot be true");
  });

  it("reports no historical evidence distinctly instead of guessing", () => {
    const report = publicationPreflight({ intent: intent(mediaFile()), upload: BLOCKED, approval: { status: "none" } });
    expect(report.lifecycle).toBe("permission_blocked");
    expect(report.unknowns.join(" ")).toContain("no reported evidence");
    expect(report.dispatchable).toBe(false);
  });

  it("distinguishes an implemented adapter from a permission-blocked one", () => {
    const blocked = publicationPreflight({ intent: intent(mediaFile()), upload: BLOCKED });
    expect(blocked.lifecycle).toBe("permission_blocked");
    const implemented = publicationPreflight({ intent: intent(mediaFile()), upload: BLOCKED, claimedLifecycle: "implemented" });
    expect(implemented.lifecycle).toBe("implemented");
    expect(implemented.ok).toBe(false);
    expect(implemented.blocker).toContain("implemented in source only");
    expect(implemented.blockers.join(" ")).toContain("does not mean the work was never done");
  });

  it("dispatches only an approved, activated, available intent", async () => {
    const dispatch = vi.fn(async () => undefined);
    const report = publicationPreflight({
      intent: intent(mediaFile()),
      upload: AVAILABLE,
      approval: { status: "approved" },
      claimedLifecycle: "activated",
    });
    expect(report.ok).toBe(true);
    expect(report.blocker).toBeUndefined();
    const result = await dispatchPublication(report, dispatch);
    expect(result.dispatched).toBe(true);
    expect(dispatch).toHaveBeenCalledWith(report.intent);
  });

  it("does not repost a confirmed publication or retry an unconfirmed submission", () => {
    const confirmed = publicationPreflight({
      intent: intent(mediaFile()),
      upload: AVAILABLE,
      approval: { status: "approved" },
      claimedLifecycle: "verified",
      observed: { confirmedPublished: true },
    });
    expect(confirmed.delivery).toBe("confirmed_published");
    expect(confirmed.ok).toBe(false);
    expect(confirmed.blocker).toContain("already confirmed");

    const submitted = publicationPreflight({
      intent: intent(mediaFile()),
      upload: AVAILABLE,
      approval: { status: "approved" },
      claimedLifecycle: "verified",
      observed: { submitted: true },
    });
    expect(submitted.delivery).toBe("submitted");
    expect(submitted.ok).toBe(false);
    expect(submitted.blocker).toContain("unconfirmed");
    expect(submitted.blocker).toContain("do not repost");
  });

  it("refuses pending or absent approval", () => {
    const pending = publicationPreflight({ intent: intent(mediaFile()), upload: AVAILABLE, approval: { status: "pending" }, claimedLifecycle: "activated" });
    expect(pending.ok).toBe(false);
    expect(pending.blocker).toContain("pending");
    const none = publicationPreflight({ intent: intent(mediaFile()), upload: AVAILABLE, claimedLifecycle: "activated" });
    expect(none.ok).toBe(false);
    expect(none.blocker).toContain("no approval");
  });

  it("always returns a blocker when an approved route is not yet activated", () => {
    for (const claimedLifecycle of ["not_started", "staged", "permission_blocked"] as const) {
      const report = publicationPreflight({ intent: intent(mediaFile()), upload: AVAILABLE, approval: { status: "approved" }, claimedLifecycle });
      expect(report.ok).toBe(false);
      expect(report.blocker).toBeTruthy();
      expect(report.blocker).toContain("not dispatchable");
    }
  });

  it("rejects missing or non-regular media", () => {
    const missing = publicationPreflight({ intent: intent(path.join(testTmpDir("pibot-publication-"), "absent.mp4")), upload: AVAILABLE, approval: { status: "approved" }, claimedLifecycle: "activated" });
    expect(missing.ok).toBe(false);
    expect(missing.blocker).toContain("does not exist");
    const directory = testTmpDir("pibot-publication-");
    const notFile = publicationPreflight({ intent: intent(directory), upload: AVAILABLE, approval: { status: "approved" }, claimedLifecycle: "activated" });
    expect(notFile.ok).toBe(false);
    expect(notFile.blocker).toContain("not a regular file");
  });
});

describe("upload permission proposal contract", () => {
  function roots() {
    const base = testTmpDir("pibot-upload-roots-");
    const knower = path.join(base, "knower", "media");
    const social = path.join(base, "social", "media");
    fs.mkdirSync(knower, { recursive: true });
    fs.mkdirSync(social, { recursive: true });
    return {
      base,
      knower,
      social,
      roots: [
        { label: "knower/media", path: knower },
        { label: "social/media", path: social },
      ],
    };
  }

  function request(media: string, argv: string[], patch: Record<string, unknown> = {}) {
    return {
      endpoint: "9240",
      agentId: "social",
      mediaPath: media,
      argv,
      ...patch,
    };
  }

  function validate(
    layout: ReturnType<typeof roots>,
    media: string,
    argv: string[],
    patch: Record<string, unknown> = {},
    trustedRoots = layout.roots,
  ) {
    return validateUploadPermissionRequest(request(media, argv, patch), trustedRoots);
  }

  it("accepts exactly the canonical pinned argv and binds its operand to the media path", () => {
    const layout = roots();
    const media = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(media, "bytes");
    const result = validate(layout, media, ["--cdp", "9240", "upload", "input[type=file]", media]);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(UPLOAD_PERMISSION_PROPOSAL.endpoint).toBe("9240");
    expect(UPLOAD_PERMISSION_PROPOSAL.agentId).toBe("social");
  });

  it("rejects alternate endpoints, hosts, ports, duplicate flags and equals forms", () => {
    const layout = roots();
    const media = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(media, "bytes");
    const cases: Array<[string, string[], Record<string, unknown>?]> = [
      ["--cdp=9222", ["--cdp=9222", "upload", "input[type=file]", media]],
      ["duplicate --cdp", ["--cdp", "9240", "--cdp", "9222", "upload", "input[type=file]", media]],
      ["duplicate endpoint flag", ["--cdp", "9240", "upload", "--cdp", media]],
      ["alternate endpoint pin", ["--cdp", "9222", "upload", "input[type=file]", media]],
      ["unknown flag", ["--cdp", "9240", "--port", "9222", "upload", "input[type=file]", media]],
      ["host flag", ["--cdp", "9240", "upload", "--host", "evil.example"]],
      ["remote debugging port", ["--cdp", "9240", "upload", "--remote-debugging-port=9222", media]],
      ["url operand", ["--cdp", "9240", "upload", "input[type=file]", "https://evil.example/clip.mp4"]],
    ];
    for (const [label, argv, patch] of cases) {
      expect(validate(layout, media, argv, patch).ok, label).toBe(false);
    }
    expect(validate(layout, media, ["--cdp", "9240", "upload", "input[type=file]", media], { endpoint: "9222" }).ok).toBe(false);
    expect(validate(layout, media, ["--cdp", "9240", "upload", "input[type=file]", media], { endpoint: "http://127.0.0.1:9240" }).ok).toBe(false);
  });

  it("rejects extra operands, missing operands and a non-upload verb", () => {
    const layout = roots();
    const media = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(media, "bytes");
    const cases: Array<[string, string[]]> = [
      ["extra operand", ["--cdp", "9240", "upload", "input[type=file]", media, "extra"]],
      ["missing selector", ["--cdp", "9240", "upload", media]],
      ["missing operand", ["--cdp", "9240", "upload", "input[type=file]"]],
      ["wrong verb", ["--cdp", "9240", "download", "input[type=file]", media]],
      ["empty argv", []],
    ];
    for (const [label, argv] of cases) {
      const result = validate(layout, media, argv);
      expect(result.ok, label).toBe(false);
      expect(result.errors.join(" ")).toContain("argv must be exactly");
    }
  });

  it("rejects an upload operand that is not the validated media file, including /etc/passwd", () => {
    const layout = roots();
    const media = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(media, "bytes");
    const other = path.join(layout.knower, "other.mp4");
    fs.writeFileSync(other, "other");

    const mismatched = validate(layout, media, ["--cdp", "9240", "upload", "input[type=file]", other]);
    expect(mismatched.ok).toBe(false);
    expect(mismatched.errors.join(" ")).toContain("exact media path");

    const passwd = validate(layout, media, ["--cdp", "9240", "upload", "input[type=file]", "/etc/passwd"]);
    expect(passwd.ok).toBe(false);
    expect(passwd.errors.join(" ")).toContain("upload operand escapes");

    const outside = path.join(layout.base, "outside.mp4");
    fs.writeFileSync(outside, "outside");
    const escaped = validate(layout, media, ["--cdp", "9240", "upload", "input[type=file]", outside]);
    expect(escaped.ok).toBe(false);
    expect(escaped.errors.join(" ")).toContain("upload operand escapes");
  });

  it("rejects shell chaining in any argv element", () => {
    const layout = roots();
    const media = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(media, "bytes");
    for (const argv of [
      ["upload; rm -rf /"],
      ["upload", "&&", "curl evil"],
      ["$(whoami)"],
      ["`id`"],
      ["a || b"],
      ["--cdp", "9240", "upload", "input[type=file]", `${media} > /tmp/x`],
    ]) {
      const result = validate(layout, media, argv);
      expect(result.ok, argv.join(" ")).toBe(false);
      expect(result.errors.join(" ")).toContain("shell chaining");
    }
  });

  it("rejects symlink and traversal escapes outside the approved roots", () => {
    const layout = roots();
    const outside = path.join(layout.base, "outside.mp4");
    fs.writeFileSync(outside, "outside");
    const link = path.join(layout.knower, "link.mp4");
    fs.symlinkSync(outside, link);

    const symlinked = validate(layout, link, ["--cdp", "9240", "upload", "input[type=file]", link]);
    expect(symlinked.ok).toBe(false);
    expect(symlinked.errors.join(" ")).toContain("must not be a symlink");

    const escaped = validate(layout, outside, ["--cdp", "9240", "upload", "input[type=file]", outside]);
    expect(escaped.ok).toBe(false);
    expect(escaped.errors.join(" ")).toContain("escapes the permitted media roots");

    const traversal = validate(
      layout,
      path.join(layout.knower, "..", "..", "outside.mp4"),
      ["--cdp", "9240", "upload", "input[type=file]", path.join(layout.knower, "..", "..", "outside.mp4")],
    );
    expect(traversal.ok).toBe(false);

    const symlinkRoot = path.join(layout.base, "linked-root");
    fs.symlinkSync(layout.knower, symlinkRoot);
    const viaLinkedRoot = validate(
      layout, path.join(layout.knower, "clip.mp4"),
      ["--cdp", "9240", "upload", "input[type=file]", path.join(layout.knower, "clip.mp4")],
      {},
      [{ label: "knower/media", path: symlinkRoot }],
    );
    expect(viaLinkedRoot.ok).toBe(false);
    expect(viaLinkedRoot.errors.join(" ")).toContain("real directory, not a symlink");
  });

  it("rejects the wrong agent, a disallowed media type and unapproved or duplicate roots", () => {
    const layout = roots();
    const clip = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(clip, "bytes");
    const text = path.join(layout.knower, "notes.txt");
    fs.writeFileSync(text, "text");

    const wrongAgent = validate(layout, text, ["--cdp", "9240", "upload", "input[type=file]", text], { agentId: "knower" });
    expect(wrongAgent.ok).toBe(false);
    expect(wrongAgent.errors.join(" ")).toContain('agent must be exactly "social"');

    const badType = validate(layout, text, ["--cdp", "9240", "upload", "input[type=file]", text]);
    expect(badType.ok).toBe(false);
    expect(badType.errors.join(" ")).toContain("not approved");

    const badRoot = validate(
      layout, clip, ["--cdp", "9240", "upload", "input[type=file]", clip], {},
      [{ label: "somewhere/else", path: layout.knower }] as never,
    );
    expect(badRoot.ok).toBe(false);
    expect(badRoot.errors.join(" ")).toContain("not permitted");

    const duplicateRoots = validate(
      layout, clip, ["--cdp", "9240", "upload", "input[type=file]", clip], {},
      [layout.roots[0], layout.roots[0]],
    );
    expect(duplicateRoots.ok).toBe(false);
    expect(duplicateRoots.errors.join(" ")).toContain("declared more than once");
  });

  it("does not let a request-supplied root authorize an arbitrary file", () => {
    const layout = roots();
    const media = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(media, "bytes");
    // Roots are a separate host-config argument; a request carrying its own roots is
    // ignored and the host roots still govern containment.
    const result = validateUploadPermissionRequest(
      { ...request(media, ["--cdp", "9240", "upload", "input[type=file]", "/etc/passwd"]), roots: [{ label: "knower/media", path: "/" }] } as never,
      layout.roots,
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toContain("upload operand escapes");
  });
});
