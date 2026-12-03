import { describe, expect, it } from "vitest";
import { anchoredAgeClaim, scanAnchoredAgeClaims, scanNumericClaims, scanRelativeDateClaims } from "./fact-check.js";

const BERLIN = "Europe/Berlin";
const OCT26 = Date.UTC(2026, 9, 26, 7, 32); // 2026-10-26 08:32 Europe/Berlin (CET = UTC+1) — the observed moment

describe("scanNumericClaims (bd pibot-wr9m)", () => {
  it("rejects off-by-one arithmetic and large relative errors", () => {
    expect(scanNumericClaims("1 + 1 = 3").inconsistent).toBe(1);
    expect(scanNumericClaims("1000 * 1000 = 1005000").inconsistent).toBe(1);
    expect(scanNumericClaims("0.1 + 0.2 = 0.3").inconsistent).toBe(0);
  });

  it("verifies multiplication/addition claims", () => {
    const ok = scanNumericClaims("Each unit costs 120 * 3 = 360, and the parts 40 + 60 = 100 in total.");
    expect(ok).toMatchObject({ checked: 2, inconsistent: 0 });
    const bad = scanNumericClaims("120 * 3 = 340, and 40 + 60 = 110.");
    expect(bad).toMatchObject({ checked: 2, inconsistent: 2 });
    expect(bad.failures).toHaveLength(2);
  });

  it("verifies percentage-of claims with locale-commas", () => {
    expect(scanNumericClaims("15% of 2,000 is 300.")).toMatchObject({ checked: 1, inconsistent: 0 });
    const bad = scanNumericClaims("15% of 2,000 is 450.");
    expect(bad).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(bad.failures[0]).toContain("15% of 2,000 is 450");
  });

  it("verifies out-of-percentage (denominator) claims and rejects zero denominators", () => {
    expect(scanNumericClaims("5 out of 8 is 62.5% of users.")).toMatchObject({ checked: 1, inconsistent: 0 });
    const bad = scanNumericClaims("5 out of 8 is 80%.");
    expect(bad).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(scanNumericClaims("5 out of 0 is 50%.").inconsistent).toBe(1);
  });

  it("accepts rounding-friendly tolerance", () => {
    expect(scanNumericClaims("33% of 3 is 1.")).toMatchObject({ checked: 1, inconsistent: 0 });
    expect(scanNumericClaims("120 * 3 ≈ 359.5 — call it 360.").checked).toBe(0); // ≈ is not a claim shape
  });

  it("ignores prose without arithmetic claims", () => {
    expect(scanNumericClaims("The task took 30 minutes and produced two files.")).toMatchObject({ checked: 0, inconsistent: 0 });
    expect(scanNumericClaims("")).toMatchObject({ checked: 0, inconsistent: 0 });
  });

  it("caps kept failures but counts them all", () => {
    const many = scanNumericClaims("1 + 1 = 30. 2 + 2 = 50. 3 + 3 = 70. 4 + 4 = 90. 5 + 5 = 110. 6 + 6 = 130.");
    expect(many).toMatchObject({ checked: 6, inconsistent: 6 });
    expect(many.failures).toHaveLength(5);
  });
});

describe("scanRelativeDateClaims — relative words must match the current date (bd pibot-wr9m)", () => {
  it("catches the observed 'today, November 2' on October 26", () => {
    const check = scanRelativeDateClaims("The deadline is today, November 2.", { now: OCT26, timeZone: BERLIN });
    expect(check).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(check.failures[0]).toContain("November 2");
  });

  it("accepts the same wording when the date really is today", () => {
    const check = scanRelativeDateClaims("The deadline is today, November 2.", { now: Date.UTC(2026, 10, 2, 6, 32), timeZone: BERLIN });
    expect(check).toMatchObject({ checked: 1, inconsistent: 0 });
  });

  it("verifies and rejects explicit 'in N days' wording", () => {
    expect(scanRelativeDateClaims("Seven to go: in 7 days, November 2.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
    const bad = scanRelativeDateClaims("in 2 days, November 2.", { now: OCT26, timeZone: BERLIN });
    expect(bad).toMatchObject({ checked: 1, inconsistent: 1 });
  });

  it("checks tomorrow/yesterday against the explicit date", () => {
    expect(scanRelativeDateClaims("Tomorrow is October 27.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
    expect(scanRelativeDateClaims("Tomorrow is November 3.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(scanRelativeDateClaims("Yesterday was October 25.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
  });

  it("resolves the reference date in the named timezone, not the machine's", () => {
    const instant = Date.UTC(2026, 10, 1, 23, 30); // 2026-11-02 00:30 Berlin, still 2026-11-01 UTC
    const text = "The deadline is today, November 2.";
    expect(scanRelativeDateClaims(text, { now: instant, timeZone: "UTC" }).inconsistent).toBe(1);
    expect(scanRelativeDateClaims(text, { now: instant, timeZone: BERLIN }).inconsistent).toBe(0);
  });

  it("leaves ambiguous or date-free prose alone", () => {
    expect(scanRelativeDateClaims("today I checked the page and in 7 days, November 2 is due.", { now: OCT26, timeZone: BERLIN }).checked).toBe(0);
    expect(scanRelativeDateClaims("The deadline is today.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
    expect(scanRelativeDateClaims("", { now: OCT26 })).toMatchObject({ checked: 0, inconsistent: 0 });
  });

  it("leaves merely co-occurring relative/date prose unjudged (bd pibot-wr9m review)", () => {
    // A relative word in the same sentence as a date is NOT an equation unless written as an apposition.
    expect(scanRelativeDateClaims("Today I checked the page for the November 2 deadline.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
    expect(scanRelativeDateClaims("Сегодня проверил страницу: дедлайн 2 ноября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
    // the observed apposition is still caught on Oct 26 (7 days) and stays consistent on Nov 2
    expect(scanRelativeDateClaims("Дедлайн — сегодня, 2 ноября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(scanRelativeDateClaims("Дедлайн — сегодня, 2 ноября.", { now: Date.UTC(2026, 10, 2, 7, 32), timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
  });

  it("does not touch numeric arithmetic (separate concern)", () => {
    expect(scanRelativeDateClaims("1 + 1 = 3 today, October 26.", { now: OCT26, timeZone: BERLIN }).inconsistent).toBe(0);
  });
});

describe("scanRelativeDateClaims — the original wording was Russian (bd pibot-wr9m)", () => {
  it("catches the observed 'сегодня, 2 ноября' on 26 October", () => {
    const check = scanRelativeDateClaims("Дедлайн — сегодня, 2 ноября.", { now: OCT26, timeZone: BERLIN });
    expect(check).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(check.failures[0]).toContain("2 ноября");
  });

  it("accepts 'через 7 дней, 2 ноября' and rejects the wrong count", () => {
    expect(scanRelativeDateClaims("Дедлайн — через 7 дней, 2 ноября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
    expect(scanRelativeDateClaims("Дедлайн — через 2 дня, 2 ноября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 1 });
  });

  it("checks завтра/послезавтра/вчера and 'N дней назад' against the explicit date", () => {
    expect(scanRelativeDateClaims("Завтра — 27 октября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
    expect(scanRelativeDateClaims("Послезавтра — 28 октября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
    expect(scanRelativeDateClaims("Вчера — 25 октября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
    expect(scanRelativeDateClaims("7 дней назад — 19 октября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
    expect(scanRelativeDateClaims("Вчера — 27 октября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 1 });
  });

  it("resolves the Russian reference date in the named timezone", () => {
    const instant = Date.UTC(2026, 10, 1, 23, 30); // 2026-11-02 00:30 Berlin, still 2026-11-01 UTC
    const text = "Дедлайн — сегодня, 2 ноября.";
    expect(scanRelativeDateClaims(text, { now: instant, timeZone: "UTC" }).inconsistent).toBe(1);
    expect(scanRelativeDateClaims(text, { now: instant, timeZone: BERLIN }).inconsistent).toBe(0);
  });

  it("leaves ambiguous Russian prose and date-free Russian wording alone", () => {
    expect(scanRelativeDateClaims("Сегодня проверил страницу и через 7 дней, 2 ноября дедлайн.", { now: OCT26, timeZone: BERLIN }).checked).toBe(0);
    expect(scanRelativeDateClaims("Дедлайн — сегодня.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
  });

  it("does not mis-read afterзавтра as завтра", () => {
    // "послезавтра" is +2; if it were read as "завтра" the offset would be 1 and 28 October would mismatch
    expect(scanRelativeDateClaims("Послезавтра — 28 октября.", { now: OCT26, timeZone: BERLIN }).inconsistent).toBe(0);
    expect(scanRelativeDateClaims("Послезавтра — 27 октября.", { now: OCT26, timeZone: BERLIN }).inconsistent).toBe(1);
  });
});

describe("scanRelativeDateClaims — numeric dates survive clause splitting (bd pibot-wr9m review)", () => {
  it("sees the date in 'сегодня, 02.11.2026' instead of shredding it on the dots", () => {
    const check = scanRelativeDateClaims("Дедлайн — сегодня, 02.11.2026.", { now: OCT26, timeZone: BERLIN });
    expect(check).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(check.failures[0]).toContain("02.11.2026");
  });

  it("still sees the date when no trailing sentence period is present", () => {
    expect(scanRelativeDateClaims("сегодня, 02.11.2026", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 1 });
  });

  it("accepts the matching numeric form", () => {
    expect(scanRelativeDateClaims("Дедлайн — через 7 дней, 02.11.2026.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
    expect(scanRelativeDateClaims("Today is 26.10.2026.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
  });

  it("catches an English numeric-date mismatch too", () => {
    expect(scanRelativeDateClaims("The deadline is today, 02.11.2026.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 1 });
  });
});

describe("scanRelativeDateClaims — ambiguous associations are left unjudged (bd pibot-wr9m review)", () => {
  it("does not apply one relative word to several unrelated dates", () => {
    expect(scanRelativeDateClaims("Tomorrow is October 27 and the review is November 2.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
    expect(scanRelativeDateClaims("Завтра — 27 октября, а ревью — 2 ноября.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
  });

  it("leaves a numeric date range alone", () => {
    expect(scanRelativeDateClaims("Today, 26.10.2026, opens the window that ends 02.11.2026.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
  });

  it("still judges the unambiguous single-date case", () => {
    expect(scanRelativeDateClaims("Tomorrow is October 27.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
    expect(scanRelativeDateClaims("Tomorrow is November 3.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 1 });
  });
});
// bd pibot-wr9m, the Nov 28 case: sources dated Nov 18–19 were called "three days old" as of
// Nov 28 (10 and 9 calendar days). The dates were not externally verified — only the internal
// label is checked, and only when the text states an explicit as-of anchor.
describe("anchored age of dated sources (bd pibot-wr9m)", () => {
  const NOV28 = Date.UTC(2026, 10, 28, 9, 0); // 2026-11-28 10:00 Europe/Berlin

  it("detects 'three days old' against Nov 18/19 sources anchored at Nov 28", () => {
    const text = "As of 2026-11-28, the Nov 18 and Nov 19 sources are three days old.";
    const check = scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN });
    expect(check).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(check.failures[0]).toContain("three days old");
    expect(check.failures[0]).toContain("10d, 9d");
  });

  it("reports the real 10/9-day ages in the claim (not 3) via the association", () => {
    const claim = anchoredAgeClaim("As of 2026-11-28, the Nov 18 and Nov 19 sources are three days old.", { now: NOV28, timeZone: BERLIN });
    expect(claim?.statedAges).toEqual([3]);
    expect(claim?.sourceAges.sort((a, b) => a - b)).toEqual([9, 10]);
  });

  it("accepts a correct age label", () => {
    const text = "As of 2026-11-28, the Nov 18 source is 10 days old.";
    expect(scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
  });

  it("accepts a list whose every source age is among the stated ages", () => {
    const text = "As of 2026-11-28, sources from 2026-11-27 (1 day old) and 2026-11-21 (7 days old) are cited.";
    expect(scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
  });

  it("skips prose without an explicit as-of anchor (never guesses the anchor)", () => {
    expect(scanAnchoredAgeClaims("The Nov 18 sources are three days old.", { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 0 });
    expect(scanAnchoredAgeClaims("Sources from Nov 18–19 look recent.", { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 0 });
  });

  it("skips a clause with no stated age label", () => {
    expect(scanAnchoredAgeClaims("As of 2026-11-28, the Nov 18 and Nov 19 sources are recent.", { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 0 });
  });

  it("skips an ambiguous clause with several as-of anchors", () => {
    expect(scanAnchoredAgeClaims("As of 2026-11-28 and as of 2026-11-01, sources from 2026-11-18 are three days old.", { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 0 });
  });

  it("does not treat a bare relative date claim as an anchored-age claim (separate concern)", () => {
    // "today, November 2" is handled by scanRelativeDateClaims; it must not double-count here.
    expect(scanAnchoredAgeClaims("The deadline is today, November 2.", { now: OCT26, timeZone: BERLIN })).toMatchObject({ checked: 0 });
  });

  it("treats a source dated after the anchor as inconsistent, not negative", () => {
    const text = "As of 2026-11-18, a source dated 2026-11-20 is 2 days old.";
    expect(scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 1 });
  });

  // review fix (bd pibot-wr9m): a duration is not an age and a separate later date is not a
  // source. Both of these correct sentences were previously flagged.
  it("does not read a bare duration as the source's age", () => {
    const text = "As of 2026-11-28, the paper published on 2026-11-18 was evaluated for 3 days.";
    expect(scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
  });

  it("does not treat a later scheduled date as a source the age label describes", () => {
    const text = "As of 2026-11-28, the 2026-11-18 paper is 10 days old and the next review is scheduled for 2026-12-01.";
    const check = scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN });
    expect(check).toMatchObject({ checked: 1, inconsistent: 0 });
  });

  it("still flags the Nov 28 three-days-old label against Nov 18/19 (retained fixture)", () => {
    const text = "As of 2026-11-28, the Nov 18 and Nov 19 sources are three days old.";
    const check = scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN });
    expect(check).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(check.failures[0]).toContain("10d, 9d");
  });

  // review re-audit (bd pibot-wr9m): a review date is not a source's publication date. The age
  // label belongs to the date immediately before it, not to every earlier date in the clause.
  it("does not read a review date as the age of a source (review-date false positive)", () => {
    const text = "As of 2026-11-28, the review on 2026-11-27 found that the source dated 2026-11-18 is 10 days old.";
    const claim = anchoredAgeClaim(text, { now: NOV28, timeZone: BERLIN });
    expect(claim?.sourceAges).toEqual([10]); // 2026-11-27 (age 1) is not a source
    expect(scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
  });

  it("does not read a future review date as a source age (scheduled-date false positive)", () => {
    const text = "As of 2026-11-28, the source dated 2026-11-18 is 10 days old and the next review scheduled for 2026-12-01 concerns a second source dated 2026-11-19 that is 9 days old.";
    const claim = anchoredAgeClaim(text, { now: NOV28, timeZone: BERLIN });
    expect(claim?.sourceAges.sort((a, b) => a - b)).toEqual([9, 10]); // 2026-12-01 (age -3) excluded
    expect(scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
  });

  // final bounded-association fix (bd pibot-wr9m): the nearest preceding date is NOT automatically
  // the source an age label describes. An intervening review/meeting date has no source
  // attribution, so the clause is skipped instead of mis-associating the label with it.
  it("skips the exact reviewed-paper sentence (review date after its source date)", () => {
    const text = "As of 2026-11-28, the paper published on 2026-11-18 was reviewed on 2026-11-27 and is 10 days old.";
    const claim = anchoredAgeClaim(text, { now: NOV28, timeZone: BERLIN });
    // The nearest date before "10 days old" is the 2026-11-27 review (an event), so no source age
    // is asserted and the correct 10-day age is not falsely flagged.
    expect(claim).toBeUndefined();
    expect(scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
  });

  it("skips the exact next-meeting sentence (no explicit source publication date)", () => {
    const text = "As of 2026-11-28, the next meeting is 2026-12-01 and the source is 10 days old.";
    const claim = anchoredAgeClaim(text, { now: NOV28, timeZone: BERLIN });
    // The only date before the label is the future meeting; it is not a source date.
    expect(claim).toBeUndefined();
    expect(scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
  });

  it("skips a date with no source attribution rather than guessing", () => {
    // "the 2026-11-18 finding" has no source/publication word, so its age is not asserted.
    const text = "As of 2026-11-28, the 2026-11-18 finding is 10 days old.";
    expect(scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 0, inconsistent: 0 });
  });

  it("still flags a mismatched age when the source is explicitly attributed", () => {
    const text = "As of 2026-11-28, the source published on 2026-11-18 is 3 days old.";
    const check = scanAnchoredAgeClaims(text, { now: NOV28, timeZone: BERLIN });
    expect(check).toMatchObject({ checked: 1, inconsistent: 1 });
    expect(check.failures[0]).toContain("10d");
  });

  it("keeps multi-source coordination but still flags the wrong shared age", () => {
    // Two sources sharing one label must both count; the wrong label is still caught.
    const wrong = "As of 2026-11-28, the Nov 18 and Nov 19 sources are three days old.";
    expect(scanAnchoredAgeClaims(wrong, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 1 });
    const right = "As of 2026-11-28, the Nov 18 source is 10 days old and the Nov 19 source is 9 days old.";
    expect(scanAnchoredAgeClaims(right, { now: NOV28, timeZone: BERLIN })).toMatchObject({ checked: 1, inconsistent: 0 });
  });
});
