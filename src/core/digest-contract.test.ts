import { describe, expect, it } from "vitest";
import {
  contractFingerprint,
  contractFromSchedule,
  contractOccurrenceKey,
  contractPhase,
  contractVerdict,
  evaluateCoverage,
  isDuplicateSummary,
  mergeRecorded,
  normalizeContract,
  scheduledDigestBrief,
  scopeConfirmationRequired,
  uniqueSubjects,
  type DigestContract,
} from "./digest-contract.js";
import type { DigestSubjectSearch } from "./digest-verdict.js";

const CET = "Europe/Berlin";
// 2026-11-15 08:00 CET — the real cutoff of the failed scheduled digest.
const CUTOFF = Date.UTC(2026, 10, 15, 7, 0);

function contract(overrides: Partial<DigestContract> = {}): DigestContract {
  return {
    workflowId: "sc_igkw5m",
    scope: ["ai-agents", "local-llms"],
    exclusions: [],
    cutoffAt: CUTOFF,
    timeZone: CET,
    authorizedAt: Date.UTC(2026, 10, 14, 20, 0),
    authorization: "scheduled",
    ...overrides,
  };
}

const s = (subject: string, state: DigestSubjectSearch["state"], qualified = 0, note?: string): DigestSubjectSearch =>
  ({ subject, state, qualified, ...(note ? { note } : {}) });

describe("normalizeContract (bd pibot-sfsv)", () => {
  it("accepts a fully specified scheduled contract and canonicalizes whitespace/duplicates", () => {
    const n = normalizeContract({
      workflowId: " sc_igkw5m ",
      scope: ["  ai-agents ", "ai-agents", "local-llms"],
      exclusions: [],
      cutoffAt: CUTOFF,
      timeZone: CET,
      authorizedAt: 1,
      authorization: "scheduled",
    });
    expect(n.gaps).toEqual([]);
    expect(n.contract?.workflowId).toBe("sc_igkw5m");
    expect(n.contract?.scope).toEqual(["ai-agents", "local-llms"]);
    expect(n.contract?.exclusions).toEqual([]);
  });

  it("distinguishes an explicitly empty exclusion list from one that was never declared", () => {
    const declared = normalizeContract({ workflowId: "w", scope: ["a"], exclusions: [], cutoffAt: CUTOFF, timeZone: CET });
    expect(declared.contract?.exclusions).toEqual([]);
    expect(declared.gaps).toEqual([]);

    const omitted = normalizeContract({ workflowId: "w", scope: ["a"], cutoffAt: CUTOFF, timeZone: CET });
    expect(omitted.contract?.exclusions).toBeUndefined();
    expect(omitted.gaps.map((g) => g.code)).toEqual(["no-exclusions"]);
  });

  it("refuses a contract that cannot name the occurrence or its window", () => {
    expect(normalizeContract({ scope: ["a"], cutoffAt: CUTOFF, timeZone: CET }).contract).toBeUndefined();
    const noScope = normalizeContract({ workflowId: "w", scope: [], cutoffAt: CUTOFF, timeZone: CET });
    expect(noScope.contract).toBeUndefined();
    expect(noScope.gaps.map((g) => g.code)).toContain("no-scope");
    const noCutoff = normalizeContract({ workflowId: "w", scope: ["a"], timeZone: CET });
    expect(noCutoff.gaps.map((g) => g.code)).toContain("no-cutoff");
    const badTz = normalizeContract({ workflowId: "w", scope: ["a"], cutoffAt: CUTOFF, timeZone: "Mars/Olympus" });
    expect(badTz.contract).toBeUndefined();
    expect(badTz.gaps.map((g) => g.code)).toContain("invalid-timezone");
  });

  it("refuses a subject that is simultaneously authorized and excluded", () => {
    const n = normalizeContract({ workflowId: "w", scope: ["a", "b"], exclusions: ["b"], cutoffAt: CUTOFF, timeZone: CET });
    expect(n.contract).toBeUndefined();
    expect(n.gaps.map((g) => g.code)).toEqual(["scope-exclusion-conflict"]);
  });
});

describe("scheduled contract identity", () => {
  it("derives a stable occurrence key from the workflow and the cutoff day in its timezone", () => {
    expect(contractOccurrenceKey(contract())).toBe("sc_igkw5m@2026-11-15");
    // the cutoff identity is timezone-specific: 07:00Z is 08:00 CET on the same day,
    // but the previous day in a far-west zone
    expect(contractOccurrenceKey(contract({ timeZone: "America/Los_Angeles" }))).toBe("sc_igkw5m@2026-11-14");
  });

  it("fingerprints the decision so a re-scope is detectable", () => {
    const base = contractFingerprint(contract());
    expect(contractFingerprint(contract())).toBe(base);
    expect(contractFingerprint(contract({ scope: ["ai-agents"] }))).not.toBe(base);
    expect(contractFingerprint(contract({ exclusions: ["local-llms"], scope: ["ai-agents"] }))).not.toBe(base);
    expect(contractFingerprint(contract({ cutoffAt: CUTOFF + 60_000 }))).not.toBe(base);
    expect(contractFingerprint(contract({ authorization: "owner" }))).not.toBe(base);
  });

  it("suppresses only an identical, already-settled summary for the same occurrence", () => {
    const seen = { occurrence: "w@2026-11-15", fingerprint: "f1", headline: "Thin wire", settled: true };
    expect(isDuplicateSummary(seen, { occurrence: "w@2026-11-15", fingerprint: "f1", headline: "Thin wire", settled: true })).toBe(true);
    // a different occurrence, a re-scope, a changed headline, or an unsettled prior record are all new information
    expect(isDuplicateSummary(seen, { occurrence: "w@2026-11-16", fingerprint: "f1", headline: "Thin wire", settled: true })).toBe(false);
    expect(isDuplicateSummary(seen, { occurrence: "w@2026-11-15", fingerprint: "f2", headline: "Thin wire", settled: true })).toBe(false);
    expect(isDuplicateSummary(seen, { occurrence: "w@2026-11-15", fingerprint: "f1", headline: "2 qualified", settled: true })).toBe(false);
    expect(isDuplicateSummary({ ...seen, settled: false }, { occurrence: "w@2026-11-15", fingerprint: "f1", headline: "Thin wire", settled: true })).toBe(false);
    expect(isDuplicateSummary(undefined, { occurrence: "w@2026-11-15", fingerprint: "f1", headline: "Thin wire", settled: true })).toBe(false);
  });
});

describe("evaluateCoverage — exclusions and inherited constraints", () => {
  it("passes only when every scoped subject completed and exclusions were declared", () => {
    const c = contract({ exclusions: ["noise-feed"] });
    const report = evaluateCoverage(c, [s("ai-agents", "completed", 2), s("local-llms", "completed", 0)]);
    expect(report.complete).toBe(true);
    expect(report.gaps).toEqual([]);
    expect(report.exclusionsDeclared).toBe(true);
  });

  it("never calls an undeclared exclusion list complete coverage", () => {
    const c = contract();
    delete c.exclusions;
    const report = evaluateCoverage(c, [s("ai-agents", "completed", 1), s("local-llms", "completed", 1)]);
    expect(report.complete).toBe(false);
    expect(report.gaps).toEqual(["exclusions were never declared, so coverage is incomplete"]);
  });

  it("reports a scoped subject with no recorded search as a gap, not as an empty result", () => {
    const report = evaluateCoverage(contract(), [s("ai-agents", "completed", 1)]);
    expect(report.uncovered).toEqual(["local-llms"]);
    expect(report.gaps).toContain("local-llms: in the scheduled scope but not searched");
    expect(report.complete).toBe(false);
  });

  it("flags orphan execution outside the authorized scope instead of counting it", () => {
    const report = evaluateCoverage(contract(), [
      s("ai-agents", "completed", 1),
      s("local-llms", "completed", 1),
      s("unrelated-hn-search", "completed", 5),
    ]);
    expect(report.outOfScope).toEqual(["unrelated-hn-search"]);
    expect(report.complete).toBe(false);
  });

  it("rejects a search of a subject the owner excluded", () => {
    const report = evaluateCoverage(contract({ exclusions: ["crypto"] }), [
      s("ai-agents", "completed", 1),
      s("local-llms", "completed", 1),
      s("crypto", "completed", 3),
    ]);
    expect(report.excludedSearched).toEqual(["crypto"]);
    expect(report.outOfScope).toEqual([]);
    expect(report.complete).toBe(false);
    expect(report.gaps).toContain("crypto: excluded by the owner but searched anyway");
  });

  it("records a cheap memory/empty exclusion as declared, honest coverage", () => {
    const report = evaluateCoverage(contract({ exclusions: [] }), [
      s("ai-agents", "completed", 0),
      s("local-llms", "completed", 0),
    ]);
    expect(report.exclusionsDeclared).toBe(true);
    expect(report.complete).toBe(true);
  });
});

describe("evaluateCoverage — owner-wait and late results", () => {
  it("treats a subject that stopped to ask the owner as an unnecessary confirmation on a scheduled scope", () => {
    const report = evaluateCoverage(contract(), [
      s("ai-agents", "awaiting_owner", 0, "asked to confirm scope"),
      s("local-llms", "completed", 1),
    ]);
    expect(report.unnecessaryConfirmation).toEqual(["ai-agents"]);
    expect(report.gaps.some((gap) => gap.includes("already authorizes this scope"))).toBe(true);
    expect(report.complete).toBe(false);
  });

  it("does not call a wait on the owner 'unnecessary' for an owner-authorized scope", () => {
    const report = evaluateCoverage(contract({ authorization: "owner" }), [
      s("ai-agents", "completed", 1),
      s("local-llms", "completed", 1),
    ]);
    expect(report.unnecessaryConfirmation).toEqual([]);
    expect(report.complete).toBe(true);
  });

  it("records which completed subjects arrived as late evidence, not as fresh searches", () => {
    const report = evaluateCoverage(contract(), [s("ai-agents", "completed", 2), s("local-llms", "completed", 1)], { late: true });
    expect(report.late).toEqual(["ai-agents", "local-llms"]);
    expect(report.gaps.some((gap) => gap.startsWith("late result(s) reconciled, not re-searched"))).toBe(true);
  });
});

describe("contractPhase — separate owner-wait, active research and deadline", () => {
  const now = CUTOFF - 60_000;
  it("reports owner-wait while a scope question is pending", () => {
    expect(contractPhase(contract(), [s("a", "awaiting_owner")], { now })).toBe("owner-wait");
  });
  it("reports active research while a search is running before the cutoff", () => {
    expect(contractPhase(contract(), [s("a", "running")], { now })).toBe("active");
  });
  it("reports the deadline once the cutoff passed with work still unfinished", () => {
    expect(contractPhase(contract(), [s("a", "running")], { now: CUTOFF + 1_000 })).toBe("deadline");
  });
  it("reports settled when every subject completed", () => {
    expect(contractPhase(contract(), [s("a", "completed")], { now })).toBe("settled");
  });
  it("reports late when reconciling a late reply", () => {
    expect(contractPhase(contract(), [s("a", "completed")], { now: CUTOFF + 1_000, late: true })).toBe("late");
  });
});

describe("contractVerdict — no THIN or DROP without proven coverage", () => {
  it("reports a normal drop when the whole scope completed", () => {
    const result = contractVerdict(contract(), [s("ai-agents", "completed", 2), s("local-llms", "completed", 1)]);
    expect(result.view.verdict).toBe("drop");
    expect(result.complete).toBe(true);
    expect(result.occurrenceKey).toBe("sc_igkw5m@2026-11-15");
  });

  it("reports a genuinely empty completed scope as THIN", () => {
    const result = contractVerdict(contract(), [s("ai-agents", "completed", 0), s("local-llms", "completed", 0)]);
    expect(result.view.verdict).toBe("thin");
    expect(result.complete).toBe(true);
  });

  it("never reports THIN when a scoped subject was not searched", () => {
    const result = contractVerdict(contract(), [s("ai-agents", "completed", 0)]);
    expect(result.view.verdict).toBe("partial");
    expect(result.view.headline).toContain("cannot be called thin yet");
    expect(result.complete).toBe(false);
  });

  it("reports unavailable, not thin, when missing scope leaves no completed search", () => {
    const result = contractVerdict(contract(), []);
    expect(result.view.verdict).toBe("unavailable");
    expect(result.view.headline).toContain("NOT a thin day");
  });

  it("keeps an out-of-scope qualified result out of the drop count", () => {
    const result = contractVerdict(contract(), [
      s("ai-agents", "completed", 1),
      s("local-llms", "completed", 0),
      s("unrelated", "completed", 99),
    ]);
    expect(result.view.verdict).toBe("partial");
    expect(result.view.covered).toEqual(["ai-agents"]);
  });

  it("a valid empty search reconciles to a real THIN only once every scoped subject completed", () => {
    const first = contractVerdict(contract(), [s("ai-agents", "completed", 0)], { now: CUTOFF + 5_000 });
    expect(first.view.verdict).toBe("partial");
    const late = contractVerdict(contract(), [s("ai-agents", "completed", 0), s("local-llms", "completed", 0)], { now: CUTOFF + 5_000, late: true });
    expect(late.view.verdict).toBe("thin");
    expect(late.phase).toBe("late");
  });

  it("stops hinting that a late result can change a fully covered verdict", () => {
    const result = contractVerdict(contract(), [s("ai-agents", "completed", 1), s("local-llms", "completed", 1)], { now: CUTOFF + 5_000, late: true });
    expect(result.view.verdict).toBe("drop");
    expect(result.view.lateCanUpgrade).toBe(false);
  });
});

describe("scopeConfirmationRequired — preserve genuine authorization prompts", () => {
  it("does not ask the owner to reconfirm an already authorized scheduled scope", () => {
    const check = scopeConfirmationRequired(contract(), ["ai-agents", "local-llms"]);
    expect(check.decision).toBe("authorized");
    expect(check.required).toBe(false);
    expect(check.blocked).toBe(false);
    expect(check.reason).toContain("do not re-confirm");
  });

  it("still requires authorization for a subject outside the scope", () => {
    const check = scopeConfirmationRequired(contract(), ["ai-agents", "brand-new-topic"]);
    expect(check.decision).toBe("needs-authority");
    expect(check.required).toBe(true);
    expect(check.blocked).toBe(true);
    expect(check.reason).toContain("brand-new-topic");
  });

  it("blocks an exclusion-only request instead of calling it authorized", () => {
    const check = scopeConfirmationRequired(contract({ exclusions: ["ads"] }), ["ads"]);
    expect(check.decision).toBe("excluded");
    expect(check.blocked).toBe(true);
    expect(check.required).toBe(false);
    expect(check.excluded).toEqual(["ads"]);
    expect(check.reason).toContain("excluded");
    expect(check.reason).not.toContain("already authorizes");
  });

  it("blocks a mixed authorized+excluded request before work without asking to reconfirm", () => {
    const check = scopeConfirmationRequired(contract({ exclusions: ["ads"] }), ["ai-agents", "ads"]);
    expect(check.decision).toBe("excluded");
    expect(check.blocked).toBe(true);
    expect(check.required).toBe(false);
    expect(check.excluded).toEqual(["ads"]);
    expect(check.outside).toEqual([]);
    expect(check.reason).not.toContain("already authorizes");
  });

  it("requires authorization when no scope is on record", () => {
    const check = scopeConfirmationRequired(undefined, ["anything"]);
    expect(check.decision).toBe("needs-authority");
    expect(check.required).toBe(true);
    expect(check.blocked).toBe(true);
  });
});

describe("immutable contract — the caller's input is never rewritten", () => {
  it("does not mutate the contract input while normalizing", () => {
    const input = {
      workflowId: " sc_igkw5m ",
      scope: ["  ai-agents ", "ai-agents", "local-llms"],
      exclusions: ["crypto"],
      cutoffAt: CUTOFF,
      timeZone: CET,
      authorizedAt: 1,
      authorization: "scheduled" as const,
    };
    const snapshot = structuredClone(input);
    normalizeContract(input);
    expect(input).toEqual(snapshot);
  });

  it("does not mutate recorded or incoming entries while merging a late reply", () => {
    const recorded = [s("a", "completed", 3), s("b", "running")];
    const incoming = [{ subject: "a", state: "completed" as const, qualified: 0 }];
    const recordedSnapshot = structuredClone(recorded);
    const incomingSnapshot = structuredClone(incoming);
    mergeRecorded(recorded, incoming);
    expect(recorded).toEqual(recordedSnapshot);
    expect(incoming).toEqual(incomingSnapshot);
  });

  it("does not mutate the recorded subjects while evaluating coverage or a verdict", () => {
    const subjects = [s("ai-agents", "completed", 2), s("local-llms", "running")];
    const snapshot = structuredClone(subjects);
    evaluateCoverage(contract(), subjects);
    contractVerdict(contract(), subjects);
    expect(subjects).toEqual(snapshot);
  });
});

describe("contractFromSchedule — derive only what the committed schedule records", () => {
  const job = {
    id: "sc_igkw5m",
    dueAt: CUTOFF + 3_600_000,
    digest: {
      scope: ["ai-agents", "local-llms"],
      exclusions: ["crypto-noise"],
      cutoffAt: CUTOFF + 8 * 60_000,
      timeZone: CET,
    },
  };

  it("uses the schedule id as workflow identity and the explicit cutoff, never the fire time", () => {
    const n = contractFromSchedule(job);
    expect(n.contract).toMatchObject({
      workflowId: "sc_igkw5m",
      scope: ["ai-agents", "local-llms"],
      exclusions: ["crypto-noise"],
      cutoffAt: CUTOFF + 8 * 60_000,
      timeZone: CET,
      authorization: "scheduled",
    });
    expect(contractOccurrenceKey(n.contract!)).toBe("sc_igkw5m@2026-11-15");
  });

  it("does not turn an omitted exclusion list into []", () => {
    const n = contractFromSchedule({
      id: "sc_igkw5m",
      dueAt: CUTOFF,
      digest: { scope: ["ai-agents"], cutoffAt: CUTOFF, timeZone: CET },
    });
    expect(n.contract?.exclusions).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(n.contract!, "exclusions")).toBe(false);
    expect(n.gaps.map((gap) => gap.code)).toContain("no-exclusions");
  });

  it("keeps an explicit empty exclusion list as the owner's decision", () => {
    const n = contractFromSchedule({
      id: "sc_igkw5m",
      dueAt: CUTOFF,
      digest: { scope: ["ai-agents"], exclusions: [], cutoffAt: CUTOFF, timeZone: CET },
    });
    expect(n.contract?.exclusions).toEqual([]);
    expect(n.gaps).toEqual([]);
  });

  it("does not invent a cutoff from dueAt or a timezone from nothing", () => {
    const noCutoff = contractFromSchedule({
      id: "w",
      dueAt: CUTOFF,
      digest: { scope: ["a"], exclusions: [], timeZone: CET },
    });
    expect(noCutoff.contract).toBeUndefined();
    expect(noCutoff.gaps.map((gap) => gap.code)).toContain("no-cutoff");

    const noZone = contractFromSchedule({
      id: "w",
      dueAt: CUTOFF,
      digest: { scope: ["a"], exclusions: [], cutoffAt: CUTOFF },
    });
    expect(noZone.contract).toBeUndefined();
    expect(noZone.gaps.map((gap) => gap.code)).toContain("no-timezone");
  });

  it("accepts the caller's committed display zone when the schedule records none", () => {
    const n = contractFromSchedule(
      { id: "w", dueAt: CUTOFF, digest: { scope: ["a"], exclusions: [], cutoffAt: CUTOFF } },
      { timeZone: CET },
    );
    expect(n.contract?.timeZone).toBe(CET);
  });
});

describe("scheduledDigestBrief — forward the contract without inventing constraints", () => {
  it("is absent for an ordinary schedule, leaving the directive unchanged", () => {
    expect(scheduledDigestBrief({ id: "sc_plain", dueAt: CUTOFF })).toBeUndefined();
  });

  it("forwards identity, scope, cutoff and timezone verbatim", () => {
    const brief = scheduledDigestBrief({
      id: "sc_igkw5m",
      dueAt: CUTOFF,
      digest: { scope: ["ai-agents"], exclusions: ["ads"], cutoffAt: CUTOFF + 8 * 60_000, timeZone: CET },
    });
    expect(brief).toContain('"workflowId":"sc_igkw5m"');
    expect(brief).toContain('"scope":["ai-agents"]');
    expect(brief).toContain('"exclusions":["ads"]');
    expect(brief).toContain('"timeZone":"Europe/Berlin"');
    expect(brief).toContain("Pass these fields unchanged");
  });

  it("names a missing exclusion list instead of passing an empty one", () => {
    const brief = scheduledDigestBrief({
      id: "sc_igkw5m",
      dueAt: CUTOFF,
      digest: { scope: ["ai-agents"], cutoffAt: CUTOFF + 8 * 60_000, timeZone: CET },
    });
    expect(brief).toContain("no-exclusions");
    expect(brief).not.toContain('"exclusions":[]');
    expect(brief).toContain("do NOT pass exclusions: []");
  });
});

describe("mergeRecorded — a late reply cannot shrink the scope", () => {
  it("keeps a subject the late call omitted", () => {
    const merged = mergeRecorded([s("ai-agents", "running"), s("local-llms", "running")], [s("ai-agents", "completed", 2)]);
    expect(merged.map((entry) => entry.subject)).toEqual(["ai-agents", "local-llms"]);
    expect(merged[1].state).toBe("running");
  });

  it("keeps a recorded qualified count when the late call omits it", () => {
    const merged = mergeRecorded([s("a", "completed", 3)], [{ subject: "a", state: "completed" }]);
    expect(merged[0].qualified).toBe(3);
  });

  it("honours an explicitly stated lower count instead of silently keeping the old one", () => {
    const merged = mergeRecorded([s("a", "completed", 3)], [{ subject: "a", state: "completed", qualified: 0 }]);
    expect(merged[0].qualified).toBe(0);
  });

  it("accepts a later, genuinely larger count", () => {
    const merged = mergeRecorded([s("a", "completed", 1)], [{ subject: "a", state: "completed", qualified: 4 }]);
    expect(merged[0].qualified).toBe(4);
  });
});

describe("uniqueSubjects", () => {
  it("trims, collapses and dedupes while preserving order", () => {
    expect(uniqueSubjects(["  a ", "a", "b", "", "b  c"])).toEqual(["a", "b", "b c"]);
  });
});
