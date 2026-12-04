# Readable draft review + bounded approval lifecycle — verification receipt (2026-12-04)

Branch: `handoff/pibot-47lc-review-delivery`, cut from `main` at `01c5c15`.
Scope: implementation + local verification only. No merge, rebase, push, restart,
deployment, live Telegram send, original-draft resend, publication, queue reset,
account/protocol access expansion, or schedule/agent-prompt mutation. Synthetic
drafts and mocked transports only. No private runtime, session, cascade or Telegram
message was read.

This receipt covers three passes on the same branch:
- **Pass 1** (commit `670be6f`): the draft-review host contract and route.
- **Pass 2** (commit `827e0f6`): repairs for six independent audit findings against `670be6f`.
- **Pass 3** (this pass): one confirmed follow-up integration defect — the task-owner ask
  contract hash omitted the normalized text-option policy (see "Pass 3" below). The first
  attempt added the policy unconditionally and shifted every legacy default-policy key
  (P2, caught in review and fixed here); the fix is now conditional so old records replay.

## Finding and boundary

`pibot-47lc` (epic) / `pibot-cida` (parent reliability). Dec 3, 21:47–22:48 CET: the
owner was asked to give a verdict / publication consent for a draft while the review
content was not readable ("I do not see the text", "buttons unreadable"), and consent
was re-requested through the evening.

The precise boundary: there was **no host contract for "review this exact draft
revision"**. `ask_user` is a generic structured question — it will faithfully render
any text/options a model passes, but nothing verified that the owner had a readable
review copy, bound the approval to a draft revision, or stopped an unchanged review
from being re-asked. The failure is therefore real at the platform level, but it is
**not** a media/widget defect: the safe plain-text + inline-button surface is
sufficient, and the previously-shipped reported "Media unsupported" behaviour is
**not** established as this root cause. This receipt claims the draft-review contract
only — not that the natural incident is solved end to end (activation is separate).

## Status per requirement

| # | Requirement | Status | Where |
|---|---|---|---|
| 1 | Deterministic repro + real host/plugin integration point | implemented | `src/core/draft-review.ts`, `src/plugins/draft-review-plugin.ts`, capability registry |
| 2 | Complete readable body + concise controls; supplementary url only; no unverifiable reference | implemented | `buildDraftPresentation`, `renderDraftReviewText` |
| 3 | One pending approval per agent+chat+action+revision; unchanged reuses/joins; changed revision invalidates; timeout ≠ consent, no auto-rearm; free-text preserved | implemented | `draftReviewDigest`, `draftReviewQuestionKey`, `QuestionBus.join`, `classifyDraftVerdict` |
| 4 | Missing/unreadable draft suspends verdicts; one bounded corrected re-presentation; explicit structural repair (no NLP) | implemented | `corrected` generation-0/1 gate in the plugin + `wasAsked` bound |
| 5 | Preserve authorization/isolation/restart/replacement/voice boundaries; stale ids labelled by protocol | implemented | shared `QuestionBus`/`QuestionStore`; full suite |

## The six audit findings (pass 2)

Each finding: red-before reproduction, structural fix, regression test through the real
host path. Commit: `HEAD` (see the commit message).

### P1 (1) — Negative text becomes approved

`QuestionBus.answerViaText` matched option prefixes (`questions.ts`), and
`classifyDraftVerdict` treated the normalized Publish/index-0 result as approved
regardless of `via:"text"`. So `'Publish? No, do not publish this draft.'` became
approval and replayed as such.

Fix (structural, two layers):
- `QuestionSpec.textOptionMatch` — when `false`, a typed reply NEVER selects an option
  (no numeric index, no name/prefix match); the raw text is recorded as free text.
  Ordinary clarifying questions keep the default conveniences.
- `classifyDraftVerdict` returns `feedback` for any `via:"text"` answer, even one whose
  `choice` equals the approving label, so approval can never arise from prose.
- The draft plugin sets `textOptionMatch:false` and approval is only the explicit
  button tap (or a poll vote the contract allows).

Test: `draft-review-plugin.test.ts` "never approves from negative prose…" (real plugin
→ real QuestionBus/Store); `draft-review.test.ts` "never treats a typed answer as a
verdict…"; `questions.test.ts` "records a typed reply as free text…" + "still maps a
numeric/name reply for ordinary questions".

### P1 (2) — Reference-only review hashes the locator, not the content

The old contract hashed a mutable URL/message locator, so the same locator could carry
different content while keeping `contentKey`/`questionKey`, and a durable replay could
return an old approval without a new presentation.

Fix (narrower, safe): the review copy is now MANDATORY **complete draft text** in
`body`, whose hash is the content identity. A reference is supplementary only; a
reference WITHOUT a body is refused, and together with (3)+(accessibility) only an
http(s) url is accepted as supplementary provenance — a host-local file path or a chat
message id is refused because neither is openable/provable-immutable from the chat.
No arbitrary link is fetched and no read permission is widened.

Test: `draft-review.test.ts` "refuses to ask for a verdict when no readable body exists",
"fails honestly when only a reference…", "binds the revision to the readable body, so a
changed body behind the same url is a new revision".

### P1 (3) — Hidden tail behind host-local file

The old builder accepted `body(3001)+local file`, truncated the tail, and permitted a
verdict although the host-local path is not owner-openable.

Fix: an over-long body is REFUSED (never truncated) and a reference does NOT rescue it;
a local file path is refused outright. No essential text is ever hidden behind a
non-openable reference.

Test: `draft-review.test.ts` "refuses an over-long body instead of truncating or hiding
the tail behind a reference"; "rejects a local file path as the only review copy";
"refuses a local file path even alongside a readable body".

### P2 (4) — Complete presentation can exceed the Telegram budget

`revision`/`reference` strings were unbounded; an accepted body could render past
4000 chars, where the transport truncates and essential review text is lost.

Fix: `DRAFT_TEXT_BUDGET` (4000) is checked against the WHOLE `renderDraftReviewText`
output (heading + action + revision + reference + downgrade note + full body +
instruction), using the longer `corrected` instruction. Field bounds
(`DRAFT_REVISION_MAX` 80, `DRAFT_REFERENCE_VALUE_MAX` 300, `DRAFT_REFERENCE_CHAT_MAX`
80) plus `DRAFT_BODY_LIMIT` 3500 are set so a within-range body can still push the whole
message over budget — the total check is a real, reachable gate, not dead code. Over-
budget is refused before asking; nothing is clipped.

Test: `draft-review.test.ts` "refuses a review whose total rendered message would exceed
the Telegram budget" (proves the total check, not the body limit, is the gate) and
"measures the budget in characters on unicode and keeps a whole reference URL intact".

### P2 (5) — Background-task corrected path can't find the unreadable answer

`runLedgerTask`'s `answerFor` read the RAW draft key, but `taskOwnerAsk` re-scopes the
key to `task:<id>:owner:<chat>:caller:<key>:<contractHash>`. So a plugin holding only
its own raw key recorded `unreadable`, then `corrected:true` reported `not-a-repair`.

Fix: `QuestionBus.answerForWithin` / `wasAskedWithin` translate a caller key through the
SAME task namespace; `runLedgerTask` attaches those scoped readers. `wasAsked` (added on
the ask hook + `OwnerAsk`) bounds the correction to ONE presentation even when the
corrected verdict never arrived. A resumed identical repaired request replays its
recorded approval instead of re-presenting or erroring. The raw global read is
deliberately NOT a fallback. The task contract, decision persistence, original invoking
chat and the "spoken styler is last" invariant are untouched.

Test: `bot.test.ts` "records unreadable, then allows the bounded correction and replays a
resumed repair" — drives the ACTUAL registered `draft_review` tool through the hook that
`runLedgerTask` attaches, with the real QuestionBus/QuestionStore (mocked transport). This
test is red-before: reverting the scoped reader yields zero corrected re-presentations.

### P2 (6) — Pending keyed join ignores scope/contract

`ask()`'s keyed branch joined/replayed on the raw key alone, so a caller-key collision
across agent/chat scopes (or a changed approval option) could join one prompt and one
answer could resolve both.

Fix: `sameQuestionContract` (exact text, options, kind, approveOption, textOptionMatch)
plus agent + canonical-chat scoping gate both the replay (`findScopedPrior`) and the
join. In-memory (no store) matching applies the same scope+contract test. A colliding
key from another scope or with a changed contract asks fresh (fail closed); same
scope + same contract still joins one presentation. Covers store and in-memory modes,
restored pending, changed approval option.

Test: `questions.test.ts` "does NOT join a same-keyed question from a different scope…",
"never replays another scope's answer for a colliding key (durable store)",
"does not join or replay when the approval contract changed under the same key". Both
scope scenarios are red-before: reverting to raw-key matching crosses scopes.

## Pass 3 — task-owner ask contract hash omitted the text-option policy (P2)

Confirmed against `827e0f6` by review, and independently reproduced here before fixing.

**Defect.** `taskOwnerAsk` (`src/core/bot.ts`) computed its replay-identity
`contractHash` from `text`, `options`, `kind` and `approveOption` only, while
`QuestionBus.sameQuestionContract` also compares the normalized `textOptionMatch`
policy. Two asks with the SAME caller key / text / options / approving option but a
different typed-text policy therefore produced the SAME wrapped `questionKey`, even
though the bus correctly treated the second as a fresh question (and assigned it a new
`qid`). Because the ledger keys decisions by `questionKey` ("first decision per logical
question wins", `task-ledger.ts`), the second question's answer either collapsed onto
the first decision or made `qidFor(questionKey)` resolve to the first record's `qid`
(`QuestionStore.findByKey` returns the insertion-first match) — so a new approval could
be recorded citing the earlier question (or silently dropped as a duplicate).

This is the general task-owner API boundary (`taskOwnerAsk`), not a draft-approval leak:
the draft-review plugin always sets `textOptionMatch:false`, so the plugin's own path
never hit it. It is still a real scoped-identity defect for any task caller that varies
the policy under one caller key.

**Fix (P2 follow-up: conditional inclusion).** The first attempt added the normalized
policy unconditionally (`textOptionMatch: spec.textOptionMatch !== false`), which shifted
the hash for EVERY legacy default-policy task key — an unchanged recorded `Cancel` then
produced a second prompt (2 asks instead of 1). That is the P2 defect the review flagged.
The corrected fix includes the policy ONLY for the non-default `false` policy:

```ts
…(spec.textOptionMatch === false ? { textOptionMatch: false } : {}),
```

Every record written before the field existed (and every default / explicit-`true` ask)
keeps the exact pre-existing identity and still replays; a tap-only `false` policy stays a
distinct key and `qid`. `sameQuestionContract` already treats default/`true` as equivalent
and `false` as distinct, so the hash now matches its semantics on both edges.
`answerForWithin`/`wasAskedWithin` compatibility is preserved: the scoped needle ends at
`...:caller:<key>:`, and the plugin's constant `false` policy keeps its hash stable; a
caller that mixes policies under one key becomes an ambiguous (≥2) prefix and those
readers fail closed, unchanged from before.

**Reproduction / regression.** Four real-path tests in `src/core/bot.test.ts`, all driving
`taskOwnerAsk` → real `QuestionBus`/`QuestionStore` → real `TaskLedger` with a mocked
transport:
- "binds replay identity to the normalized text-option policy and cites the matching qid":
  opens default then `false` under one caller key, records two distinct `questionKey`s and
  proves each approval cites its own `qid`; default/`true` replay without a ping.
- "replays a settled LEGACY default-policy record without a fresh prompt and cites its
  qid": seeds the ACTUAL old-format `questions.json` key (hash of text/options/kind/
  approveOption only) and asserts default + explicit `true` replay it with **0** pushes and
  the legacy `qid`.
- "joins a pending LEGACY default-policy record instead of re-presenting it": seeds an
  old-format PENDING record and asserts the ask joins it (0 pushes) and the tap settles it.
- "treats an explicit textOptionMatch:false as a NEW contract, key and qid (legacy settled
  record reused)": seeds the old-format settled record and proves `false` asks fresh with
  a different `questionKey`/`qid`.

Red-before: with the unconditional hash restored, the two LEGACY default-policy tests fail
(the settled one re-asks and returns a timeout instead of `Cancel`; the pending one pushes
a second card, `1` instead of `0`); green-after with the conditional hash.

### Accessibility addendum (folded into 2/3)

Labelling a chat message `message(bot_api) chat=other-private-chat id=372` is not an
openable link/readable readback, so namespace labels alone do not prove readability.
Reference-only support is therefore not retained merely because the labels validate:
message and file references are refused as the review copy; only a full text body is
reviewable, with an http(s) url as supplementary provenance.

## Deterministic reproduction (red-before / green-after)

Every finding above was reproduced red before the fix and green after:
- (1) reverting the `textOptionMatch`/`via:text` guard makes "Publish? No…" return
  `approved`;
- (5) reverting the scoped reader makes the corrected path push zero re-presentations;
- (6) reverting to raw-key matching joins/replays across scopes (0 vs 1 pending, 1 vs 2
  pushes);
- (2)/(3)/(4) are asserted directly in `draft-review.test.ts` against the old vs new
  `buildDraftPresentation` behaviour.

The review route is exercised through the real `CAPABILITY_REGISTRY` →
`resolveCapabilities` → `QuestionBus` → `QuestionStore` chain with a mocked transport.

## Tests added / updated

- `src/core/draft-review.test.ts` (23): refuse-before-verdict (no body; reference only);
  readable plain copy + fixed controls; rich→plain downgrade; over-long body refused
  (reference does NOT rescue); supplementary url accepted; total-budget gate reachable;
  unicode budget + whole-link integrity; message reference refused as review copy;
  file-path-only and file+body refused; absolute/regular/non-symlink files; http(s) URLs;
  over-long reference/chat refused; same contentKey across corrected re-presentation;
  changed body behind same url = new revision; agent/chat isolation; g0/g1 keys; only the
  exact approving option (button/poll) authorizes; typed answers never a verdict; timeout/
  superseded/spoken/noanswer.
- `src/plugins/draft-review-plugin.test.ts` (16): opt-in registration; honest refusal
  (no body; reference only); readable plain text + inline buttons approve only on
  `Publish`; free-text yes is feedback; negative prose is NOT approval (real path); bare
  numeric reply is not approval; unreadable suspends and permits exactly ONE corrected
  re-presentation then replays; corrected refused when never unreadable; unchanged review
  reuses one lifecycle; changed draft = new lifecycle; restart re-attach (no re-push);
  durable approval replay without re-presentation; timeout = no consent, no auto re-ask;
  agent/chat isolation.
- `src/core/questions.test.ts` (20): keyed join (unchanged); cross-scope no-join;
  durable-store cross-scope no-replay; changed-contract no-join; `textOptionMatch:false`
  free text; ordinary numeric/name mapping unchanged.
- `src/core/capabilities.test.ts` (+1 updated): `draft-review` opt-in, `ask`-gated, prompt
  carries complete-body / not-consent / typed-reply / corrected-once contract.
- `src/core/bot.test.ts` (+5): finding-5 real-hook integration through `runLedgerTask`;
  Pass-3 `taskOwnerAsk`→real `QuestionBus`/`QuestionStore`/ledger tests for distinct
  keys/qids under a changed `textOptionMatch`, plus three seeded old-format-JSON regressions
  (settled replay, pending join, `false` fresh contract) — all red-before under the
  unconditional hash, green-after under the conditional one.

All prior positive cases are kept; the suite is at 3747 tests (Pass-3 adds four).

## Checks run

```
$ npm run typecheck          # exit 0 (tsc --noEmit)
$ npm test                   # 175 files, 3747 tests passed
$ git diff --check           # exit 0 (no whitespace errors)
```

Isolated dependencies were installed from the existing `package-lock.json`
(`npm ci --include=dev`); no package or lockfile change. The shared source-checkout
`node_modules` was not touched or symlinked.

## Residual risks / not claimed

- **No live Telegram send, no deployment, no restart, no activation.** The capability is
  opt-in and no agent manifest/prompt was edited. Enabling it for an agent and a live
  round-trip are separate authorizations.
- **The natural incident is not claimed solved.** This proves the contract and the host
  route; whether a given agent's live workflow calls `draft_review` (rather than a generic
  `ask_user`) is an activation/prompt decision outside this worktree.
- **The "Media unsupported"/document behaviour is not attributed.** The contract keeps the
  safe plain-text + inline-button surface; it does not prove or disprove any earlier
  rich-media transport path.
- **Reference contract is deliberately narrowed, not solved.** An immutable-content
  binding for an externally hosted artifact (e.g. a signed content-hash reference the host
  can verify without fetching) was NOT implemented; instead reference-only approval is
  refused. A caller that wants to review a large external artifact must paste the
  complete text (within the budget) — the exact needed caller contract for a verified
  reference remains an open design decision.
- **Publication is unchanged.** `draft_review` returns a verdict; it performs no publish
  and grants no publish permission. The existing publication boundary and `approveOption`
  semantics are reused, not widened.
- Approval derivation remains structural (the exact approving option via a tap/poll). It
  does not, and cannot, authenticate the human behind a tap — same boundary as all owner
  questions.
- **Pass-3 fix is scoped identity, not incident proof.** It corrects `taskOwnerAsk`'s
  key/qid identity so a changed `textOptionMatch` policy cannot share or mis-cite a
  decision, while leaving legacy/default/`true` records byte-identical so they replay. It
  does not change the draft-review plugin's behaviour (it is always `false`) and does not
  claim the natural incident solved. Behavior for two DIFFERENT caller contracts under one
  raw key remains "ask fresh / fail closed", now with the ledger citing the correct
  question.
