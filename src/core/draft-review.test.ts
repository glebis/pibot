import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DRAFT_APPROVE_OPTION,
  DRAFT_BODY_LIMIT,
  DRAFT_REVISION_MAX,
  DRAFT_TEXT_BUDGET,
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
  it("refuses to ask for a verdict when no readable body exists", () => {
    const pres = buildDraftPresentation({ action: "publish the post" });
    expect(pres.ok).toBe(false);
    expect(pres.reason).toContain("complete draft text");
  });

  it("requires an explicit action", () => {
    expect(buildDraftPresentation({ action: "  ", body: "hello" }).ok).toBe(false);
  });

  it("builds a readable plain-text copy with concise verdict controls", () => {
    const pres = buildDraftPresentation({ action: "publish to the channel", body: "Hello world draft." });
    expect(pres.ok).toBe(true);
    expect(pres.body).toBe("Hello world draft.");
    const text = renderDraftReviewText(pres);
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
    expect(renderDraftReviewText(pres)).toContain("Rich media is not sent automatically");
  });

  it("refuses an over-long body instead of truncating or hiding the tail behind a reference", () => {
    const long = "x".repeat(DRAFT_BODY_LIMIT + 100);
    const noReference = buildDraftPresentation({ action: "publish", body: long });
    expect(noReference.ok).toBe(false);
    expect(noReference.reason).toContain("longer than");

    // A url reference does NOT rescue a hidden tail: the review copy must be complete text.
    const withUrl = buildDraftPresentation({ action: "publish", body: long, reference: { kind: "url", value: "https://example.com/draft" } });
    expect(withUrl.ok).toBe(false);
    expect(withUrl.reason).toContain("longer than");
  });

  it("accepts a bounded body with a supplementary url and keeps the url out of the review text tail", () => {
    const pres = buildDraftPresentation({ action: "publish", body: "Short complete draft.", reference: { kind: "url", value: "https://example.com/draft" } });
    expect(pres.ok).toBe(true);
    expect(pres.body).toBe("Short complete draft.");
    expect(pres.referenceLabel).toBe("url: https://example.com/draft");
  });

  it("refuses a review whose total rendered message would exceed the Telegram budget", () => {
    // A body that fits DRAFT_BODY_LIMIT but whose action + revision + reference + controls push the
    // WHOLE message past the transport limit must be refused, never sent and truncated.
    const body = "x".repeat(DRAFT_BODY_LIMIT);
    const pres = buildDraftPresentation({
      action: "a".repeat(200),
      body,
      reference: { kind: "url", value: `https://example.com/${"a".repeat(279)}` },
      revision: "r".repeat(DRAFT_REVISION_MAX),
    });
    expect(pres.ok).toBe(false);
    expect(pres.reason).toContain(`${DRAFT_TEXT_BUDGET}`);
    // The same body WITHOUT the extra action/revision/reference fits one message, proving the total
    // check (not the body limit alone) is the rejecting gate.
    expect(buildDraftPresentation({ action: "publish", body }).ok).toBe(true);
  });

  it("measures the budget in characters on unicode and keeps a whole reference URL intact", () => {
    // A unicode body that fits on its own is accepted (the budget is a length check).
    const emoji = "🎯".repeat(1600); // 3200 UTF-16 units
    expect(buildDraftPresentation({ action: "publish", body: emoji }).ok).toBe(true);
    // The same body plus a long action/revision/reference pushes the whole message over budget and
    // is refused as a whole — the URL is never clipped mid-link.
    const url = `https://example.com/${"b".repeat(279)}`;
    const over = buildDraftPresentation({ action: "a".repeat(200), body: "🎯".repeat(1750), reference: { kind: "url", value: url }, revision: "r".repeat(DRAFT_REVISION_MAX) });
    expect(over.ok).toBe(false);
    expect(over.reason).toContain(`${DRAFT_TEXT_BUDGET}`);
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

  it("rejects a message reference as a review copy (a bare chat id is not an openable link)", () => {
    const pres = buildDraftPresentation({ action: "publish", body: "full draft text", reference: { kind: "message", value: "372", protocol: "bot_api", chat: "other-private-chat" } });
    expect(pres.ok).toBe(false);
    expect(pres.reason).toContain("not a clickable link");
  });

  it("rejects a local file path as the only review copy", () => {
    const file = path.join(dir, "draft.md");
    fs.writeFileSync(file, "# draft\n");
    // the path is a structurally valid file reference…
    expect(validateDraftReference({ kind: "file", value: file }).ok).toBe(true);
    // …but it is not openable from the chat, so it cannot be the review copy
    const pres = buildDraftPresentation({ action: "publish", reference: { kind: "file", value: file } });
    expect(pres.ok).toBe(false);
    expect(pres.reason).toContain("not a link the owner can open");
  });

  it("refuses a local file path even alongside a readable body (never shown as a review copy)", () => {
    const file = path.join(dir, "draft.md");
    fs.writeFileSync(file, "# draft\n");
    const pres = buildDraftPresentation({ action: "publish", body: "readable draft", reference: { kind: "file", value: file } });
    expect(pres.ok).toBe(false);
    expect(pres.reason).toContain("local file path");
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

  it("refuses an over-long reference value or chat label", () => {
    expect(validateDraftReference({ kind: "url", value: `https://example.com/${"a".repeat(400)}` }).ok).toBe(false);
    expect(validateDraftReference({ kind: "message", value: "1", protocol: "mtproto", chat: "c".repeat(120) }).ok).toBe(false);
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

  it("binds the revision to the readable body, so a changed body behind the same url is a new revision", () => {
    // Same supplementary url, different text: the content identity must change.
    const first = buildDraftPresentation({ action: "publish", body: "version one", reference: { kind: "url", value: "https://example.com/x" } });
    const second = buildDraftPresentation({ action: "publish", body: "version two", reference: { kind: "url", value: "https://example.com/x" } });
    expect(first.contentKey).not.toBe(second.contentKey);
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
  it("authorizes only the exact approving option tapped or voted", () => {
    expect(classifyDraftVerdict({ choice: DRAFT_APPROVE_OPTION, index: 0, via: "button" })).toBe("approved");
    expect(classifyDraftVerdict({ choice: DRAFT_APPROVE_OPTION, index: 0, via: "poll" })).toBe("approved");
    // a different option is a decline, not approval
    expect(classifyDraftVerdict({ choice: "Cancel", index: 3, via: "button" })).toBe("declined");
    expect(classifyDraftVerdict({ choice: "Request changes", index: 1, via: "button" })).toBe("changes");
    expect(classifyDraftVerdict({ choice: "Can't see the draft", index: 2, via: "button" })).toBe("unreadable");
  });

  it("never treats a typed answer as a verdict, even one matching an option label", () => {
    // "yes go ahead" is feedback
    expect(classifyDraftVerdict({ choice: "yes go ahead", index: -1, via: "text" })).toBe("feedback");
    // a text answer whose choice equals the approving label (option matched in the bus) is STILL feedback
    expect(classifyDraftVerdict({ choice: DRAFT_APPROVE_OPTION, index: 0, via: "text" })).toBe("feedback");
    // negative prose is feedback, never approval
    expect(classifyDraftVerdict({ choice: "Publish? No, do not publish this draft.", index: 0, via: "text" })).toBe("feedback");
  });

  it("treats timeout and supersession as no consent", () => {
    expect(classifyDraftVerdict({ choice: "", index: -1, via: "button", timedOut: true })).toBe("timeout");
    expect(classifyDraftVerdict({ choice: "", index: -1, via: "button", replaced: true })).toBe("superseded");
    expect(classifyDraftVerdict({ choice: "", index: -1, via: "text", spoken: true })).toBe("spoken");
    expect(classifyDraftVerdict(null)).toBe("noanswer");
  });
});
