import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DRAFT_APPROVE_OPTION,
  DRAFT_BODY_LIMIT,
  DRAFT_VERDICT_OPTIONS,
  buildDraftPresentation,
  classifyDraftVerdict,
  draftReviewDigest,
  draftReviewQuestionKey,
  renderDraftReviewText,
  validateDraftReference,
} from "./draft-review.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pibot-draft-review-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("draft review presentation", () => {
  it("refuses to ask for a verdict when no readable body or reference exists", () => {
    const pres = buildDraftPresentation({ action: "publish the post" });
    expect(pres.ok).toBe(false);
    expect(pres.reason).toContain("draft text or an accessible artifact reference");
  });

  it("requires an explicit action", () => {
    expect(buildDraftPresentation({ action: "  ", body: "hello" }).ok).toBe(false);
  });

  it("builds a readable plain-text copy with concise verdict controls", () => {
    const pres = buildDraftPresentation({ action: "publish to the channel", body: "Hello world draft." });
    expect(pres.ok).toBe(true);
    expect(pres.body).toBe("Hello world draft.");
    const text = renderDraftReviewText(pres!);
    expect(text).toContain("Hello world draft.");
    expect(text).toContain("Draft review — publish to the channel");
    // fixed option set; the only approving option is explicit
    expect(DRAFT_VERDICT_OPTIONS).toContain(DRAFT_APPROVE_OPTION);
    expect(DRAFT_VERDICT_OPTIONS).toContain("Can't see the draft");
  });

  it("downgrades a requested rich format to the readable plain surface", () => {
    const pres = buildDraftPresentation({ action: "publish", body: "body", format: "rich" });
    expect(pres.ok).toBe(true);
    expect(pres.downgradedRichFormat).toBe(true);
    expect(renderDraftReviewText(pres!)).toContain("Rich media is not sent automatically");
  });

  it("truncates an over-long body only when an openable reference carries the full draft", () => {
    const long = "x".repeat(DRAFT_BODY_LIMIT + 100);
    const noReference = buildDraftPresentation({ action: "publish", body: long });
    expect(noReference.ok).toBe(false);
    expect(noReference.reason).toContain("longer than");

    const withReference = buildDraftPresentation({ action: "publish", body: long, reference: { kind: "url", value: "https://example.com/draft" } });
    expect(withReference.ok).toBe(true);
    expect(withReference.body!.length).toBeLessThanOrEqual(DRAFT_BODY_LIMIT + 200);
    expect(withReference.body).toContain("draft truncated");
    expect(withReference.referenceLabel).toContain("https://example.com/draft");
  });
});

describe("draft references", () => {
  it("labels message references by protocol and chat, and rejects a raw message number", () => {
    // a bare id is not a reference at all
    expect(validateDraftReference({ kind: "message", value: "372" }).ok).toBe(false);
    // a missing protocol fails closed
    const noProtocol = validateDraftReference({ kind: "message", value: "372", chat: "group-1" });
    expect(noProtocol.ok).toBe(false);
    if (!noProtocol.ok) expect(noProtocol.reason).toContain("protocol");
    // a missing chat fails closed
    expect(validateDraftReference({ kind: "message", value: "372", protocol: "mtproto" }).ok).toBe(false);
    const ok = validateDraftReference({ kind: "message", value: "372", protocol: "mtproto", chat: "group-1" });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.label).toBe("message(mtproto) chat=group-1 id=372");
  });

  it("rejects a local file path as the only review copy", () => {
    const file = path.join(dir, "draft.md");
    fs.writeFileSync(file, "# draft\n");
    // the path is a valid reference…
    expect(validateDraftReference({ kind: "file", value: file }).ok).toBe(true);
    // …but on its own it is not a readable review copy
    const pres = buildDraftPresentation({ action: "publish", reference: { kind: "file", value: file } });
    expect(pres.ok).toBe(false);
    expect(pres.reason).toContain("not a readable review copy");
  });

  it("requires absolute, regular, non-symlink files", () => {
    const real = path.join(dir, "real.md");
    fs.writeFileSync(real, "x");
    expect(validateDraftReference({ kind: "file", value: "relative.md" }).ok).toBe(false);
    const link = path.join(dir, "link.md");
    fs.symlinkSync(real, link);
    expect(validateDraftReference({ kind: "file", value: link }).ok).toBe(false);
    expect(validateDraftReference({ kind: "file", value: path.join(dir, "missing.md") }).ok).toBe(false);
  });

  it("accepts only http/https urls", () => {
    expect(validateDraftReference({ kind: "url", value: "https://example.com/x" }).ok).toBe(true);
    expect(validateDraftReference({ kind: "url", value: "ftp://example.com/x" }).ok).toBe(false);
    expect(validateDraftReference({ kind: "url", value: "not a url" }).ok).toBe(false);
  });
});

describe("draft approval lifecycle identity", () => {
  it("keeps the same content key across a corrected re-presentation of unchanged text", () => {
    const base = { action: "publish", body: "same draft" };
    const first = buildDraftPresentation(base);
    const corrected = buildDraftPresentation({ ...base, format: "rich" }); // presentation shape differs, content identical
    expect(first.contentKey).toBe(corrected.contentKey);
    expect(first.displayRevision).toBe(corrected.displayRevision);
    expect(first.fingerprint).not.toBe(corrected.fingerprint); // diagnostics still see the surface difference
  });

  it("gives changed draft text a different revision (an old approval cannot cover it)", () => {
    const a = buildDraftPresentation({ action: "publish", body: "version one" });
    const b = buildDraftPresentation({ action: "publish", body: "version two" });
    expect(a.contentKey).not.toBe(b.contentKey);
    const digestA = draftReviewDigest({ agentId: "a1", chatKey: "telegram:1", action: "publish", contentKey: a.contentKey! });
    const digestB = draftReviewDigest({ agentId: "a1", chatKey: "telegram:1", action: "publish", contentKey: b.contentKey! });
    expect(digestA).not.toBe(digestB);
  });

  it("distinguishes the same revision across agent and chat (isolation)", () => {
    const pres = buildDraftPresentation({ action: "publish", body: "same draft" });
    const base = { action: "publish", contentKey: pres.contentKey! };
    const d1 = draftReviewDigest({ agentId: "a1", chatKey: "telegram:1", ...base });
    const d2 = draftReviewDigest({ agentId: "a2", chatKey: "telegram:1", ...base });
    const d3 = draftReviewDigest({ agentId: "a1", chatKey: "telegram:2", ...base });
    expect(new Set([d1, d2, d3]).size).toBe(3);
  });

  it("exposes exactly one bounded corrected generation per revision", () => {
    const pres = buildDraftPresentation({ action: "publish", body: "x" });
    const digest = draftReviewDigest({ agentId: "a1", chatKey: "telegram:1", action: "publish", contentKey: pres.contentKey! });
    expect(draftReviewQuestionKey(digest, 0)).toBe(`draft-review:${digest}:g0`);
    expect(draftReviewQuestionKey(digest, 1)).toBe(`draft-review:${digest}:g1`);
  });
});

describe("draft verdict classification", () => {
  it("authorizes only the exact approving option", () => {
    expect(classifyDraftVerdict({ choice: DRAFT_APPROVE_OPTION, index: 0, via: "button" })).toBe("approved");
    // a yes-like free-text reply is feedback, never approval
    expect(classifyDraftVerdict({ choice: "yes go ahead", index: -1, via: "text" })).toBe("feedback");
    // a different option is a decline, not approval
    expect(classifyDraftVerdict({ choice: "Cancel", index: 3, via: "button" })).toBe("declined");
    expect(classifyDraftVerdict({ choice: "Request changes", index: 1, via: "button" })).toBe("changes");
    expect(classifyDraftVerdict({ choice: "Can't see the draft", index: 2, via: "button" })).toBe("unreadable");
  });

  it("treats timeout and supersession as no consent", () => {
    expect(classifyDraftVerdict({ choice: "", index: -1, via: "button", timedOut: true })).toBe("timeout");
    expect(classifyDraftVerdict({ choice: "", index: -1, via: "button", replaced: true })).toBe("superseded");
    expect(classifyDraftVerdict({ choice: "", index: -1, via: "text", spoken: true })).toBe("spoken");
    expect(classifyDraftVerdict(null)).toBe("noanswer");
  });
});
