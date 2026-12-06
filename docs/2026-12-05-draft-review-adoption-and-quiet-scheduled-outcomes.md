# Natural draft-review adoption + scheduled quiet-on-no-change — verification (2026-12-05)

Branch: `handoff/pibot-93y3-natural-draft-review-and-quiet-scheduled-outcome`, cut from `main`.
Scope: implementation + local verification only. No merge, rebase, push, restart, deployment, live
Telegram send, publication, resend, schedule edit, or agent-manifest/prompt edit. Synthetic fixtures
and mocked transports only. No private runtime, session, cascade, question-store or Telegram message
was read. The provenance report was treated as reference only.

Two independent findings are covered, each under its existing authoritative issue. Neither closed
pibot-47lc nor the broad pibot-cida was reopened; no duplicate tasks were created.

## Task 1 — Natural editorial verdict adoption (pibot-cida, P1)

### What the evidence shows

On 5 Dec 2026 the bot put two questions to the owner in chat — only "…— вердикт?"
(message 585656) and later "publish post107?" (585664). (Attribution correction: these are
bot-to-owner questions, not owner requests.) Read-only canonical metadata recorded both as
`q_xh44vo` / `q_xz7bd1` `kind:question` (the latter `kind:approval`), **`questionKey:null` and
`textOptionMatch:null`** — i.e. they went through the generic `ask_user` route, not the
closed-47lc `draft_review` tool, even though the `draft-review` capability was enabled. That
proves a **natural-route adoption / tool-selection** gap. It does **not** prove the 47lc
implementation or its canaries failed, and it does **not** prove publication happened or was
withheld.

### Why no host-side classification fix is appropriate

There is no structured public host signal that says "this chat message is a verdict on that exact
draft revision." The only public levers are (a) the model's tool choice, driven by the capability
prompt and the tool description, and (b) the private editorial instructions an agent follows. The
existing `draft_review` route already carries the complete contract requested:
- complete readable body required (`buildDraftPresentation`, `DRAFT_BODY_LIMIT`/`DRAFT_TEXT_BUDGET`);
- content identity/revision binding (`draftReviewDigest` folds agent+chat+action+content hash;
  changed text is a new key, so an old approval never covers new text);
- callback-only verdicts (`textOptionMatch:false`, `classifyDraftVerdict` treats `via:"text"` as
  feedback, only the exact approving option via tap/poll authorizes);
- one bounded repair (`corrected:true`, generation 0/1, `wasAsked` bound);
- same-revision durable replay and changed-revision fresh approval (QuestionBus/QuestionStore join
  and scoped replay).

Therefore the narrow, in-bounds fix is **selection steering** in the public prompt and tool
description — not a broad publication-word regex (which the brief forbids and which would hijack
ordinary questions such as "JMIR … — в драфт?").

### Change

- `src/core/capabilities.ts` (draft-review prompt): a leading rule — use `draft_review` (not
  `ask_user`, not a plain-text question) for a verdict on one specific draft or whether to publish
  / send / post it, even when the message is terse ("…вердикт?", "publish post107?"); ordinary
  topic/option questions still use `ask_user`.
- `src/plugins/draft-review-plugin.ts` (registered tool description): the same selection rule, so
  the model sees it at tool-choice time, not only in the system prompt.

Nothing changed in the deterministic contract (body requirement, revision binding, callback-only
verdict, repair bound, replay) or in `ask_user`; the generic route is untouched.

### Tests

- `capabilities.test.ts`: the draft-review prompt carries the steering rule ("NOT ask_user",
  "verdict", "Ordinary topic or option questions still use ask_user").
- `draft-review-plugin.test.ts`: the ACTUAL registered `draft_review` tool description carries the
  steer ("not a generic ask_user question", "verdict", "publish post107"); plus a real `ask_user`
  non-regression test proving an ordinary topic question ("JMIR паническая атака — в драфт?") stays
  `kind:"question"` with no approval kind, no draft key and no typed-reply suppression, and its
  answer is returned as before.
- All existing draft-review lifecycle tests (complete body, unreadable→one repair, unchanged reuse,
  changed revision, restart re-attach/replay, typed-feedback safety) remain green.

These tests prove the public route and the steering text. They do **not** and cannot prove a live
model will choose the tool on the next natural occurrence — that is activation/live verification.

### Remaining dependency (not a code fix)

Whether a specific agent's natural editorial workflow actually calls `draft_review` is decided by
(a) that agent enabling the `draft-review` capability and (b) its private editorial instructions.
If the missing caller lives only in a private instruction set (outside this worktree), the minimal
proposed patch there would be one line, e.g.: *"When asked for a verdict on a post draft or whether
to publish one, call `draft_review` with the full current body and the concrete action — never a
generic `ask_user` question."* That file was **not** edited here (private runtime is out of bounds).

## Task 2 — Scheduled quiet-on-no-change (pibot-lv77, P2)

### What the evidence shows

On 5 Dec 09:20/21:20 CET the owner received "no new posts / closed silently" messages, though the
watcher job said to notify only on a new post. The current `core/bot.ts` `deliverFire` told every
task/subject work item to "push the outcome to this chat", while the host auto-delivers a turn's
final assistant text — a structural conflict. Because the model had to write text to "push the
outcome," a no-op could not stay silent without also tripping the "produced no model output" wedge
receipt. Broad string-based status suppression was explicitly rejected as the fix.

### Fix — a narrow, structured outcome contract

- **`src/core/scheduled-outcome.ts`** (new, pure): the outcome enum, `parseScheduledOutcome`
  (validates; a typo never becomes "unchanged"), `scheduledDeliveryDecision` (declaration-only
  suppression: `unchanged` mutes the auto final reply; changed/blocked/failed/decision deliver once,
  from the composed text or the declared note; no declaration = pre-existing behaviour), and
  `ScheduledOutcomeRegistry` (per agent+chat scope; a stale end cannot erase a newer turn; declares
  refuse outside a live turn).
- **`src/plugins/scheduled-outcome-plugin.ts`** (new): the host tool `scheduled_outcome`. Host-level
  (registered on every session, so a cached session carries it), refusing outside a scheduled turn.
- **`src/core/agent-manager.ts`**: exposes the shared `scheduledOutcomes` registry; registers the
  host extension on every session build; **names `scheduled_outcome` in the session tool allowlist**
  (verified empirically: an explicit allowlist otherwise filters extension tools out of the active
  set) without altering capability-resolved tools for agents.
- **`src/core/bot.ts`**: `deliverFire` opens the outcome scope only for task/subject work items,
  rewrites the directive to request a structured outcome (keeping the strong EXECUTE language),
  and reports whether one was declared. The `agent_end` delivery gate suppresses the auto final
  reply only for a declared `unchanged`, delivers a declared-but-textless change/blocked/failed/
  decision from its note once, and leaves undeclared turns untouched. `scheduledTurnReceipt` skips
  the wedge receipt for a declared turn (an explicit no-op is not a wedge). Reminders, explicit
  `wake:"notify"`, delegations and durable receipts are unchanged.

### Tests

- `src/core/scheduled-outcome.test.ts` (11): parse safety, the delivery-decision matrix (no-op
  internal; change delivered; note fallback; actionable-without-message keeps the receipt; no
  declaration = pre-existing), and registry scoping (agent+chat, outside-turn refusal, stale end).
- `src/core/bot.test.ts` (integrated, `deliverFire` → `agent_end`, driving the REAL registered tool):
  zero owner messages on a declared zero-change; exactly one useful message on a declared change;
  an actionable failure surfaced once from the note; an undeclared turn keeps delivering its text;
  the tool refuses outside a scheduled turn; reminders / `wake:"notify"` keep the compose wake.
  These are red-before (without the gate the `unchanged` composed text is delivered; the note-only
  failure defers to the wedge receipt) and green-after.
- `agent-manager-autocompact.test.ts` / `agent-manager-inventory.test.ts`: the host-level
  `scheduled-outcome` extension is wired into every session and `scheduled_outcome` is in the
  session allowlist / inventory.

### Preserved behaviour / non-regression

Reminders and `wake:"notify"` jobs keep the compose-a-message wake and receive no
`scheduled_outcome` directive. Task/subject execution, delegations, durable receipts, dedupe and
all other schedule behaviour are untouched. A turn that declares nothing behaves exactly as before,
so output is never silently swallowed. No schedules, breaker/queue state, or private data changed.

## Activation / live verification (NOT performed)

- No capability enabled, no agent manifest/prompt edited, no deployment/restart.
- Task 1: adoption on the next natural occurrence is not certified by unit tests; it requires a
  separately authorised natural review (or canary) observed with a draft-review questionKey tied to
  the exact body and a callback-only verdict.
- Task 2: the quiet watcher path is proven through integrated fixtures only; a live natural
  occurrence (or authorised canary) is still the final check.
- An independent Hermes calendar/cron finding is out of scope and excluded.

## Checks run

```
$ npm run typecheck          # exit 0 (tsc --noEmit)
$ npx vitest run             # 176 files, 3791 tests passed
$ git diff --check           # exit 0 (no whitespace errors)
```

Isolated dependencies were installed from the existing `package-lock.json`
(`npm ci --include=dev`); no package or lockfile change. The shared source-checkout `node_modules`
was not touched or symlinked.

## Follow-up round (pibot-93y3 review) — three scheduler audit findings

The original work above was reviewed and merged/activated separately. This round fixes three
audit findings in the scheduler path with executable reproductions. No merge, restart, push,
deploy, live send, publication, media resend, or private runtime/config change was performed.

- **Finding 1 (P1) — pre-lock scope corrupts concurrent turns.** `deliverFire` called
  `registry.begin` BEFORE `promptAgent` acquired the canonical serialized lane, so a queued
  watcher or an ordinary owner prompt could see/overwrite another occurrence's scope. Fix: the
  scope now opens INSIDE `promptScheduledTurn`, which runs under `canonicalTurns.run`; a new
  `beginAttempt` boundary isolates each cascade attempt so a failed attempt's declaration cannot
  mute the retry; `end` still runs in `finally` on throw/abort. Regressions in
  `bot.test.ts` ("finding 1a/1b/1c") — red on the pre-fix code (ordinary reply muted; A sees B;
  stale `unchanged` mutes the retry) and green after.
- **Finding 2 (P1) — textless actionable declaration dropped the failure.** `deliverFire`
  treated ANY declaration as a receipt skip, discarding `scheduledDeliveryDecision.skipReceipt`.
  Fix: the host records THIS attempt's terminal observation (readable text with media markers
  stripped, plus media presence) and `scheduledTurnNeedsReceipt` decides from that observation —
  never older session history. A declared actionable outcome with neither readable text nor a
  note (including a media-marker-only message) still reports the occurrence; a media-only
  UNDECLARED turn is not falsely flagged. Regressions for failed/blocked/changed/decision with no
  note/text, empty/malformed declarations, and a stale prior reply; red on the pre-fix code (the
  failure/note cases and the stale-history case), the malformed guard holds on both.
- **Finding 3 (P1) — delegated session wrote the parent's outcome.** `agent-manager.ts`
  registered the plugin with `${chat.transport}:${chat.chatId}` instead of the `chatKey` supplied
  to `getOrCreateSession`, so a delegated/pair session sharing a real transport+chat could declare
  into the canonical session's scope. Fix: register with `chatKey`, and bind `onSessionEvent` to
  the session's own `ck` too. New `agent-manager-scheduled.test.ts` drives the genuine
  `getOrCreateSession` build + the registered tool; red on the pre-fix registration.

Verification for this round (exact results in the handoff report):

```
$ npm run typecheck          # exit 0 (tsc --noEmit)
$ npx vitest run src/core/bot.test.ts src/core/scheduled-outcome.test.ts src/core/agent-manager-scheduled.test.ts  # 3 files, 287 tests passed
$ npx vitest run             # 177 files, 3853 tests passed
$ git diff --check           # exit 0 (no whitespace errors)
```

Activation: NOT performed. Live verification: NOT performed (requires a separately authorised
natural occurrence/canary). These tests do not prove natural draft-review adoption.

## Round 3 (pibot-93y3 review) — non-work wakes lost their missed-run receipt (pibot-lv77)

The three scheduler findings above passed independent verification at `f565996`; draft-review
routing was left untouched. This round fixes ONE remaining regression with two executable
reproductions.

- **Defect.** At `f565996` `deliverFire` called `scheduledTurnReceipt` only on the `workItem`
  branch; the `else` branch (reminder / explicit `wake:"notify"`) called `promptAgent` and
  returned. Before `f565996` (`ffe722d`) the receipt ran after ALL agent-delivered wakes. So a
  reminder or `wake:"notify"` turn that ended with no assistant output silently produced NOTHING —
  no message, no warning — even though the owner should be told the wake ran idle.
- **Reproduced (red at `f565996`).** A genuine fresh `agent_end` with no assistant output on a
  `delivery:"agent", kind:"task", wake:"notify"` job and on a `delivery:"agent",
  kind:"reminder", wake:"normal"` job each produced zero pushes; expected exactly one missing-output
  warning. The same happens with warm prior assistant history present, proving the receipt must
  judge THIS occurrence, not the session transcript.
- **Fix (narrow).** The non-work branch now runs through the same canonical serialized lane
  (`promptScheduledTurn`) with a NEW observation-only scope (`begin(..., { declarable: false })`)
  and then calls `scheduledTurnReceipt`. The scope records the terminal message so the receipt
  judges this occurrence, but `declare()` refuses a quiet outcome for a non-declarable scope, so a
  reminder/notify wake can never mute itself. Work-item scope, attempt reset, canonical
  serialization, delegation isolation, current-turn actionable fallback and note+media delivery are
  unchanged. No prose classifier, no deadlock/nested lane, no session-global history as evidence.
- **Non-regression guards (green both ways).** A reminder wake with a real current reply emits once
  with no extra warning; a thrown provider failure does not add a fabricated "produced no model
  output" notice; a successful work-item unchanged run still emits zero owner messages and a
  declared change/failure still surfaces once (existing fixtures). The queued-owner fixture is red
  on `f565996` (the reminder's warning is missing) and green after.

Verification for this round:

```
$ npx vitest run src/core/scheduled-outcome.test.ts src/core/bot.test.ts  # 2 files, 291 tests passed
$ npm run typecheck          # exit 0 (tsc --noEmit)
$ git diff --check           # exit 0 (no whitespace errors)
$ npm test                   # 177 files, 3879 tests passed
```

Activation: NOT performed. Live verification: NOT performed (requires a separately authorised
natural occurrence/canary). These tests do not prove natural draft-review adoption.
