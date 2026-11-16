# Scheduled digest contract recovery — source receipt (2026-11-16)

Branch `handoff/pibot-7xja-digest-contract-recovery`, commit `59cde5c`, cut from `main` at
`60bbd79`. Read-only inspection of committed source only. **Source, activation and live
verification are three distinct states: only source changed here.**

## What was actually broken (committed code)

`src/core/digest-verdict.ts` + `src/plugins/digest-plugin.ts` were the only committed production
boundary for a research-digest verdict. They decided `drop | thin | partial | unavailable |
skipped` from reported per-subject search states, and persisted the last verdict to
`<agentDir>/state/digest-verdict.json`. They carried **no** scheduled scope, exclusions, cutoff,
timezone or canonical occurrence identity, and `digest_late_result` replaced the recorded subject
list wholesale — so a late reply could silently shrink the authorized scope, and a scope question
on an already-authorized schedule had nothing to check against (Nov 15: scope question asked
07:00:23, answered 07:08:45, after the 8-minute task had already failed by deadline).

## What changed

New `src/core/digest-contract.ts` (pure, no I/O) — the deterministic contract of one scheduled
occurrence:

- `normalizeContract()` canonicalizes `workflowId`, `scope`, `exclusions`, `cutoffAt`, `timeZone`
  and reports gaps. An explicit `exclusions: []` is a decision; an **omitted** list is a gap
  ("coverage is incomplete"). A subject both authorized and excluded is fatal.
- `contractOccurrenceKey()` = `workflowId@YYYY-MM-DD` in the contract's timezone;
  `contractFingerprint()` covers the whole decision so a re-scope is detectable.
- `contractPhase()` separates `owner-wait` · `active` · `deadline` · `late` · `settled`.
- `evaluateCoverage()` treats a scoped subject with no recorded search as a gap (never an
  implicit empty result), flags out-of-scope "orphan" searches, excluded-but-searched violations,
  and — on an authorized scheduled scope — an owner-wait as a defect.
- `contractVerdict()` never returns `thin` or `drop` without proven coverage.
- `scopeConfirmationRequired()` returns an explicit `ScopeCheck` (`authorized` · `needs-authority` ·
  `excluded`). An already-authorized scope needs no reconfirmation; a subject outside it still needs
  authorization; a subject the owner **excluded** is a hard block for that occurrence and is never
  described as authorized (review fix, see below).
- `mergeRecorded()` keeps omitted subjects (scope cannot shrink by omission); an omitted
  `qualified` count inherits the recorded one while an explicit count — including `0` — is kept.
- `isDuplicateSummary()` suppresses only an identical, already-settled summary for the same
  occurrence and contract.

`DigestSearchState` gains `awaiting_owner` so owner-wait is not reported as research in progress.
The `digest` capability gains `digest_scope_check` and now accepts/persists the contract on both
`digest_verdict` and `digest_late_result`; a late call whose contract fingerprints differently is
refused (`contract-mismatch`) rather than allowed to re-scope.

## Review follow-up 3 (2026-11-16) — the registered schema rejected the fired brief

An independent audit found the remaining seam: the tools' registered `contract` parameter used the
COMPLETE `CONTRACT_SCHEMA`, which requires `workflowId`, `scope`, `cutoffAt` and `timeZone`.
`typebox/value.Check` on the object the fired brief emits for an occurrence whose deadline/timezone
was never captured
(`{workflowId:"daily",scope:["agents"],exclusions:["ads"],occurrenceAt:…,timeZone:"Europe/Berlin"}`)
was `false`, so the agent could not pass the brief's own contract unchanged and the known
exclusions never reached `digest_scope_check`. Adding a placeholder `cutoffAt` would have invented
a deadline, which is exactly what the contract forbids.

Fixed in source (`src/plugins/digest-plugin.ts`):

- `PARTIAL_CONTRACT_SCHEMA = Type.Partial(CONTRACT_SCHEMA)` — every contract field is optional at
  the schema boundary, but each field's TYPE is still enforced (string arrays for scope/exclusions,
  number for cutoff/occurrence/authorizedAt, the `scheduled | owner` union for authorization).
- `digest_scope_check`, `digest_verdict` and `digest_late_result` now register the partial schema,
  so the brief is accepted verbatim (including its extra `occurrence`/`gaps` keys; TypeBox objects
  allow additional properties).
- Completeness is NOT relaxed at runtime. `normalizeContract` still fails closed: an incomplete
  contract produces no verdict, `digest_scope_check` never certifies authorization from it, and a
  late reconciliation still requires a complete contract that fingerprints identically to the
  recorded one. Only known prohibitions survive an incomplete record — an excluded subject remains
  a hard block.

New tests validate the ACTUAL registered `tool.parameters` with `typebox/value` before any
`execute` call (the direct-execute tests bypass that boundary): exclusions-only, missing
deadline/timezone, the exact brief round-trip, scope conflict, malformed field types, complete
allowed, complete forbidden, and partial contracts at both `digest_verdict` and
`digest_late_result`.

## Review follow-up 2 (2026-11-16) — two blockers found at `3f2152e`

### Blocker 1 — a recurring schedule persisted one absolute deadline

`contractFromSchedule` read `digest.cutoffAt` verbatim and `contractOccurrenceKey` derived the
identity from that cutoff, while the scheduler only advanced `dueAt`. A daily 07:00 schedule with
a Nov 16 07:30 cutoff therefore handed the Nov 17 fire a Nov 16 deadline, a Nov 16 occurrence key
and a Nov 16 fingerprint — a stale contract that still looked valid.

Fixed in source:

- `ScheduleDigestMetadata` gains `cutoffOffsetMs` (policy: window length after each occurrence's
  start) and `Schedule.digest` remains the only source. `contractFromSchedule(job, { occurrenceAt })`
  derives `cutoffAt = occurrenceAt + offset` for a recurring schedule.
- An absolute `cutoffAt` on a RECURRING row is **never** reused. With no offset policy the
  contract fails closed with `no-recurrence-cutoff-policy` and incomplete metadata rather than a
  stale-but-valid contract. An invalid offset reports `invalid-cutoff-policy`.
- One-shot schedules keep the absolute `cutoffAt` unchanged; `dueAt` is still never the cutoff.
- `DigestContract.occurrenceAt` names the fired occurrence and `contractOccurrenceKey` prefers it
  over the cutoff, so the deadline no longer doubles as the occurrence identity. It is part of
  `contractFingerprint`, so an adjacent occurrence is a different decision.
- `bot.deliverFire` passes `occurrenceAt = job.firing?.dueAtAtFire ?? job.dueAt`: the scheduler's
  pre-dispatch snapshot, because `dueAt` advances when the delivery settles.
- `schedule_create` converts an absolute `digestCutoffAt` on a recurring schedule into
  `cutoffOffsetMs` once (from the first occurrence's start) and stores no absolute instant. When no
  offset can be derived it stores none, so the fire fails closed. `digestCutoffOffsetMs` is a new
  explicit input.

A late result of the ORIGINAL fire keeps that fire's contract: `digest_late_result` compares
fingerprints and refuses a contract from the next occurrence (`contract-mismatch`).

### Blocker 2 — an invalid contract discarded known exclusions

`normalizeContract` returned only `gaps` on a fatal conflict / invalid cutoff / unknown timezone,
so `digest_scope_check` received `undefined` and answered `needs-authority` instead of `excluded`;
`scheduledDigestBrief`'s incomplete branch dropped raw scope and exclusions.

Fixed in source:

- `NormalizedContract.known: KnownContractConstraints` carries the recorded scope, exclusions,
  occurrence and only *usable* cutoff/timezone through a fatal gap. Nothing absent is invented.
- `scopeRecordFromNormalized` + `RecordedScope.complete` feed `scopeConfirmationRequired`, so a
  known exclusion still yields `excluded` (hard block, no prompt) for invalid deadline, unknown
  timezone, scope/exclusion conflict, exclusion-only and mixed inputs. An incomplete record never
  *certifies* authorization: a request fully inside a broken contract's recorded scope returns
  `needs-authority` (fail closed) instead of `authorized`.
- `digest_scope_check` now normalizes an inline contract and judges the recorded constraints even
  when it is unusable, reporting `contractUsable: false` and `gapCodes`. A stored contract is only
  consulted when no inline contract was supplied.
- `digest_verdict`'s incomplete branch reports `known` and a `scopeCheck`, so the prohibition is
  visible in the refusal.
- `scheduledDigestBrief` forwards the recorded `scope`, `exclusions`, `occurrenceAt` and any usable
  cutoff/timezone plus explicit gap codes for an incomplete contract. It never emits a fabricated
  `cutoffAt`, `timeZone` or `exclusions: []`.

The fixed valid-contract exclusion behavior (exclusion-only and mixed requests → `excluded`) and
the `qualified: 0` late-correction behavior are unchanged and still covered.

## Review follow-up (2026-11-16)

The earlier `scopeConfirmationRequired` filtered excluded subjects out of the "unauthorized" set,
so `scope[agents]`, `exclusions[ads]`, `requested[ads]` returned `required: false` and called the
excluded subject "already authorized". Fixed in source and covered by both core and plugin tests:

- `ScopeCheck { decision, blocked, required, outside, excluded }`.
  - `authorized` — every requested subject is in the recorded scope; no reconfirmation.
  - `needs-authority` — at least one requested subject is outside it; the only case that warrants a
    genuine owner question.
  - `excluded` — at least one requested subject was explicitly excluded. Hard block before work;
    `required` is `false` because there is no confirmation to ask. This applies to exclusion-only
    **and** mixed allowed+excluded requests, and the tool renders `Scope blocked: …`, never
    "already authorizes"/"No scope confirmation needed".
- `digest_scope_check` details expose `decision`, `blocked`, `required`, `outside`, `excluded`.
  `digest_verdict` keeps the coverage gate: an excluded subject that was searched stays
  `excludedSearched`, makes the day `partial` (never thin), and is named as a violation.
- Immutable-contract tests assert that `normalizeContract`, `mergeRecorded`, `evaluateCoverage` and
  `contractVerdict` do not mutate their inputs. The plugin-path test keeps an explicitly stated
  `qualified: 0` from a late reply instead of inheriting the earlier positive count.

## Committed contract propagation (new seam)

The committed dispatch was traced end to end: `Scheduler.fireOnce` → `bot.deliverFire` builds the
turn directive from `job.title`/`job.detail`; a digest schedule itself is created through
`schedule_create`. Nothing carried scope/exclusions/cutoff. This commit adds a real, conditional
seam — not a claim that live reconfirmation has stopped:

- `Schedule.digest?: ScheduleDigestMetadata` (`src/core/types.ts`) and optional
  `schedule_create` inputs `digestScope`, `digestExclusions`, `digestCutoffAt`, `digestTimeZone`.
  An OMITTED `digestExclusions` is persisted as omitted, never `[]`.
- `contractFromSchedule(job, { timeZone })` derives only what the row records: `id` → canonical
  `workflowId`, an explicit `digest.cutoffAt`, an explicit `digest.timeZone` (or the caller's
  committed display zone). It never substitutes `dueAt` for the cutoff and never invents
  exclusions; missing values remain gaps.
- `bot.deliverFire` appends `scheduledDigestBrief(job)` to the EXECUTE directive when a work-item
  schedule carries `digest` metadata. The brief forwards the contract JSON, names a `no-exclusions`
  gap, and forbids passing `exclusions: []`. Jobs without metadata produce a byte-identical
  directive.

**End-to-end status: INCOMPLETE.** No live schedule was created or mutated. The existing digest
schedule in private runtime has no `digest` metadata, and the private instruction that creates and
runs it was neither inspected nor changed. So the committed path can now carry the contract; it
does **not** activate it and does **not** by itself prevent live reconfirmation.

## Adapter contract for the private caller (not applied here)

Exposed inputs and the exact committed tool sequence:

1. Create/update the digest schedule through `schedule_create` with `kind: "task"`,
   `delivery: "agent"`, and:
   - `digestScope` — the exact subjects the owner authorized;
   - `digestExclusions` — the explicit exclusions; pass `[]` only if the owner explicitly excluded
     nothing, **omit** it when exclusions were never captured;
   - `digestCutoffAt` — epoch ms by which results must land (the run's deadline, not the fire time);
   - `digestTimeZone` — `Europe/Berlin` (the committed display zone).
2. At fire, `bot.deliverFire` forwards `[digest-contract]` to the agent turn.
3. Before asking anything about scope, call `digest_scope_check` with the same subjects and contract
   (or `workflowId`). `authorized` → do not ask; `excluded` → stop, do not search or ask to
   reconfirm; `needs-authority` → ask the owner (a genuine prompt).
4. When the run does wait on the owner, record it explicitly with `digest_verdict`, marking the
   pending subject `state: "awaiting_owner"` and passing the same contract. **No committed code
   emits this state**; see the gap below.
5. Report each search with `digest_verdict` and the same contract.
6. Fold a result that lands after the cutoff with `digest_late_result`, the same contract, and
   explicit qualified counts (explicit `0` is honoured; omitted subjects keep their recorded state).
7. One final summary: an identical settled verdict for the same occurrence/contract is suppressed.

## Remaining source integration boundaries

1. **No committed automatic `awaiting_owner` emitter.** The tool schema accepts the state, and
   coverage/phase treat it as owner-wait, but only the caller can say "I asked the owner". A
   committed automatic emitter needs a question-bus → digest-state link scoped to a scheduled
   digest turn; parsing question text or marking every question would mislabel unrelated asks. The
   precise call sequence is in step 4 above. Not implemented.
2. **No live schedule carries `digest` metadata yet.** The private digest instruction/schedule was
   not touched, so the new seam is dormant until that caller supplies the fields.
3. **The 30-minute timeout floor lives in an uncommitted checkout.** `src/core/task-timeout.ts`
   (clamp 30–480 min) and the `tasks-plugin.ts` import are dirty worktree work from another
   session and were **not** read, copied or recreated here. Committed `bot.taskDeadline` still has
   its own 30-minute default and 8 h ceiling. The timeout floor and this contract are separate
   concerns; both are needed.
4. **No live verification.** No deployment, restart, schedule change, queue mutation or real
   digest run was performed. Ticket `pibot-sfsv` must not be closed from local tests.

### New boundaries after review follow-up 2

5. **A recurring private schedule needs `digestCutoffOffsetMs` (or an absolute deadline after its
   first fire) to have a usable contract.** A schedule row that already stores only an absolute
   `digestCutoffAt` on a `repeat` will now fail closed with `no-recurrence-cutoff-policy` rather
   than silently reusing the deadline. That is deliberate, but the caller must be updated before
   the fire is expected to be complete. No live row was inspected or migrated.
6. **`digest_scope_check` fail-closed on an incomplete contract certifies nothing.** A request
   lying entirely inside a broken contract's recorded scope returns `needs-authority`, not
   `authorized`; a request naming a recorded exclusion returns `excluded`. The caller must not read
   `needs-authority` on a broken contract as "the owner never authorized this scope".
7. **`occurrenceAt` must be passed through verbatim.** The fired brief now includes it, and it is
   part of the fingerprint: dropping it from a late call makes the contract differ and is refused.
8. **The timeout floor is still separate and still uncommitted.** Blocker 1 covers the deadline
   *policy*, not the task's 30-minute floor; both are needed for the original incident.

## Checks (review follow-up 3, run in this worktree)

- `npx vitest run --configLoader runner src/plugins/digest-plugin.test.ts src/core/digest-contract.test.ts`
  — 2 files, 115 tests passed (49 in the plugin file, including the 9 new schema-boundary tests).
- `npm run typecheck` — exit 0.
- `git diff --check` — exit 0.
- Full suite deliberately deferred to the supervisor: 2.1 GiB free at check time, and the brief
  forbids concurrent full suites on this low-space host. No ENOSPC encountered.

## Checks (review follow-up 2, run in this worktree)

- `npm run typecheck` — exit 0.
- `npx vitest run --configLoader runner src/core/digest-contract.test.ts
  src/plugins/digest-plugin.test.ts src/plugins/scheduler-plugin.test.ts src/core/scheduler.test.ts
  src/core/bot.test.ts` — 5 files, 409 tests passed.
- `git diff --check` — exit 0.
- Focused tests only upstream; the pre-commit hook then ran the full suite serially for `3496dee`:
  **164 files, 3407 tests passed**. No other vitest run was active.

Earlier receipt (review follow-up 1): the commit hook ran the full suite (164 files, 3365 tests)
for `14394f9`; 164 files / 3331 tests for `59cde5c`.

## Checks (review follow-up, run in this worktree)

- `npm run typecheck` — exit 0.
- `npx vitest run --configLoader runner src/core/digest-contract.test.ts
  src/plugins/digest-plugin.test.ts src/plugins/scheduler-plugin.test.ts` — 3 files, 95 tests
  passed.
- `npx vitest run --configLoader runner src/core/bot.test.ts src/core/capabilities.test.ts
  src/core/scheduler.test.ts` — 3 files, 291 tests passed.
- `git diff --check` — exit 0.
- The pre-commit hook ran the full suite serially for this commit: **164 files, 3365 tests
  passed** — no other vitest run was active.

Earlier receipt: the commit hook ran the full suite (164 files, 3331 tests) for `59cde5c`.

## Environment note

This worktree had no `node_modules`; `npm ci` installed **production only** because the shell has
`NODE_ENV=production`. `npm ci --include=dev` was required for vitest/tsc. No lockfile change.
Disk at review start: 3.8 GiB free (no ENOSPC encountered).

## Boundaries honoured

No merge/rebase/push/PR, no live manifests/vault/settings/session/credentials/media/browser or
ledger access, no service restart, no schedule/queue mutation, no external sends or paid calls.
No file outside this worktree was read or written. `node_modules` is gitignored and untracked.
