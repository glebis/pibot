import { describe, expect, it, vi } from "vitest";
import { followupsConfig, handleFollowupTap, sendOutbox, toCard, type FollowupMessage } from "./meeting-followups.js";

const msg: FollowupMessage = {
  meeting_note: "Meetings/20261126-x-analysis.md",
  text_md: "**Follow-ups: 2026-11-26 X**",
  keyboard: [[
    { text: "1 Linear", data: "fu:abc:linear" }, { text: "1 Calendar", data: "fu:abc:calendar" },
    { text: "1 Do it", data: "fu:abc:doit" }, { text: "1 Skip", data: "fu:abc:skip" },
  ]],
};

describe("meeting follow-ups", () => {
  it("maps the script keyboard to a persistent two-column card", () => {
    const card = toCard(msg)!;
    expect(card.persistent).toBe(true);
    expect(card.columns).toBe(2);
    expect(card.buttons.map((b) => b.action)).toEqual(["fu:abc:linear", "fu:abc:calendar", "fu:abc:doit", "fu:abc:skip"]);
    expect(toCard({ ...msg, keyboard: [] })).toBeUndefined();
  });

  it("sends one card per outbox meeting and records the message id", async () => {
    const run = vi.fn(async (args: string[]) => (args[0] === "outbox" ? [msg, { ...msg, meeting_note: "b.md" }] : { ok: true }));
    const push = vi.fn(async () => ({ messageId: 42 }));
    expect(await sendOutbox(run, push, "161")).toBe(2);
    expect(push).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith(["mark-sent", "Meetings/20261126-x-analysis.md", "161", "42"]);
  });

  it("replies with the result plus the still-open items after a tap", async () => {
    const run = vi.fn(async (args: string[]) =>
      args[0] === "decide" ? { ok: true, reply: "Skipped.", meeting_note: msg.meeting_note } : msg);
    const push = vi.fn(async () => undefined);
    expect(await handleFollowupTap(run, push, "fu:abc:skip")).toBe("Done");
    expect(run).toHaveBeenCalledWith(["decide", "abc", "skip"]);
    const sent = (push.mock.calls[0] as unknown as [{ text: string; card?: { buttons: unknown[] } }])[0];
    expect(sent.text).toContain("Skipped.");
    expect(sent.card?.buttons).toHaveLength(4);
  });

  it("asks for a confirming tap before creating a calendar event", async () => {
    const run = vi.fn(async () => ({ ok: true, reply: "Create this event?", meeting_note: "m.md" }));
    const push = vi.fn(async () => undefined);
    await handleFollowupTap(run, push, "fu:abc:calendar");
    const sent = (push.mock.calls[0] as unknown as [{ card: { buttons: Array<{ action: string }> } }])[0];
    expect(sent.card.buttons.map((b) => b.action)).toEqual(["fu:abc:calok", "fu:abc:calno"]);
    expect(run).toHaveBeenCalledTimes(1); // no re-render while the confirm card is up
  });

  it("reports a script failure in the reply instead of throwing", async () => {
    const run = vi.fn(async () => { throw new Error("boom"); });
    const push = vi.fn(async () => undefined);
    expect(await handleFollowupTap(run, push, "fu:abc:linear")).toBe("See reply");
    expect((push.mock.calls[0] as unknown as [{ text: string }])[0].text).toContain("boom");
  });

  it("is off when disabled or the script is missing", () => {
    expect(followupsConfig({ PIBOT_FOLLOWUPS: "0" })).toBeUndefined();
    expect(followupsConfig({ PIBOT_FOLLOWUPS_SCRIPT: "/nonexistent/followups.py" })).toBeUndefined();
    expect(followupsConfig({ PIBOT_FOLLOWUPS_SCRIPT: __filename })?.agentId).toBe("focuscoach");
  });
});
