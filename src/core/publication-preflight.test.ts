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

  it("accepts the fixed endpoint, social agent, approved root/type and pinned argv", () => {
    const layout = roots();
    const media = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(media, "bytes");
    const result = validateUploadPermissionRequest({
      endpoint: "9240",
      agentId: "social",
      mediaPath: media,
      roots: layout.roots,
      argv: ["--cdp", "9240", "upload", "#file", "clip.mp4"],
    });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(UPLOAD_PERMISSION_PROPOSAL.endpoint).toBe("9240");
    expect(UPLOAD_PERMISSION_PROPOSAL.agentId).toBe("social");
  });

  it("rejects alternate endpoints, hosts and ports", () => {
    const layout = roots();
    const media = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(media, "bytes");
    const cases = [
      { endpoint: "9222" },
      { endpoint: "http://127.0.0.1:9240" },
      { endpoint: "9240:9222" },
      { argv: ["--cdp", "9222", "upload", "#file", "clip.mp4"] },
      { argv: ["--port", "9222"] },
      { argv: ["--host", "evil.example"] },
      { argv: ["--remote-debugging-port=9222"] },
      { argv: ["--url", "ws://evil.example:9222"] },
      { argv: ["upload", "https://evil.example/clip.mp4"] },
    ];
    for (const patch of cases) {
      const result = validateUploadPermissionRequest({
        endpoint: "9240", agentId: "social", mediaPath: media, roots: layout.roots, ...patch,
      });
      expect(result.ok, JSON.stringify(patch)).toBe(false);
    }
  });

  it("rejects shell chaining", () => {
    const layout = roots();
    const media = path.join(layout.knower, "clip.mp4");
    fs.writeFileSync(media, "bytes");
    for (const argv of [["upload; rm -rf /"], ["upload", "&&", "curl evil"], ["$(whoami)"], ["`id`"], ["a || b"]]) {
      const result = validateUploadPermissionRequest({ endpoint: "9240", agentId: "social", mediaPath: media, roots: layout.roots, argv });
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

    const symlinked = validateUploadPermissionRequest({ endpoint: "9240", agentId: "social", mediaPath: link, roots: layout.roots });
    expect(symlinked.ok).toBe(false);
    expect(symlinked.errors.join(" ")).toContain("must not be a symlink");

    const escaped = validateUploadPermissionRequest({ endpoint: "9240", agentId: "social", mediaPath: outside, roots: layout.roots });
    expect(escaped.ok).toBe(false);
    expect(escaped.errors.join(" ")).toContain("escapes the permitted media roots");

    const traversal = validateUploadPermissionRequest({ endpoint: "9240", agentId: "social", mediaPath: path.join(layout.knower, "..", "..", "outside.mp4"), roots: layout.roots });
    expect(traversal.ok).toBe(false);
  });

  it("rejects the wrong agent, a disallowed media type and unapproved roots", () => {
    const layout = roots();
    const text = path.join(layout.knower, "notes.txt");
    fs.writeFileSync(text, "text");
    const wrongAgent = validateUploadPermissionRequest({ endpoint: "9240", agentId: "knower", mediaPath: text, roots: layout.roots });
    expect(wrongAgent.ok).toBe(false);
    expect(wrongAgent.errors.join(" ")).toContain('agent must be exactly "social"');

    const badType = validateUploadPermissionRequest({ endpoint: "9240", agentId: "social", mediaPath: text, roots: layout.roots });
    expect(badType.ok).toBe(false);
    expect(badType.errors.join(" ")).toContain("not approved");

    const badRoot = validateUploadPermissionRequest({
      endpoint: "9240", agentId: "social", mediaPath: text,
      roots: [{ label: "somewhere/else", path: layout.knower }],
    });
    expect(badRoot.ok).toBe(false);
    expect(badRoot.errors.join(" ")).toContain("not permitted");
  });
});
