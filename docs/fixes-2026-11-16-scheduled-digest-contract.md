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
- `scopeConfirmationRequired()` returns false for an already-authorized scope, but still true for
  a subject outside it (genuine external authorization prompts are preserved).
- `mergeRecorded()` keeps omitted subjects (scope cannot shrink by omission); an omitted
  `qualified` count inherits the recorded one while an explicit count — including `0` — is kept.
- `isDuplicateSummary()` suppresses only an identical, already-settled summary for the same
  occurrence and contract.

`DigestSearchState` gains `awaiting_owner` so owner-wait is not reported as research in progress.
The `digest` capability gains `digest_scope_check` and now accepts/persists the contract on both
`digest_verdict` and `digest_late_result`; a late call whose contract fingerprints differently is
refused (`contract-mismatch`) rather than allowed to re-scope.

## Checks (run in this worktree)

- `npm test -- --configLoader runner` — **164 files, 3331 tests passed** (the repo's commit hook
  ran the full suite; focused digest files below also pass standalone: 82 tests).
- `npm run typecheck` — exit 0.
- `git diff --check` — exit 0.
- Focused: `src/core/digest-contract.test.ts`, `src/core/digest-verdict.test.ts`,
  `src/plugins/digest-plugin.test.ts`, `src/core/capabilities.test.ts`.

## Environment note

This worktree had no `node_modules`; `npm ci` installed **production only** because the shell has
`NODE_ENV=production`. `npm ci --include=dev` was required for vitest/tsc. No lockfile change.
Disk at start: 6.7 GiB free.

## Integration gaps (not fixable from committed source)

1. **No caller passes a contract yet.** The digest verdict still receives subject states as
   *reported* by the agent; nothing in committed source derives `scope`/`exclusions`/`cutoffAt`
   from the schedule record (`src/core/types.ts Schedule`) or a research registry. The contract is
   a real production gate, but it must be fed by the digest/launch path to bind the live schedule.
2. **`awaiting_owner` is a new caller-side state.** Nothing in committed source emits it yet; the
   agent loop / task runner must mark owner-wait explicitly for the defect to be observable.
3. **The 30-minute timeout floor lives in an uncommitted checkout.** `src/core/task-timeout.ts`
   (clamp 30–480 min) and the `tasks-plugin.ts` import are dirty worktree work from another
   session and were **not** read, copied or recreated here. `task-ledger.ts` still clamps ≥1 min /
   ≤8 h independently. The timeout floor and this contract are separate concerns; both are needed.
4. **No live verification.** No deployment, restart, schedule change, queue mutation or real
   digest run was performed, so "a scheduled occurrence now preserves its scope end to end" is a
   source claim, not an observed one. Ticket `pibot-sfsv` must not be closed from local tests.

## Boundaries honoured

No merge/rebase/push/PR, no live manifests/vault/settings/session/credentials/media/browser or
ledger access, no service restart, no schedule/queue mutation, no external sends or paid calls.
No file outside this worktree was read or written. `node_modules` is gitignored and untracked.
