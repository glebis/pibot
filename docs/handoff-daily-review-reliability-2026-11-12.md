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

### Review extension — publishing scope (15 Nov, Morphicons)

New evidence: owner limited the Morphicons operation to Threads (581902/581903), a stale child
still reported both platforms approved/queued (581904), and a later X post went out (581908).
Platform state and submit timing are unverified; Winamp (581969) later explicitly authorized both.

Audit of the original ledgers found these real gaps, all fixed in this branch:

1. **No destination-set scope.** Identity was one platform/account, so "both platforms" was two
   unrelated rows and a newer Threads-only restriction could not revoke the pending X row.
   `recordApproval` now binds canonical source + exact content/media version + destination set
   with a monotonic `sequence`; a newer approval replaces the scope and revokes pending
   (`intent`) rows it no longer covers. Revocation is persisted and survives restart.
2. **No final-boundary recheck.** A `commitIntent` decision captured before a restriction could
   still submit. `beginSubmit(id, {contentVersion, mediaVersion, destination})` now reloads the
   live approval and version under the lock and returns false instead of clicking.
3. **Pre-restriction submits could be rewritten.** `recordApproval` only revokes rows that never
   left `intent`. A `submitting`/`unknown`/`published` row keeps its real state and is tagged
   `scopeSupersededBy`; its reason says it was submitted before the later restriction.
4. **Accepted/queued without evidence was unrepresentable.** `markAccepted(id, {kind, ref})`
   requires the platform acknowledgement receipt, stays `unknown` (not published), and never
   authorizes a second submit.
5. **Cross-process races.** A per-step external caller (one process per call) could lose an
   intent in a read-modify-write race. Each mutation now takes `<ledger>.lock` (0600, stale
   after 30 s), reloads committed state, then mutates; the in-process claim is unchanged.
6. **Fail-open durability.** A corrupt/unreadable ledger was silently replaced with an empty one
   (erasing the evidence that a submit may have happened). Loading now fails closed and never
   overwrites the unreadable file.
7. **Historical overwrite.** `recordHistorical` could replace a live intent/submit. It now
   refuses; only an explicitly unverified history row may be upgraded by a real receipt.
8. **Unbounded reconciliation.** Reconciliation is now durably bounded (default 5 attempts);
   exhaustion is a manual-review state, never a re-post.
9. **Approved version blocked by a revoked sibling.** An explicit approval for a new content
   version could not replace an old never-submitted sibling. Revoked/failed siblings no longer
   block an explicitly approved version; published/submitting/unknown siblings still do.

New targeted tests in `src/core/publication-ledger.test.ts` (29 total in the file) cover: stale
both-platform child vs newer Threads-only; revocation across restart; restriction between intent
and final submit; version/media/destination recheck; concurrent submitters in one process and
across separate instances; pre-restriction submission timing; published-before-restriction;
explicit later both-platform approval (re-authorizes once, never resurrects a published post);
accepted/queued receipt; fail-closed corrupt file; historical-overwrite refusal; bounded
reconcile. No browser/platform/Telegram call, post, deletion, login or real ledger access.

#### Exact integration contract for the external posting skill (not yet wired)

The skill must use one stable `file` path and perform these calls in order, per destination:

1. Owner approval → `recordApproval({ canonicalSource, contentVersion, mediaVersion?, destinations,
   approvalRef, note? })`. `canonicalSource` is the stable brief/decision id, `contentVersion`
   hashes the exact composer text, `mediaVersion` hashes the exact rendered media, and
   `destinations` is the exact approved platform/account set. A newer approval replaces the scope.
   This is a **trusted owner-decision boundary**: only the intake that observes the owner's
   authenticated message may call it. The ledger cannot authenticate its caller, so an executing
   child must never call `recordApproval` — a stale child recording a broader scope would itself
   supersede the owner's restriction. `approvalRef` must be the authenticated owner message id.
2. Before composing → `commitIntent({platform, account, canonicalSource, contentVersion,
   mediaVersion?}, {approvalRef, composerReadback})`. Proceed **only** on `action === "submit"`;
   on `suppress`/`review`, stop and report `reason`, never click.
3. Immediately before the click, after the composer readback → `beginSubmit(id,
   {contentVersion, mediaVersion, destination})`. Proceed **only** on `true`.
4. Click exactly once, then record: post id/url → `markPublished`; accepted/queued acknowledgement
   → `markAccepted`; timeout/ambiguous → `markUnconfirmed`. Never a second click, compensation
   delete, or changed-text retry.
5. A later visible post → `reconcile(id, {found, postId, url})` read-only within the bound.
   `found:false` never means "not sent".
6. On restart, a `submitting` row loads as `unknown`: reconcile, do not repost.
7. Historical posts → `recordHistorical` with a real receipt or explicit `verified:false`.

**Still not enforced:** the external skill does not call this contract yet, so the real Post path
can bypass it. No external skill, manifest, allowlist, or browser profile was opened or changed.
Activation and live verification remain the owner's call; this is source + local tests only.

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
| `npm test -- --configLoader runner` | 165 files, 3345 tests passed (16 Nov re-run) |
| `npm run typecheck` | passed (`tsc --noEmit`, no errors) |
| `git diff --check` | passed (no whitespace errors) |
| Targeted new suites | `publication-ledger.test.ts` — 29 passed; `media-geometry.test.ts` — 15 passed |
| Targeted affected suites | `task-ledger.test.ts`, `tasks-plugin.test.ts` — 98 passed; `bot.test.ts` — 236 passed |

Dependencies were installed only in this worktree from the existing lockfile
(`npm ci --include=dev --ignore-scripts --prefer-offline`); manifests/lockfile unchanged.

## Remaining blockers / not done
- B is not enforced until the external posting skill calls the guard at its Post boundary. The
  exact call order is in “Exact integration contract” above. This branch delivers source-level
  scope/version handling and local tests only; it does **not** change the external skill, live
  manifests, allowlists, browser profiles, or any real social ledger.
- C has no in-repo producer for the offending route; activation at the external uploader is
  pending, and the original media was not inspected, downloaded or transcoded.
- No production agent manifests, private runtime/vault/session files, credentials, real social
  ledgers, browser profiles, Telegram messages, schedules/queues or deployments were touched.
- No merge, push, PR or broad issue closure; pibot-cida stays open pending real-path activation.

## Review follow-up (15 Nov evidence) — disposition
- Bound approval to canonical operation, destination set/account and content/media version:
  **accepted and implemented** (`PublicationApproval` + `recordApproval`).
- Newer restrictions revoke old pending intents: **accepted and implemented**, including reset
  across restart; already-submitted rows are preserved, not rewritten.
- Final submit boundary rechecks version: **accepted and implemented** (`beginSubmit` recheck).
- Accepted/queued requires receipt; unknown is represented, never auto-reposted/deleted:
  **accepted and implemented** (`markAccepted`, durable `unknown`, bounded reconcile).
- Audit rather than trusting old green tests: **accepted**; found and fixed the nine gaps listed
  under “Review extension” (scope, boundary, pre-restriction timing, receipt, cross-process lock,
  fail-open corruption, historical overwrite, unbounded reconcile, revoked-sibling blocking).
- Real click remains an external private workflow: **accepted as a boundary, not a live fix**.
  No private skill was opened or modified; enforcement and live verification stay pending.

### Verification plan (owner/supervisor, after authorization)
1. Wire the external posting skill to the contract above against a dedicated test ledger file.
2. Replay the stale-both-platform/Threads-only scenario in dry-run: expect one X `suppress`, the
   Threads intent still submittable, and no second X submit after restart.
3. Replay a delayed-visibility timeout: expect `unknown`, read-only reconciliation, no second Post.
4. Confirm the ledger file is owner-only (0600) and the lock is released after each step.
5. Only then treat the live duplicate-publication incident as mitigated; record the actual
   platform post ids in the ledger rather than inferring them from profile history.
