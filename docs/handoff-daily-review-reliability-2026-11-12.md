# Daily review reliability — implementation receipt (12 Nov 2026)

Branch: `handoff/pibot-dkpg-daily-review-reliability`
Preparation base: `main @60bbd7927f6918c918fa95207af6a0867136c577` (seven commits ahead of
origin/main; those widget/allowlist commits are baseline and were not modified).

This receipt separates what was already implemented, what changed here, what was tested locally,
and what is **not activated / not live-verified**.

## A — pibot-cida: research acceptance/non-execution must not become done

### Already implemented (preserved)
- `TaskRunResult`, `BlockedError`, `expectedContent`/`expectedArtifactPath`, destination/receipt
  and artifact gates, durable neutral owner decisions in `src/durable/task-ledger.ts`.
- `runLedgerTask`, `taskCommsHooks`, deadline/late-evidence reconciliation and route/task-scoped
  delegation in `src/core/bot.ts`.
- `delegated-delivery.ts` caller receipts (pibot-0xpf.8); no weakening or redo.
- Bounded own-agent `session_search` (pibot-4wq1/pibot-0xpf.8); not reimplemented.

### Changed here
- `src/durable/task-ledger.ts`
  - New `ExecutionReceipt` (`toolCalls`, `tools`, `evidence: "session_transcript"`).
  - New optional contract `executionRequired` on `LedgerTaskInput`; persisted `execution` on the
    ledger entry.
  - New `describeExecutionGap` gate: a declared execution task completes only with a host
    transcript receipt containing at least one real tool call. Acceptance/delegation prose and
    tool-less runs become `partial` with a precise reason. The gate is **structural** — it does
    not regex-match “NOT EXECUTED”; a genuine executed empty search still completes.
- `src/core/bot.ts`
  - Preflight: an `executionRequired` task whose session exposes no tools fails up front with a
    `BlockedError` naming the missing capability, instead of letting the model probe invented
    tool names.
  - `countTurnToolCalls` reads the task session transcript slice for **this attempt only**, so a
    previous turn/attempt cannot lend its tools to the current run.
  - Returns the execution receipt with the result for the ledger gate.
- `src/plugins/tasks-plugin.ts`
  - `start_task` accepts `executionRequired`; status/list show the host-observed execution count.

### Tests (new)
- `src/durable/task-ledger.test.ts` → “execution contract (bd pibot-cida)”:
  acceptance-only → partial; unexecuted research → partial; missing host receipt → partial;
  genuinely executed empty search → done with stored receipt; unset contract → done unchanged;
  later verified recovery stays `partial`, preserves the original error/execution history and
  sends no duplicate notice.
- `src/core/bot.test.ts` → “task execution receipt (bd pibot-cida)”: this-attempt tool counting,
  prior-turn tools excluded, tool-less lane blocked before the run.

## B — pibot-0xpf.9: social publication pre-submit intent and unknown state

### Changed here (opt-in source integration)
- New `src/core/publication-ledger.ts` (`PublicationLedger`):
  - Operation identity = platform + account + canonical source + content version; intent is
    written atomically (0600) **before** any external submit.
  - `commitIntent` → only `submit` may proceed; `beginSubmit` atomically moves intent →
    submitting, so concurrent/repeated approvals produce at most one submit.
  - Ambiguous submit/timeout → `unknown`; a process restart converts an interrupted `submitting`
    row to `unknown`, never a retry.
  - Only bounded, read-only `reconcile` is allowed from `unknown`; `found: false` stays `unknown`
    with an explicit note that missing profile visibility does not prove “not sent”.
  - Confirmed outcomes retain the platform post ID/URL; historical posts require a real receipt
    or are stored as explicitly unverified history.
  - Changed-text retries against the same canonical source are refused.
- New `src/core/publication-ledger.test.ts` covers delayed visibility, timeout after submit,
  restart, concurrent callers, repeated approval, confirmed/readback receipts, changed-text
  retry and truthful historical provenance. No network/browser/platform calls.

### Exact boundary and activation status — NOT ENFORCED YET
- There is no social publisher in this repository. The real submit path is the external posting
  skill driving `agent-browser --cdp 9240` (pinned entry in `src/plugins/exec-plugin.ts:434-438`);
  the Post click happens in that external skill, not in this source tree.
- Therefore this slice is a durable, opt-in guard, **not an enforced fix**: the posting skill must
  call `commitIntent`/`beginSubmit` before its Post click and record the outcome after it. Until
  then the submit path can still bypass the guard. No live manifest, allowlist, agent, or browser
  profile was changed. Activation stays pending owner authorization.

## C — pibot-0xpf.10: truthful video geometry and upload metadata

### Changed here (contract + probe; activation pending)
- New `src/core/media-geometry.ts`:
  - SAR/DAR-aware display geometry (coded 720×480 with SAR 32:27 → 853×480 ≈ 16:9) and reduced
    aspect-ratio labelling; flagged DAR contradiction.
  - `uploadMetadata` advertises display width/height and the probed duration, refusing
    1×1/0/placeholder probes.
  - Explicit `master` vs `preview`; `usableMasterGap` prevents a labelled preview from silently
    satisfying a usable-master contract.
  - `verifyAdvertisedMetadata` compares advertised dimensions/duration with an independent probe.
  - Read-only `probeVideoGeometry` uses the repo's `ffprobe` probe shape; local files only, no
    download, transcode, or re-send. Callers pass an existing bounded task/session/artifact path.
- New `src/core/media-geometry.test.ts` covers landscape, portrait and non-square-SAR (anamorphic)
  synthetic ffmpeg fixtures, independent probing, metadata agreement, preview/master separation
  and placeholder rejection. Fixtures are generated locally in a test temp dir and removed
  afterwards; the suite skips if ffmpeg/ffprobe is unavailable.

### Exact boundary and activation status — NOT LIVE
- The reported 1×1/0 advertisements came from a Telegram **user-account** upload route
  (`out=true`), not the host Bot API path. In this repo, ordinary non-image files go through
  `sendDocument` (no geometry fields) and native round notes through `sendVideoNote`; neither
  writes 1×1/0 placeholders.
- The offending producer/transcoder is therefore outside this worktree (external uploader/skill).
  This module is the truthful fixture/contract to adopt at that boundary; it is **not** an
  identified cause of the original distortion and not a live correction. Activation remains
  pending owner authorization.

## Checks run locally

| Check | Result |
| --- | --- |
| `npm test -- --configLoader runner` | 165 files, 3325 tests passed |
| `npm run typecheck` | passed (`tsc --noEmit`, no errors) |
| `git diff --check` | passed (no whitespace errors) |
| Targeted new suites | `publication-ledger.test.ts`, `media-geometry.test.ts` — 24 passed |
| Targeted affected suites | `task-ledger.test.ts`, `tasks-plugin.test.ts` — 98 passed; `bot.test.ts` — 236 passed |

Dependencies were installed only in this worktree from the existing lockfile
(`npm ci --include=dev --ignore-scripts --prefer-offline`); manifests/lockfile unchanged.

## Remaining blockers / not done
- B is not enforced until the external posting skill calls the guard at its Post boundary.
- C has no in-repo producer for the offending route; activation at the external uploader is
  pending, and the original media was not inspected, downloaded or transcoded.
- No production agent manifests, private runtime/vault/session files, credentials, real social
  ledgers, browser profiles, Telegram messages, schedules/queues or deployments were touched.
- No merge, push, PR or broad issue closure; pibot-cida stays open pending real-path activation.
