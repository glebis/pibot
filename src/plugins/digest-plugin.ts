import * as fs from "node:fs";
import * as path from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  describeLateDigestChange,
  digestVerdict,
  reconcileLateDigest,
  type DigestSubjectSearch,
  type DigestVerdictView,
} from "../core/digest-verdict.js";
import {
  contractFingerprint,
  contractOccurrenceKey,
  contractVerdict,
  isDuplicateSummary,
  mergeRecorded,
  normalizeContract,
  scopeConfirmationRequired,
  scopeRecordFromNormalized,
  subjectKey,
  type DigestContract,
  type DigestPhase,
} from "../core/digest-contract.js";

/**
 * Shared plugin: canonical verdict for the daily proactive-research digest (bd pibot-jiqv).
 *
 * The wording of a digest used to be the model's choice, so "the researcher is still searching"
 * came out as "Thin wire — completed" (Nov 4 08:07 CET). THIN means searched-and-empty; it is
 * not a synonym for "no evidence yet". This plugin is the only place that decides, and it
 * refuses to accept a `thin` claim whose recorded searches were not all completed.
 *
 * A scheduled occurrence also carries an immutable contract (bd pibot-sfsv): the authorized
 * scope, the owner's exclusions, the cutoff and its timezone, and a canonical workflow identity.
 * The contract is persisted with the verdict, so delegation, a timeout and a late reply all refer
 * to the SAME authorized occurrence — a late reply can complete it, never shrink or re-scope it.
 *
 * Nothing here searches, schedules or sends: the caller records what actually happened for each
 * subject and the plugin returns the verdict, the owner-facing headline and the gap reasons.
 */

export interface DigestPluginDeps {
  agentId: string;
  /** agent root; the last verdict is persisted under <agentDir>/state/digest-verdict.json */
  agentDir: string;
  now?: () => number;
}

interface StoredVerdict {
  date: string;
  view: DigestVerdictView;
  subjects: DigestSubjectSearch[];
  /** immutable scheduled-occurrence contract this verdict belongs to (bd pibot-sfsv) */
  contract?: DigestContract;
  /** canonical occurrence identity derived from the contract */
  occurrence?: string;
  /** contract fingerprint, so a re-scope is detectable */
  fingerprint?: string;
  phase?: DigestPhase;
  /** the occurrence was fully covered when this summary was recorded */
  settled?: boolean;
}

const SUBJECT_SCHEMA = Type.Object({
  subject: Type.String({ description: "Subject id/label exactly as it appears in the research registry" }),
  state: Type.Union([
    Type.Literal("completed"),
    Type.Literal("running"),
    Type.Literal("awaiting_owner"),
    Type.Literal("deferred"),
    Type.Literal("failed"),
  ], { description: "What actually happened to this subject's search: completed, still running, waiting on the owner instead of searching, not searched (deferred), or failed" }),
  qualified: Type.Optional(Type.Number({ description: "How many results met the inclusion bar. Only meaningful when state=completed; omit it while a search is still running" })),
  note: Type.Optional(Type.String({ description: "Short honest reason kept with a missed window, e.g. 'researcher still scraping'" })),
});

/** The COMPLETE contract: every field a successful research verdict requires. */
const CONTRACT_SCHEMA = Type.Object({
  workflowId: Type.String({ description: "Canonical identity of the scheduled workflow occurrence, e.g. the schedule id — the SAME value on every call for this occurrence" }),
  scope: Type.Array(Type.String(), { minItems: 0, description: "Subjects authorized for this occurrence" }),
  exclusions: Type.Optional(Type.Array(Type.String(), { description: "Subjects the owner explicitly excluded. Pass [] when none were excluded; OMIT it only when exclusions were never captured — then coverage is incomplete" })),
  cutoffAt: Type.Number({ description: "Epoch ms by which results had to land; later evidence is a late reply, not a new search" }),
  occurrenceAt: Type.Optional(Type.Number({ description: "When THIS occurrence started (epoch ms). Names the occurrence so a recurring schedule's later fire is not confused with an earlier one; keep it unchanged" })),
  timeZone: Type.String({ description: "IANA timezone the cutoff is expressed in, e.g. Europe/Berlin" }),
  authorizedAt: Type.Optional(Type.Number({ description: "When the scope was authorized (epoch ms)" })),
  authorization: Type.Optional(Type.Union([Type.Literal("scheduled"), Type.Literal("owner")], { description: "Who authorized the scope. A scheduled scope needs no reconfirmation" })),
});

/**
 * A structurally validated but possibly INCOMPLETE contract (bd pibot-sfsv review).
 *
 * The fired brief forwards whatever was recorded, so an occurrence whose deadline or timezone was
 * never captured arrives without `cutoffAt`/`timeZone`. Rejecting that at the schema boundary would
 * prevent the tool from acting on the constraints it DOES know — above all the owner's exclusions,
 * which must still block. Every field is therefore optional here, but its TYPE is still enforced, and
 * `normalizeContract` decides what is usable: an incomplete contract never certifies authorization or
 * produces a verdict, it only preserves known prohibitions (fail closed).
 */
const PARTIAL_CONTRACT_SCHEMA = Type.Partial(CONTRACT_SCHEMA);

type LateDetails =
  | { ok: false; reason: string }
  | { ok: true; changed: boolean; resubmitted: false; verdict: DigestVerdictView["verdict"] };

function normalizeSubjects(raw: Array<{ subject: string; state: DigestSubjectSearch["state"]; qualified?: number; note?: string }>): DigestSubjectSearch[] {
  return raw.map((s) => ({
    subject: s.subject,
    state: s.state,
    qualified: s.state === "completed" ? Math.max(0, Math.trunc(s.qualified ?? 0)) : 0,
    ...(s.note ? { note: s.note } : {}),
  }));
}

export function digestPlugin(deps: DigestPluginDeps): InlineExtension {
  const { agentId, agentDir } = deps;
  const stateDir = path.join(path.resolve(agentDir), "state");
  const storePath = path.join(stateDir, "digest-verdict.json");
  const date = () => new Date((deps.now ?? Date.now)()).toISOString().slice(0, 10);
  const now = () => (deps.now ?? Date.now)();

  const read = (): StoredVerdict | undefined => {
    try {
      return JSON.parse(fs.readFileSync(storePath, "utf8")) as StoredVerdict;
    } catch { return undefined; }
  };
  const write = (stored: StoredVerdict) => {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(stateDir, 0o700); } catch { /* best effort — the file still lands owner-only by default */ }
    fs.writeFileSync(storePath, JSON.stringify(stored, null, 2));
  };

  const render = (view: DigestVerdictView) => [
    view.headline,
    `verdict: ${view.verdict}`,
    ...view.gaps.map((gap) => `gap — ${gap}`),
    ...(view.covered.length ? [`covered: ${view.covered.join(", ")}`] : []),
    ...(view.lateCanUpgrade ? ["a late result can still change this verdict; do not call the day thin"] : []),
  ].join("\n");

  return {
    name: "digest",
    factory: (pi) => {
      /** Today's stored contract for one workflow, if the recorded occurrence still names it. */
      const recorded = (workflowId: string | undefined): DigestContract | undefined => {
        const previous = read();
        if (!previous?.contract) return undefined;
        if (!workflowId) return previous.contract;
        return subjectKey(previous.contract.workflowId) === subjectKey(workflowId) ? previous.contract : undefined;
      };

      pi.registerTool({
        name: "digest_verdict",
        label: "Digest verdict",
        description: [
          `Decide the daily research-digest verdict from what actually happened to each subject's search, and get the wording to report.`,
          `THIN is returned only when EVERY subject was searched and nothing qualified. A search that is still running, is waiting on the owner, was deferred, or failed is PARTIAL/UNAVAILABLE, never thin — report that state honestly and do not pad or guess.`,
          `Pass the scheduled occurrence's contract (workflowId, scope, exclusions, cutoffAt, timeZone) so the scope, the exclusions and the cutoff survive a timeout or a late reply; an already authorized scheduled scope needs no reconfirmation, and a subject the owner excluded is forbidden — never search it or call it authorized.`,
          `Call it right before reporting the digest, with one entry per active subject.`,
        ].join(" "),
        parameters: Type.Object({
          subjects: Type.Array(SUBJECT_SCHEMA, { minItems: 0, description: "One entry per active research subject" }),
          contract: Type.Optional(PARTIAL_CONTRACT_SCHEMA),
        }),
        async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> {
          const subjects = normalizeSubjects(params.subjects);
          const stored = params.contract ? normalizeContract(params.contract as Partial<DigestContract>) : undefined;
          let view: DigestVerdictView;
          const extra: {
            contract?: DigestContract;
            occurrence?: string;
            fingerprint?: string;
            phase?: DigestPhase;
            settled?: boolean;
            coverage?: unknown;
            scopeCheck?: unknown;
            duplicateSummary?: boolean;
          } = {};
          if (stored) {
            // A gap that makes the occurrence unnameable cannot produce a verdict: say so
            // instead of inventing a scope or a window (bd pibot-sfsv).
            if (!stored.contract) {
              const detail = stored.gaps.map((gap) => gap.detail).join("; ");
              // Known constraints survive the failure: an exclusion the owner already declared
              // still forbids the subject, and a recorded scope is still authoritative. Nothing
              // missing is invented, so the caller can act on the prohibition without a verdict.
              const scopeRecord = scopeRecordFromNormalized(stored);
              const scopeCheck = scopeConfirmationRequired(scopeRecord, subjects.map((entry) => entry.subject), { now: now() });
              return {
                content: [{ type: "text", text: `Cannot record a digest verdict: the scheduled contract is incomplete (${detail}).${scopeCheck.decision === "excluded" ? ` Scope blocked: ${scopeCheck.reason}.` : ""}` }],
                details: {
                  ok: false,
                  verdict: "unavailable",
                  gaps: stored.gaps.map((gap) => gap.detail),
                  gapCodes: stored.gaps.map((gap) => gap.code),
                  known: stored.known,
                  scopeCheck,
                },
              };
            }
            const result = contractVerdict(stored.contract, subjects, { now: now() });
            view = result.view;
            const settled = result.phase === "settled";
            // One final summary per occurrence: repeating an identical settled verdict for the
            // same contract is a duplicate, not new information for the owner (bd pibot-sfsv).
            const before = read();
            const duplicateSummary = isDuplicateSummary(
              before
                ? { occurrence: before.occurrence, fingerprint: before.fingerprint, headline: before.view?.headline, settled: before.settled }
                : undefined,
              {
                occurrence: result.occurrenceKey,
                fingerprint: contractFingerprint(stored.contract),
                headline: view.headline,
                settled,
              },
            );
            extra.contract = stored.contract;
            extra.occurrence = result.occurrenceKey;
            extra.fingerprint = contractFingerprint(stored.contract);
            extra.phase = result.phase;
            extra.settled = settled;
            extra.coverage = result.coverage;
            extra.scopeCheck = scopeConfirmationRequired(stored.contract, subjects.map((entry) => entry.subject), { now: now() });
            extra.duplicateSummary = duplicateSummary;
            if (duplicateSummary) {
              return {
                content: [{ type: "text", text: `This occurrence (${result.occurrenceKey}) already has this final summary; no duplicate was recorded or sent.\n${render(view)}` }],
                details: { ok: true, verdict: view.verdict, headline: view.headline, gaps: view.gaps, covered: view.covered, ...extra },
              };
            }
          } else {
            view = digestVerdict(subjects);
          }
          write({ date: date(), view, subjects, ...extra });
          return {
            content: [{ type: "text", text: render(view) }],
            details: { ok: true, verdict: view.verdict, headline: view.headline, gaps: view.gaps, covered: view.covered, ...extra },
          };
        },
      });

      pi.registerTool({
        name: "digest_late_result",
        label: "Late digest result",
        description: [
          `Fold a LATE digest result into the verdict you already reported, without searching anything again.`,
          `Pass the same subjects with the finished search now marked completed, and the SAME contract when the earlier verdict carried one; a subject omitted from the late call keeps its recorded state, so the authorized scope cannot shrink by omission.`,
          `The reply says what changed and is explicit that no subject was searched twice and that the earlier report stands as sent — never re-search or resend the earlier digest.`,
        ].join(" "),
        parameters: Type.Object({
          subjects: Type.Array(SUBJECT_SCHEMA, { minItems: 0, description: "The same subject list, with the late completion folded in" }),
          contract: Type.Optional(PARTIAL_CONTRACT_SCHEMA),
        }),
        async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: LateDetails }> {
          const previous = read();
          if (!previous) {
            return {
              content: [{ type: "text" as const, text: "No earlier digest verdict recorded today, so there is nothing to reconcile. Report the late result directly with digest_verdict." }],
              details: { ok: false as const, reason: "no-previous-verdict" },
            };
          }
          // A late reply must not silently replace the authorized contract with a new one.
          if (previous.contract && params.contract) {
            const candidate = normalizeContract({ ...params.contract, authorization: previous.contract.authorization } as Partial<DigestContract>);
            if (!candidate.contract || contractFingerprint(candidate.contract) !== contractFingerprint(previous.contract)) {
              return {
                content: [{ type: "text" as const, text: `Refusing the late result: it does not carry the authorized contract for ${previous.occurrence ?? "this occurrence"}. A late reply completes the recorded scope; it cannot re-scope or re-authorize it.` }],
                details: { ok: false as const, reason: "contract-mismatch" },
              };
            }
          }
          // Subjects the late call omits keep their recorded state: the scope is fixed.
          // The raw entries are passed through so an OMITTED qualified count inherits the
          // recorded one while an explicitly stated count (including 0) is honoured.
          const subjects = mergeRecorded(previous.subjects ?? [], params.subjects);
          let changed: boolean;
          let view: DigestVerdictView;
          if (previous.contract) {
            const result = contractVerdict(previous.contract, subjects, { now: now(), late: true });
            view = result.view;
            changed = view.verdict !== previous.view.verdict || view.headline !== previous.view.headline;
            if (changed) {
              write({
                date: previous.date,
                view,
                subjects,
                contract: previous.contract,
                occurrence: result.occurrenceKey,
                fingerprint: contractFingerprint(previous.contract),
                phase: result.phase,
                settled: result.phase === "settled",
              });
            }
          } else {
            const result = reconcileLateDigest(previous.view, subjects);
            view = result.view;
            changed = result.changed;
            if (changed) write({ date: previous.date, view, subjects });
          }
          const note = changed ? describeLateDigestChange(previous.view, view) : "Late digest result: no change — the recorded searches already produced this verdict. Nothing was searched again.";
          return {
            content: [{ type: "text" as const, text: `${note}\n${render(view)}` }],
            details: { ok: true as const, changed, resubmitted: false as const, verdict: view.verdict },
          };
        },
      });

      pi.registerTool({
        name: "digest_scope_check",
        label: "Digest scope check",
        description: [
          `Decide whether a research scope question still needs the owner, before asking it, and whether the scope is blocked.`,
          `An already authorized scheduled scope does NOT need reconfirmation — asking burns the run's deadline and the answer can arrive after the task has already failed. Call this with the subjects you are about to search; a subject outside the authorized scope still needs authorization. A subject the owner explicitly EXCLUDED is forbidden for this occurrence: it is blocked before any work and is never described as authorized.`,
          `Pass the contract inline, or pass workflowId to read today's stored contract instead of retyping it.`,
        ].join(" "),
        parameters: Type.Object({
          subjects: Type.Array(Type.String(), { minItems: 0, description: "Subjects you are about to search" }),
          workflowId: Type.Optional(Type.String({ description: "Read the stored contract for this workflow instead of passing it inline" })),
          contract: Type.Optional(PARTIAL_CONTRACT_SCHEMA),
        }),
        async execute(_toolCallId, params) {
          // An INVALID inline contract still recorded a scope and possibly exclusions. Falling
          // back to "no contract" would report needs-authority and lose a known prohibition
          // (bd pibot-sfsv review), so the recorded constraints are judged even when the
          // deadline or timezone is unusable. A previously stored contract is only consulted
          // when no inline contract was supplied at all.
          let source: Parameters<typeof scopeConfirmationRequired>[0];
          let contract: DigestContract | undefined;
          let gapCodes: string[] = [];
          if (params.contract) {
            const normalized = normalizeContract(params.contract as Partial<DigestContract>);
            source = scopeRecordFromNormalized(normalized);
            contract = normalized.contract;
            gapCodes = normalized.gaps.map((gap) => gap.code);
          } else {
            contract = recorded(params.workflowId);
            source = contract;
          }
          const check = scopeConfirmationRequired(source, params.subjects, { now: now() });
          const incompleteNote = gapCodes.length
            ? ` The contract is incomplete (${gapCodes.join(", ")}), so only the recorded constraints are judged.`
            : "";
          const expiredNote = check.expired
            ? " This occurrence's result window has already closed: do not start new work or ask a fresh scope question for it; reconcile it only as late/expired evidence."
            : "";
          const text = check.decision === "excluded"
            ? `Scope blocked: ${check.reason}. Do not search or ask to reconfirm the excluded subject(s).${incompleteNote}${expiredNote}`
            : check.decision === "needs-authority"
              ? `Scope confirmation required: ${check.reason}.${incompleteNote}${expiredNote}`
              : `No scope confirmation needed: ${check.reason}.${incompleteNote}${expiredNote}`;
          return {
            content: [{ type: "text", text }],
            details: {
              decision: check.decision,
              blocked: check.blocked,
              required: check.required,
              reason: check.reason,
              outside: check.outside,
              excluded: check.excluded,
              contractUsable: Boolean(contract),
              gapCodes,
              expired: check.expired,
              occurrence: contract ? contractOccurrenceKey(contract) : undefined,
            },
          };
        },
      });
    },
  };
}
