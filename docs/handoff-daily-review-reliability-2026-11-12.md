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
5. A later visible post → bounded read-only reconciliation **claimed before the read**:
   `const claim = reserveReconcile(id)`; only if `claim` is defined, perform the GET and call
   `completeReconcile(claim, {found, postId, url})` (or use `reconcileReserved(id, readFn)`).
   `found:false` never means "not sent". `reconcileBudget(id)` is an advisory status view only and
   must not gate a read.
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
| `npm test -- --configLoader runner` | full suite 166 files / 3364 tests passed on the previous pass; this follow-up ran the focused suites below only (supervisor runs the full suite serially) |
| `npm run typecheck` | passed (`tsc --noEmit`, no errors) |
| `git diff --check` | passed (no whitespace errors) |
| Targeted new suites | `publication-ledger.test.ts` — 47 passed (incl. “atomic reconciliation reservation (dkpg P2)”); `publication-ledger-init.test.ts` — 8 passed; `media-geometry.test.ts` — 15 passed |
| Targeted affected suites | `task-ledger.test.ts`, `tasks-plugin.test.ts` — 98 passed; `bot.test.ts` — 236 passed |

The 8-test init suite spawns real `tsx` child processes (no network); it is the deterministic
interleaving/restart coverage for finding 1 and was confirmed to fail on the audited constructor.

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

## Second audit pass (current a43d596) — findings 1–5

All source changes and synthetic tests only. No private skill, manifest, allowlist, vault,
session, ledger, media or browser state was read or written; nothing was activated or live-verified.

### 1 (P1) — constructor load-without-lock then persist — **fixed**
Audited code: `constructor → loadStore(true)` (no lock) `→ persist()`. A process that started late
could read an older snapshot and immediately write it back over a newer committed approval.
Now `initialize()` is a transaction under the SAME cross-process lock as approve/submit: it
re-reads committed state, recovers an interrupted `submitting` row to `unknown`, and persists
**only when that recovery actually changed something**. With nothing to recover it never writes.
- `src/core/publication-ledger.ts`: new `initialize()`, `withLock(..., {recover: true})`,
  `loadStore` now returns whether recovery applied (`recoveredOnLoad`).
- `src/core/publication-ledger-init.test.ts` (new, 8 tests, real subprocess fixtures via
  `src/core/fixtures/publication-init.ts`): init writes nothing without recovery; a cooperating
  commit cannot land inside the init transaction (lock serialization); a late-starting real
  process keeps a newer approval; recovery defers to a live lock holder; restart keeps an
  interrupted submit `unknown` and never re-submits.
- Determinism: 6 of the 8 fail against the audited constructor (verified by temporarily restoring
  `loadStore(true)+persist()`), including the interleaving case.

### 2 (P1) — `commitIntent` first-sibling scan — **fixed**
Audited code used `records.find(...)` over one sibling, so a revoked v1 sibling hid a published
v2 and an approved v3 could submit on top of a real post; reusing a revoked v1 also bypassed it.
Now `findSiblingConflict` scans **every** sibling for the same platform/account/canonical source
and is applied to fresh intents, reused `intent` rows, re-authorized `revoked` rows and the
`beginSubmit` final boundary. `published`/`submitting`/`unknown` always block. `revoked`/`failed`
siblings (which never reached the platform as posts) are only replaceable with an explicit live
approval, preserving the pre-existing changed-text guarantee.
- Tests in `src/core/publication-ledger.test.ts`: “an approved v3 cannot submit when a revoked v1
  hides a published v2 sibling”, “reusing a revoked v1 after v2 published is refused”, “refuses
  the final submit when a sibling was published after this intent was captured”, plus preserved
  no-approval changed-text and failed-sibling guards. The first three fail against the audited
  `find` logic.

### 3 (P2) — empty destinations rejected cancel-all — **fixed**
`destinations: []` is now an explicit, durable owner revocation of EVERY destination for the
canonical source (`revokedAll`). It revokes every pending `intent`, refuses later
`commitIntent`/`beginSubmit` for old versions, survives restart, and never rewrites an
already-submitted `submitting`/`unknown`/`published` row (which keeps `scopeSupersededBy` and its
real receipt). A later explicit non-empty approval can re-authorize.
- Tests: “revokes every pending destination, persists, and refuses old-version attempts”,
  “retains evidence of an already-submitted destination instead of pretending it was cancelled”,
  “a later explicit approval can still re-authorize after a cancel-all”. All three fail against
  the audited `throw` on empty destinations.

### 4 (P2) — reconciliation bound only changed the error — **fixed again after re-audit**
First pass moved the budget check before the counter inside `reconcile`, but `reconcileBudget` was
still only a read-only peek: two instances with `maxAttempts: 1` both saw `allowed: true`, both
ran the external read, and each then counted one attempt (last writer wins), so two reads happened.

Now the attempt is claimed atomically BEFORE any read:
- `reserveReconcile(id, {maxAttempts?})` runs under the cross-process lock, re-reads committed
  state, checks the durable budget, increments `reconcileAttempts`, appends a random
  `reconcileReservations` token, and persists — then returns `undefined` if the record is missing,
  not `unknown`, or out of budget. The last allowed attempt flips `reconcileExhausted` at
  reservation time.
- `completeReconcile(reservation, observed)` refuses (returns `undefined`) unless that exact token
  is outstanding, so a caller cannot read first and count afterwards. `found:true` requires the
  observed id/url; `found:false` stays `unknown`.
- `reconcileReserved(id, readFn)` is the callback-gated wrapper; if `readFn` throws, the attempt
  stays consumed (a failed/crashed read is never silently re-armed).
- A reservation left by a crash is inert: the attempt stays spent, `exhausted` persists across
  restart, and no later `reserveReconcile` re-arms it. Bounded read-only reconciliation still never
  authorizes a submit.
- `reconcileBudget` remains as an advisory status view only; the receipt's adapter contract now
  requires `reserveReconcile` before the GET.
- Tests in `src/core/publication-ledger.test.ts` (describe “atomic reconciliation reservation
  (dkpg P2)”): two instances with max 1 → exactly one read callback; concurrent callers in one
  process → one read; crash after reservation consumes the attempt and survives restart; a reader
  that throws consumes the attempt; restart preserves the reserved attempt/exhaustion; absent or
  non-`unknown` operations and forged tokens are refused; explicit revocation blocks reconciliation
  while a superseded in-flight `unknown` still reads read-only and cannot submit. The two earlier
  bounded-reconciliation fixtures still pass, now through the reserve→complete path.

### 5 — exact external Post click — **rejected as an in-repo enforcement point; boundary documented**
There is no social publisher in this repository. The real Post click is produced by the external
`browser-mate`/posting skill driving `agent-browser --cdp 9240`. The only in-repo control is
`DEFAULT_EXEC_ALLOWLIST` in `src/plugins/exec-plugin.ts`, and its posting-loop table deliberately
permits `click`, `dblclick`, `press`, `fill`, `type` and `keyboard` (see
`src/plugins/exec-plugin.test.ts`, `click @e5` / `press Enter` are valid posting steps). No argv
shape distinguishes “click Post” from “click into the composer”, so a repo-only guard here would
either break the legitimately allowed loop or be trivially bypassed — a pretend enforcement point.
I therefore left the pinned route and allowlist untouched and recorded the exact boundary instead
(module header + this receipt). Enforcement requires the external skill to call
`commitIntent`/`beginSubmit` before its Post click; that skill is outside this worktree and was
neither opened nor modified.

### Compatibility / integration notes (worktree-local only)
- The shared checkout's `bot.ts`, `bot.test.ts` and `tasks-plugin.ts` moved since the original
  snapshot; I did not read, compare or reconcile them, and this branch changes none of them in this
  pass. All work here is confined to `publication-ledger.ts`, its two test files and one fixture.
- `PublicationApproval` gained optional `revokedAll`; `PublicationRecord` gained optional
  `reconcileExhausted` and `reconcileReservations`; `PublicationLedgerInput.destinations` now
  accepts `[]`. All existing callers pass a non-empty list, so no other module is affected.
- Reconciliation API changed: the old `reconcile(id, observed)` (read first, count afterwards) is
  replaced by `reserveReconcile` → external GET → `completeReconcile`, plus the callback wrapper
  `reconcileReserved`. A completion without an outstanding reservation is refused.
  `reconcileBudget` is now advisory only and must not gate a read. There are no other in-repo
  callers, so nothing else needs updating.

### Verification plan (owner/supervisor, after authorization)
1. Wire the external posting skill to the contract above against a dedicated test ledger file.
2. Replay the stale-both-platform/Threads-only scenario in dry-run: expect one X `suppress`, the
   Threads intent still submittable, and no second X submit after restart.
3. Replay a delayed-visibility timeout: expect `unknown`, read-only reconciliation, no second Post.
4. Confirm the ledger file is owner-only (0600) and the lock is released after each step.
5. Only then treat the live duplicate-publication incident as mitigated; record the actual
   platform post ids in the ledger rather than inferring them from profile history.
6. Confirm the skill calls `reserveReconcile(id)` before each read-only GET, performs the GET only
   when a claim is returned, and records the result with `completeReconcile` (finding 4). It uses
   `destinations: []` for a cancel-all decision rather than deleting the ledger (finding 3).
