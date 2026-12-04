# Readable draft review + bounded approval lifecycle — verification receipt (2026-12-04)

Branch: `handoff/pibot-47lc-review-delivery`, cut from `main` at `01c5c15`.
Scope: implementation + local verification only. No merge, rebase, push, restart,
deployment, live Telegram send, original-draft resend, publication, queue reset,
account/protocol access expansion, or schedule/agent-prompt mutation. Synthetic
drafts and mocked transports only. No private runtime, session, cascade or Telegram
message was read.

## Finding and boundary

`pibot-47lc` (epic) / `pibot-cida` (parent reliability). Dec 3, 21:47–22:48 CET: the
owner was asked to give a verdict / publication consent for a draft while the review
content was not readable ("I do not see the text", "buttons unreadable"), and consent
was re-requested through the evening.

The precise boundary: there was **no host contract for "review this exact draft
revision"**. `ask_user` is a generic structured question — it will faithfully render
any text/options a model passes, but nothing verified that the owner had a readable
review copy, bound the approval to a draft revision, or stopped an unchanged review
from being re-asked. The failure is therefore real at the platform level (an approval
can be asked without the content, and can be re-asked indefinitely), but it is **not**
a media/widget defect: the safe plain-text + inline-button surface is sufficient, and
the previously-shipped reported "Media unsupported" / document behaviour is **not**
established as this root cause. This receipt claims the draft-review contract only —
not that the natural incident is solved end to end (activation is separate).

## Status per requirement

| # | Requirement | Status | Where |
|---|---|---|---|
| 1 | Deterministic repro + real host/plugin integration point | implemented | `src/core/draft-review.ts`, `src/plugins/draft-review-plugin.ts`, capability registry |
| 2 | Readable bounded body / accessible reference + concise controls; protocol-labelled refs; safe plain+buttons | implemented | `buildDraftPresentation`, `validateDraftReference`, `renderDraftReviewText` |
| 3 | One pending approval per agent+chat+action+revision; unchanged reuses/joins; changed revision invalidates; timeout ≠ consent, no auto-rearm; free-text preserved | implemented | `draftReviewDigest`, `draftReviewQuestionKey`, `QuestionBus.join`, `classifyDraftVerdict` |
| 4 | Missing/unreadable draft suspends verdicts; one bounded corrected re-presentation; explicit structural repair (no NLP) | implemented | `corrected` generation-0/1 gate in the plugin |
| 5 | Preserve authorization/isolation/restart/replacement/voice boundaries; stale ids labelled by protocol | implemented | shared `QuestionBus`/`QuestionStore`; full suite |

## What changed

### New host contract — `src/core/draft-review.ts` (pure)
- `buildDraftPresentation(request)` fails honestly (`ok:false`) **before any verdict is
  asked** when there is no readable review copy: it requires the action, and either the
  draft text body or an openable reference. A local absolute file path **alone** is
  rejected as a review copy (a path is not readable content); a body longer than
  `DRAFT_BODY_LIMIT` (3000) requires an openable reference so essential text is not
  silently dropped. A requested `format:"rich"` is downgraded to the readable plain
  surface (`downgradedRichFormat`), so richer media is never sent automatically.
- `validateDraftReference`: `file` must be absolute/regular/non-symlink (metadata only —
  no contents read); `url` must be http/https; `message` **must** carry a protocol
  (`bot_api`/`mtproto`) and a chat, and is labelled `message(<protocol>) chat=… id=…`.
  A raw message number such as `372` is refused — it proves neither visibility nor
  namespace (the 372/377 vs user-account 585xxx mismatch in the incident).
- `draftReviewDigest(agentId, chatKey, action, contentKey)` and
  `draftReviewQuestionKey(digest, generation)` give the lifecycle identity; only
  generation 0 and generation 1 exist (initial + one bounded correction).
- `classifyDraftVerdict`: `approved` only for the exact approving option; a yes-like
  free-text reply is `feedback`, not consent; timeout/superseded/spoken are non-consent.

### Callable route — `src/plugins/draft-review-plugin.ts` + `capabilities.ts`
- New opt-in capability `draft-review` (`defaultEnabled:false`, tool `draft_review`),
  registered in `CAPABILITY_REGISTRY`, available only when `ctx.ask` exists. It is the
  actual host route — wired through `CapabilityContext`, not a standalone library.
- `draft_review({ action, body?, reference?, revision?, format?, corrected? })` builds
  the presentation, computes the revision-bound `questionKey`, hands the message to the
  existing `QuestionBus` (durable `QuestionStore`) with the fixed option set
  `[Publish, Request changes, Can't see the draft, Cancel]` and
  `kind:"approval"`, `approveOption:"Publish"`, `poll:false`.
- Corrected re-presentation (`corrected:true`) is allowed **only** when generation-0 of
  the same revision was durably answered `unreadable` **and** generation-1 has not been
  presented yet; otherwise it is refused (`not-a-repair`). No correction loop.

### Shared question lifecycle — `src/core/questions.ts`
- `PendingQuestion.resolve` became `resolvers: Array<…>`, and a keyed re-ask now
  **joins** a live question (`join`) instead of replacing it. `finish`/`expire`/`cancel`
  resolve every joined waiter once. In-memory buses (no store) also join by tracking
  `questionKey` on the pending entry. This is the change that makes an unchanged review
  reuse one lifecycle with no second ping, across a restart (journal-backed) and in the
  same process. The existing one-pending-per-chat replacement for **unkeyed** questions
  and the ordinary question/voice flows are unchanged (full suite green).
- `answerFor` rides **on the `ask` hook** (`OwnerAsk` in `capabilities.ts`) rather than
  as a new positional `getOrCreateSession` argument, so the "spoken styler is last"
  invariant the voice tests rely on is untouched. `agent-manager` threads it into
  `CapabilityContext`; bot/`sessionFor`, task and delegated sessions attach it.

Approval, dedup and restart persistence are the **existing** `QuestionStore` +
`questionKey` + `approveOption` machinery — no second approval store was created.

## Deterministic reproduction (red-before / green-after)

The failing behaviour is reproduced at the host route: calling the review for a draft
with no readable body/reference. Before this change no such route existed, so the
incident shape (a verdict asked with nothing to read) had no guard. Test
`fails honestly before asking a verdict when there is no readable draft` asserts the
tool returns `Draft review not started: …` and pushes **zero** messages. Every other
test below exercises the real `CAPABILITY_REGISTRY` → `resolveCapabilities` →
`QuestionBus` → `QuestionStore` path with a mocked transport.

## Tests added

- `src/core/draft-review.test.ts` (18): refuse-before-verdict; explicit action; readable
  plain copy + fixed controls; rich→plain downgrade; over-long body requires a reference;
  message refs protocol/chat-labelled and bare id rejected; file-path-only rejected;
  absolute/regular/non-symlink files; http(s) URLs; same content key across a corrected
  re-presentation; changed text = different revision; agent/chat isolation; g0/g1 keys;
  only the exact approving option authorizes; timeout/superseded/spoken/noanswer.
- `src/plugins/draft-review-plugin.test.ts` (11): opt-in registration via the real
  registry and `ask`-gated availability; honest refusal with no push; readable plain text
  + inline buttons approve only on `Publish`; free-text "yes" is feedback; unreadable
  suspends and permits exactly ONE corrected re-presentation then refuses a second;
  corrected refused when never reported unreadable; unchanged review reuses one pending
  lifecycle (one message, one pending, both waiters answered); changed draft = new
  lifecycle that does not inherit approval; **restart re-attach** from the same journal
  (no re-push, joined waiter answered by the live process); agent/chat isolation.
- `src/core/questions.test.ts` (+1): a repeated keyed question joins the same lifecycle
  and one tap answers both waiters.
- `src/core/capabilities.test.ts` (+1): `draft-review` is opt-in, `ask`-gated, and its
  prompt carries the readable-draft / not-consent / corrected-once contract.

## Checks run

```
$ npm run typecheck          # exit 0
$ npm test                   # 175 files, 3704 tests passed
$ git diff --check           # exit 0 (no whitespace errors)
```

Isolated dependencies were installed from the existing `package-lock.json`
(`npm ci --include=dev`); no package or lockfile change. The shared source-checkout
`node_modules` was not touched or symlinked.

## Residual risks / not claimed

- **No live Telegram send, no deployment, no restart, no activation.** The
  capability is opt-in and no agent manifest/prompt was edited. Enabling it for an
  agent and a live round-trip are separate authorizations.
- **The natural incident is not claimed solved.** This proves the contract and the
  host route; whether a given agent's live workflow calls `draft_review` (rather than a
  generic `ask_user`) is an activation/prompt decision outside this worktree.
- **The reported "Media unsupported"/document behaviour is not attributed.** The
  contract deliberately keeps the safe plain-text + inline-button surface; it does not
  prove or disprove any earlier rich-media transport path.
- **Publication is unchanged.** `draft_review` returns a verdict; it performs no
  publish and grants no publish permission. The existing publication boundary and
  `approveOption` semantics are reused, not widened.
- Approval derivation remains structural (the exact approving option). It does not, and
  cannot, authenticate the human behind a tap — same boundary as all owner questions.
