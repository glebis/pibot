// ─── Scheduled research-digest contract (bd pibot-sfsv) ───────────────────────
//
// Nov 15 2026: the scheduled daily digest stopped after eight minutes, and its
// researcher asked a scope question ("Confirming scope … OK to proceed?") whose
// answer arrived ~27 s AFTER the run had already failed by deadline. The scope,
// exclusions, cutoff and timezone were only ever prose in the schedule text, so
// a late answer could not be bound back to the occurrence it belonged to, and a
// retry could silently change — or shrink — what was authorized.
//
// This module is the deterministic contract for one scheduled occurrence. It
//   • names the occurrence by a canonical workflow identity, so delegation,
//     timeout and a late reply all refer to the SAME thing;
//   • records the authorized scope AND the owner's exclusions (an explicitly
//     empty exclusion list is a decision; an omitted one means the constraint
//     was never captured and coverage is incomplete);
//   • records the cutoff and the timezone it is expressed in, so "late" is a
//     structural fact, not a guess;
//   • separates the phases of an occurrence (waiting on the owner, research in
//     progress, deadline reached, late result reconciled, settled) instead of
//     collapsing them into "not done";
//   • never turns an already-authorized scheduled scope into a new question,
//     while a genuinely new subject still requires authorization.
//
// Nothing here searches, schedules, sends or asks. It only decides what the
// recorded evidence proves about the immutable contract.

import { digestVerdict, type DigestSubjectSearch, type DigestVerdictView } from "./digest-verdict.js";
import { localDateParts, toDayString } from "./deadline.js";

export type DigestAuthorization = "scheduled" | "owner";

/** One scheduled occurrence's immutable authorization. */
export interface DigestContract {
  /** canonical identity of the scheduled workflow occurrence */
  workflowId: string;
  /** subjects authorized for this occurrence, canonical order preserved */
  scope: string[];
  /**
   * Subjects the owner explicitly excluded. `undefined` = never declared (coverage
   * incomplete); `[]` = declared "nothing excluded". The two are NOT the same.
   */
  exclusions?: string[];
  /** epoch ms by which results must land; later evidence is a late reply, not a new search */
  cutoffAt: number;
  /** IANA timezone the cutoff and occurrence identity are interpreted in */
  timeZone: string;
  /** when the scope was authorized */
  authorizedAt: number;
  /** who authorized it — a scheduled scope needs no reconfirmation */
  authorization: DigestAuthorization;
}

export type ContractGapCode =
  | "no-workflow-identity"
  | "no-scope"
  | "no-exclusions"
  | "no-cutoff"
  | "no-timezone"
  | "invalid-timezone"
  | "scope-exclusion-conflict";

export interface ContractGap {
  code: ContractGapCode;
  detail: string;
}

export interface NormalizedContract {
  /** present only when the identity, scope, cutoff and timezone are usable */
  contract?: DigestContract;
  /** missing/contradictory constraints; non-empty does not necessarily block a verdict */
  gaps: ContractGap[];
}

export type DigestPhase = "owner-wait" | "active" | "deadline" | "late" | "settled";

export interface CoverageReport {
  /** exclusions were declared, even if empty */
  exclusionsDeclared: boolean;
  /** subjects in the scheduled scope with no recorded search */
  uncovered: string[];
  /** recorded subjects that are neither in scope nor excluded — orphan execution */
  outOfScope: string[];
  /** excluded subjects that were searched anyway */
  excludedSearched: string[];
  /** completed subjects reconciled after the cutoff */
  late: string[];
  /** authorized scheduled scope that waited on a scope confirmation anyway */
  unnecessaryConfirmation: string[];
  /** every scoped subject was searched, exclusions were declared and honoured, nothing orphaned */
  complete: boolean;
  gaps: string[];
}

export interface ContractVerdict {
  view: DigestVerdictView;
  coverage: CoverageReport;
  phase: DigestPhase;
  /** canonical occurrence identity (workflow + cutoff day in its timezone) */
  occurrenceKey: string;
  complete: boolean;
}

/** Collapse whitespace so " ai-agents " and "ai-agents" name the same subject. */
export function subjectKey(subject: string): string {
  return subject.trim().replace(/\s+/g, " ");
}

/** Trim, collapse and dedupe a subject list, preserving first-seen order. */
export function uniqueSubjects(list: string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list ?? []) {
    const key = subjectKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Canonicalize a contract and report every constraint it is missing.
 *
 * A contract is FATALLY incomplete (no `contract` returned) when it cannot name
 * the occurrence or the window it applies to: no workflow identity, no scope, no
 * usable cutoff/timezone, or a subject that is simultaneously authorized and
 * excluded. Missing exclusions and a missing cutoff value are reported as gaps
 * but the contract is returned when the window is otherwise usable, so coverage
 * can still be judged as incomplete instead of pretending to be complete.
 */
export function normalizeContract(input: Partial<DigestContract> | undefined): NormalizedContract {
  const gaps: ContractGap[] = [];

  const workflowId = subjectKey(input?.workflowId ?? "");
  if (!workflowId) {
    gaps.push({ code: "no-workflow-identity", detail: "the scheduled workflow has no canonical identity, so a result cannot be bound to its occurrence" });
  }

  const scope = uniqueSubjects(input?.scope);
  if (!scope.length) {
    gaps.push({ code: "no-scope", detail: "the scheduled scope names no subjects" });
  }

  const exclusions = input?.exclusions === undefined ? undefined : uniqueSubjects(input.exclusions);
  if (exclusions === undefined) {
    gaps.push({ code: "no-exclusions", detail: "exclusions were never declared, so coverage cannot be called complete" });
  }

  const cutoffAt = input?.cutoffAt;
  const cutoffUsable = cutoffAt !== undefined && Number.isSafeInteger(cutoffAt) && cutoffAt > 0;
  if (!cutoffUsable) {
    gaps.push({ code: "no-cutoff", detail: "the scheduled cutoff (deadline) is missing or invalid" });
  }

  const timeZone = subjectKey(input?.timeZone ?? "");
  const timeZoneUsable = Boolean(timeZone) && validTimeZone(timeZone);
  if (!timeZone) {
    gaps.push({ code: "no-timezone", detail: "the cutoff timezone is missing" });
  } else if (!timeZoneUsable) {
    gaps.push({ code: "invalid-timezone", detail: `"${timeZone}" is not a known IANA timezone` });
  }

  const exclusionSet = new Set(exclusions ?? []);
  const conflicts = scope.filter((subject) => exclusionSet.has(subject));
  if (conflicts.length) {
    gaps.push({ code: "scope-exclusion-conflict", detail: `subject(s) both authorized and excluded: ${conflicts.join(", ")}` });
  }

  const fatal = !workflowId || !scope.length || !cutoffUsable || !timeZoneUsable || conflicts.length > 0;
  if (fatal) return { gaps };

  return {
    contract: {
      workflowId,
      scope,
      ...(exclusions !== undefined ? { exclusions } : {}),
      cutoffAt: cutoffAt as number,
      timeZone,
      authorizedAt: Number.isSafeInteger(input?.authorizedAt) ? (input!.authorizedAt as number) : 0,
      authorization: input?.authorization === "scheduled" ? "scheduled" : "owner",
    },
    gaps,
  };
}

/** Stable identity of a contract's *decision* — a late reply may not change it. */
export function contractFingerprint(contract: DigestContract): string {
  return JSON.stringify([
    contract.workflowId,
    contract.scope,
    contract.exclusions ?? null,
    contract.cutoffAt,
    contract.timeZone,
    contract.authorization,
  ]);
}

/** Canonical occurrence identity: workflow + cutoff day in the contract's timezone. */
export function contractOccurrenceKey(contract: DigestContract): string {
  const day = toDayString(localDateParts(contract.cutoffAt, contract.timeZone));
  return `${contract.workflowId}@${day}`;
}

/**
 * Whether a fresh verdict would REPEAT a summary the owner already received for this
 * occurrence (bd pibot-sfsv: "one final summary"). Only an identical, already-settled
 * summary for the SAME canonical occurrence and contract counts — a changed verdict, a
 * different occurrence, or a re-scope is new information and is never suppressed.
 */
export function isDuplicateSummary(
  previous: { occurrence?: string; fingerprint?: string; headline?: string; settled?: boolean } | undefined,
  next: { occurrence: string; fingerprint: string; headline: string; settled: boolean },
): boolean {
  return Boolean(
    previous?.settled
    && previous.occurrence === next.occurrence
    && previous.fingerprint === next.fingerprint
    && previous.headline === next.headline
    && next.settled,
  );
}

/**
 * Compare the recorded evidence with the immutable contract.
 *
 * A scoped subject with no recorded search is a coverage gap — never an implicit
 * "nothing found". A recorded subject outside the scope (and not excluded) is
 * orphan execution and is not counted as coverage. A subject the owner excluded
 * but the run searched anyway is a contract violation. On an already-authorized
 * scheduled scope, waiting on a scope confirmation is itself a defect.
 */
export function evaluateCoverage(
  contract: DigestContract,
  subjects: DigestSubjectSearch[],
  opts: { late?: boolean } = {},
): CoverageReport {
  const scope = new Set(contract.scope);
  const excluded = new Set(contract.exclusions ?? []);
  const recorded = new Map<string, DigestSubjectSearch>();
  for (const entry of subjects) {
    const key = subjectKey(entry.subject);
    if (key && !recorded.has(key)) recorded.set(key, { ...entry, subject: key });
  }

  const uncovered = contract.scope.filter((subject) => !recorded.has(subject));
  const outOfScope: string[] = [];
  const excludedSearched: string[] = [];
  for (const subject of recorded.keys()) {
    if (scope.has(subject)) continue;
    if (excluded.has(subject)) excludedSearched.push(subject);
    else outOfScope.push(subject);
  }

  const late = opts.late
    ? [...recorded.values()].filter((entry) => entry.state === "completed").map((entry) => entry.subject)
    : [];

  const unnecessaryConfirmation = contract.authorization === "scheduled"
    ? [...recorded.values()].filter((entry) => entry.state === "awaiting_owner").map((entry) => entry.subject)
    : [];

  const exclusionsDeclared = contract.exclusions !== undefined;
  const gaps: string[] = [];
  if (!exclusionsDeclared) gaps.push("exclusions were never declared, so coverage is incomplete");
  for (const subject of uncovered) gaps.push(`${subject}: in the scheduled scope but not searched`);
  for (const subject of outOfScope) gaps.push(`${subject}: searched outside the scheduled scope (result not counted)`);
  for (const subject of excludedSearched) gaps.push(`${subject}: excluded by the owner but searched anyway`);
  for (const subject of unnecessaryConfirmation) {
    gaps.push(`${subject}: waited on a scope confirmation although the schedule already authorizes this scope`);
  }
  if (late.length) gaps.push(`late result(s) reconciled, not re-searched: ${late.join(", ")}`);

  const complete = exclusionsDeclared
    && uncovered.length === 0
    && outOfScope.length === 0
    && excludedSearched.length === 0
    && unnecessaryConfirmation.length === 0
    && contract.scope.every((subject) => recorded.get(subject)?.state === "completed");

  return {
    exclusionsDeclared,
    uncovered,
    outOfScope,
    excludedSearched,
    late,
    unnecessaryConfirmation,
    complete,
    gaps,
  };
}

/** Which phase of the occurrence the evidence describes. Kept separate from coverage. */
export function contractPhase(
  contract: DigestContract,
  subjects: DigestSubjectSearch[],
  opts: { now?: number; late?: boolean } = {},
): DigestPhase {
  if (opts.late) return "late";
  const states = subjects.map((entry) => entry.state);
  if (states.includes("awaiting_owner")) return "owner-wait";
  if (states.length && states.every((state) => state === "completed")) return "settled";
  if ((opts.now ?? Date.now()) >= contract.cutoffAt) return "deadline";
  return "active";
}

/** Keep only the contracted scope; synthesize unscoped subjects as an explicit gap. */
function gateSubjects(contract: DigestContract, subjects: DigestSubjectSearch[]): DigestSubjectSearch[] {
  const recorded = new Map<string, DigestSubjectSearch>();
  for (const entry of subjects) {
    const key = subjectKey(entry.subject);
    if (key && !recorded.has(key)) recorded.set(key, { ...entry, subject: key });
  }
  return contract.scope.map((subject) => recorded.get(subject) ?? {
    subject,
    state: "deferred",
    qualified: 0,
    note: "not searched in this run",
  });
}

/**
 * Contract-aware verdict. Complete coverage delegates to the shared verdict;
 * incomplete coverage can never read as THIN or DROP, because the absence of
 * evidence is unproven, not observed.
 */
export function contractVerdict(
  contract: DigestContract,
  subjects: DigestSubjectSearch[],
  opts: { now?: number; late?: boolean } = {},
): ContractVerdict {
  const coverage = evaluateCoverage(contract, subjects, opts);
  const phase = contractPhase(contract, subjects, opts);
  const gated = gateSubjects(contract, subjects);
  const base = digestVerdict(gated);

  let view: DigestVerdictView = base;
  if (!coverage.complete) {
    const completed = gated.filter((entry) => entry.state === "completed");
    const qualified = completed.reduce((total, entry) => total + entry.qualified, 0);
    const gaps = [...base.gaps, ...coverage.gaps];
    const reasons = coverage.gaps.slice(0, 2).join("; ");
    view = completed.length === 0
      ? {
          verdict: "unavailable",
          headline: `Digest unavailable — the scheduled scope is not fully covered (${reasons}). This is NOT a thin day.`,
          gaps,
          covered: [],
          lateCanUpgrade: true,
        }
      : {
          verdict: "partial",
          headline: qualified
            ? `Digest partial — ${qualified} qualified from ${completed.length} of ${contract.scope.length} scheduled subject(s); ${coverage.gaps.length} coverage gap(s), so the day cannot be called thin yet.`
            : `Digest partial — ${completed.length} of ${contract.scope.length} scheduled subject(s) searched, none qualified; ${coverage.gaps.length} coverage gap(s), so the day cannot be called thin yet.`,
          gaps,
          covered: completed.filter((entry) => entry.qualified > 0).map((entry) => entry.subject),
          lateCanUpgrade: true,
        };
  } else if (view.lateCanUpgrade) {
    // Complete coverage means every scoped subject already completed: nothing is left
    // for a late result to change, so the "do not call the day thin" hint stops.
    view = { ...view, lateCanUpgrade: false };
  }

  return { view, coverage, phase, occurrenceKey: contractOccurrenceKey(contract), complete: coverage.complete };
}

export type ScopeDecision = "authorized" | "needs-authority" | "excluded";

export interface ScopeCheck {
  /**
   * `authorized` — every requested subject is inside the recorded scope.
   * `needs-authority` — a requested subject is outside it; a genuine owner question is required.
   * `excluded` — the owner explicitly excluded a requested subject for this occurrence. This is a
   * hard block BEFORE work, and it is NOT an authorization prompt: the excluded subject can never
   * be called authorized for this occurrence.
   */
  decision: ScopeDecision;
  /** true when the caller must not start the work */
  blocked: boolean;
  /** true only when a genuine owner authorization question can unblock it */
  required: boolean;
  reason: string;
  /** requested subjects outside the authorized scope */
  outside: string[];
  /** requested subjects the owner explicitly excluded */
  excluded: string[];
}

/**
 * Whether a scope question still needs the owner.
 *
 * An already-authorized scheduled scope does NOT: re-asking burns a run's deadline
 * and the answer may arrive after the task has already failed. A subject outside
 * the authorized scope DOES need authorization, so a genuine prompt is preserved.
 * A subject the owner explicitly EXCLUDED is neither authorized nor a new question:
 * it is forbidden for this occurrence, and the caller must stop before searching it
 * (bd pibot-sfsv review). Exclusion wins over every other reading so an excluded
 * subject can never be reported as "already authorized".
 *
 * This predicate only covers research scope — it never authorizes an external or
 * irreversible action.
 */
export function scopeConfirmationRequired(
  contract: DigestContract | undefined,
  requested: string[],
): ScopeCheck {
  const subjects = uniqueSubjects(requested);
  if (!contract) {
    return {
      decision: "needs-authority",
      blocked: true,
      required: true,
      reason: "no authorized scope is on record",
      outside: subjects,
      excluded: [],
    };
  }
  const authorized = new Set(contract.scope);
  const excludedSet = new Set(contract.exclusions ?? []);
  const excluded = subjects.filter((subject) => excludedSet.has(subject));
  const outside = subjects.filter((subject) => !authorized.has(subject) && !excludedSet.has(subject));
  if (excluded.length) {
    const alsoOutside = outside.length ? `; ${outside.join(", ")} is not in the authorized scope either` : "";
    return {
      decision: "excluded",
      blocked: true,
      required: false,
      reason: `the owner excluded ${excluded.join(", ")} from this occurrence${alsoOutside}`,
      outside,
      excluded,
    };
  }
  if (outside.length) {
    return {
      decision: "needs-authority",
      blocked: true,
      required: true,
      reason: `not in the authorized scope: ${outside.join(", ")}`,
      outside,
      excluded: [],
    };
  }
  return {
    decision: "authorized",
    blocked: false,
    required: false,
    reason: contract.authorization === "scheduled"
      ? "the scheduled scope already authorizes these subjects; do not re-confirm"
      : "the owner already authorized this scope; do not re-confirm",
    outside: [],
    excluded: [],
  };
}

/**
 * Carry the recorded occurrence forward so a late reply cannot shrink the scope by omission.
 *
 * Subjects present in the record but missing from the late call keep their recorded state.
 * A late entry that OMITS `qualified` inherits the recorded count (the caller is completing a
 * search, not restating its numbers); an explicit count — including `0` — is honoured, so a
 * genuine downward correction is not silently discarded.
 */
export function mergeRecorded(
  recorded: DigestSubjectSearch[],
  incoming: Array<Pick<DigestSubjectSearch, "subject" | "state" | "note"> & { qualified?: number }>,
): DigestSubjectSearch[] {
  const merged = new Map<string, DigestSubjectSearch>();
  for (const entry of recorded) {
    const key = subjectKey(entry.subject);
    if (key) merged.set(key, { ...entry, subject: key });
  }
  for (const entry of incoming) {
    const key = subjectKey(entry.subject);
    if (!key) continue;
    const previous = merged.get(key);
    const completed = entry.state === "completed";
    const stated = entry.qualified !== undefined;
    const qualified = completed
      ? stated
        ? Math.max(0, Math.trunc(entry.qualified as number))
        : previous?.qualified ?? 0
      : 0;
    merged.set(key, {
      subject: key,
      state: entry.state,
      qualified,
      ...(entry.note ? { note: entry.note } : {}),
    });
  }
  return [...merged.values()];
}

/**
 * The subset of a `Schedule` row the digest contract can be derived from.
 *
 * `digest` is optional metadata recorded by whoever created the schedule. Its absence is
 * meaningful: it is NOT the same as an empty exclusion list, and this module never invents one.
 */
export interface ScheduleContractSource {
  /** canonical schedule id — the identity every later call must reuse */
  id: string;
  /** when the occurrence starts; deliberately NOT used as the result cutoff */
  dueAt: number;
  /** structured scope/exclusions/cutoff/timezone captured when the schedule was created */
  digest?: {
    scope?: string[];
    exclusions?: string[];
    cutoffAt?: number;
    timeZone?: string;
    authorizedAt?: number;
    authorization?: DigestAuthorization;
  };
}

/**
 * Derive the immutable contract from a committed schedule row.
 *
 * Only what the schedule actually records is forwarded: the schedule id is the canonical
 * workflow identity, an explicit `digest.cutoffAt` is the deadline, and an explicit timezone
 * wins over the caller's committed display zone. A missing scope, cutoff, timezone or
 * exclusion list stays missing (reported as a gap), and `dueAt` is never substituted for the
 * cutoff — the fire time is when work starts, not when results were due.
 */
export function contractFromSchedule(
  job: ScheduleContractSource,
  opts: { timeZone?: string } = {},
): NormalizedContract {
  const digest = job.digest;
  return normalizeContract({
    workflowId: job.id,
    ...(digest?.scope !== undefined ? { scope: digest.scope } : {}),
    ...(digest?.exclusions !== undefined ? { exclusions: digest.exclusions } : {}),
    cutoffAt: digest?.cutoffAt,
    timeZone: digest?.timeZone ?? opts.timeZone,
    ...(digest?.authorizedAt !== undefined ? { authorizedAt: digest.authorizedAt } : {}),
    authorization: digest?.authorization ?? "scheduled",
  });
}

/**
 * Dispatch note that carries a scheduled digest's contract into the agent turn.
 *
 * Returns `undefined` for a schedule without digest metadata, so every existing task and
 * reminder directive stays byte-identical. When metadata exists, the note forwards the
 * occurrence identity and every recorded constraint, and says explicitly that an undeclared
 * exclusion list must not be passed as `[]`. It cannot make a private schedule creator supply
 * the metadata; it only ensures the committed dispatch never silently invents it.
 */
export function scheduledDigestBrief(
  job: ScheduleContractSource,
  opts: { timeZone?: string } = {},
): string | undefined {
  if (!job.digest) return undefined;
  const normalized = contractFromSchedule(job, opts);
  const lines = [
    "[digest-contract] This scheduled occurrence carries a structured research-digest contract.",
  ];
  if (normalized.contract) {
    lines.push(`[digest-contract] ${JSON.stringify({
      workflowId: normalized.contract.workflowId,
      occurrence: contractOccurrenceKey(normalized.contract),
      scope: normalized.contract.scope,
      ...(normalized.contract.exclusions !== undefined ? { exclusions: normalized.contract.exclusions } : {}),
      cutoffAt: normalized.contract.cutoffAt,
      timeZone: normalized.contract.timeZone,
      authorization: normalized.contract.authorization,
    })}`);
    if (normalized.gaps.length) {
      lines.push(`[digest-contract] incomplete constraints: ${normalized.gaps.map((gap) => gap.code).join(", ")}`);
    }
  } else {
    lines.push(`[digest-contract] INCOMPLETE — ${normalized.gaps.map((gap) => gap.detail).join("; ")}`);
  }
  lines.push("[digest-contract] Pass these fields unchanged to digest_scope_check and digest_verdict; do NOT add scope, and do NOT pass exclusions: [] unless the contract declares an empty list. Call digest_scope_check before asking the owner about scope.");
  return lines.join("\n");
}
