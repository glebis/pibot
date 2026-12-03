# Ready daily-review fixes — verification receipt (2026-12-01)

Branch: `handoff/pibot-i94m-ready-review-fixes`, cut from `main` at `2c47855`.
Scope: implementation + local verification only. No merge, rebase, push, restart,
deployment, live send, replay, schedule/capability mutation, or private-runtime access.

## Status per finding

| Finding | Bead | Status | Commit |
| --- | --- | --- | --- |
| Ordinary link/development intent preserved | pibot-0xpf.11 | implemented | `ea721fe` |
| Usable bounded completion content | pibot-cida | implemented | `a2dc405` |
| Measured local video metadata | pibot-0xpf.10 | implemented | `bb7d4c0` |
| Weekly-review diagnostic presentation | pibot-86e1 | implemented (opt-in; no existing equivalent) | `02772ad` |
| Bounded relative-age validation | pibot-wr9m | implemented (narrow contract) | `81b6cc9` |

Fixes were not already present in committed source; nothing was duplicated. The
unrelated dirty bot/widgets/evolution/tasks-plugin/UI changes in the source checkout
were not copied, reset, staged or reconciled. The finished pibot-ee10 handoff was not
touched.

## What changed

### 1. Demo probe no longer hijacks ordinary intent (pibot-0xpf.11)
`src/core/bot.ts`: the probe window matched any `demo`/`демо` substring before
normal routing (the demolab URL in message 584257/584258 returned
`INPUT_MEDIA_WIDGET_NOTIFICATION`). It now matches only an exact probe phrase
(`demo`, `демо`, `widget demo`, `виджет демо`, trailing punctuation allowed) and is
evaluated AFTER pending structured answers. Explicit slash command, private-chat
gate and dedup/cooldown unchanged. Rejection no longer pre-empts delivery.

### 2. Owner report keeps useful content (pibot-cida)
`src/durable/task-ledger.ts` `ownerReport`: budget is spent on content, not blank
lines/headings; a small list is kept whole when it fits; artifact refs (markdown /
HTTP links, wikilinks, obsidian URIs, absolute note paths) that the kept lines did
not already carry are always surfaced, whole and deduped; the ledger's cap and
fact-check disclosures are kept verbatim. Still one bounded message, one notice, no
extra send. The contract is deterministic and cannot promise an arbitrary "requested
list" — it preserves what the result text actually carries.

### 3. Measured video metadata (pibot-0xpf.10)
`src/core/media-geometry.ts` is now rotation-aware (`stream_side_data=rotation`,
display matrix); `deriveDisplayGeometry` applies rotation after SAR (90°/270° swap
the displayed box) so a portrait clip stored landscape is advertised portrait.
`src/transports/telegram.ts` `sendMedia` probes the ACTUAL upload file and passes
measured width/height/duration. A probe that fails or is a 1×1/0 placeholder logs an
honest reason and falls back to streaming only — malformed clips still upload, and a
rejected video is never downgraded to a document. No crop/stretch/transcode.

### 4. Weekly-review diagnostic (pibot-86e1)
`src/plugins/weekly-review-plugin.ts`: optional `explain` argument on
`weekly_slice_today`. Default/absent keeps the literal `"none"` contract; `true`
names the same structured reason the details already carry (weekend / stale /
already-answered / no-slice). Missing vs malformed distinctions, slice rendering and
the answer log are unchanged; no mutation during diagnosis. No remote-adapter claim.

### 5. Anchored source-age validation (pibot-wr9m)
`src/core/fact-check.ts`: new `anchoredAgeClaim` / `scanAnchoredAgeClaims`.
`src/core/deadline.ts`: `calendarDayNumber` helper. The ledger appends an
`⚠️ age-check:` line only when a clause states one explicit as-of anchor, names a
dated source, and labels its age; it compares the real calendar age to the stated
age(s). Ambiguous prose, missing anchor/label or several anchors are skipped, never
guessed. Publication dates are not inferred.

## Checks run

```
$ npm run typecheck          # exit 0
$ git diff --check           # exit 0 (no whitespace errors)
$ npm test                   # 173 files, 3654 tests passed
```

Pre-commit hook (private-ids + typecheck + full `npm test`) ran on every commit and
passed; it was not bypassed.

Focused regressions added (red-before/green-after where applicable):
- `src/core/bot.test.ts` — demolab URL and build/explain/pending-answer cases reach
  the agent once; explicit probes still work; group/sub-bot routing unchanged.
- `src/durable/task-ledger.test.ts` — artifact ref after line 4 preserved; modest
  list URLs retained; long results bounded without broken links; cap/fact-check
  disclosure preserved; anchored-age flag in the real notify path.
- `src/core/media-geometry.test.ts` — rotation normalization, SAR-then-rotation
  geometry, ffprobe side-data parsing, real-ffmpeg rotated fixture.
- `src/transports/telegram.test.ts` — measured metadata from the actual upload path,
  anamorphic display geometry, rotation, malformed/placeholder fallback, no document
  downgrade.
- `src/plugins/weekly-review-plugin.test.ts` — default literal `none`, per-branch
  reasons with `explain`, missing/malformed identity, no log mutation.
- `src/core/fact-check.test.ts` — Nov 18/19 as of Nov 28 detected as 10/9 days vs
  stated 3; correct labels accepted; missing/ambiguous anchors skipped.

## Residual risks / not claimed

- **Video playback is unverified.** Unit/transport tests do not prove a Telegram
  client plays the clip with the advertised geometry. A live canary on a real send is
  still required (not run here).
- **No live Telegram API call** was made; receipts come from mocked responses.
- **Weekly-review diagnosis is local only.** The remote adapter, trace and packet
  revision behind the "none" report remain unknown; no root cause is claimed and no
  capability/schedule/packet was created or edited.
- **Age check is a label check, not a fact check.** It verifies the stated age against
  the calendar the text itself names; it does not verify that dates or sources are
  externally correct.
- **Activation and live verification remain pending** for all five slices.

## Independent audit repair (2026-12-01, same handoff)

An independent audit at `ada4522` found all 3654 tests green but five
production-function/real-file repros failing. Each is repaired here with a
regression test; no broad rewrite, prior behavior retained. Branch
`handoff/pibot-i94m-ready-review-fixes`; the seven earlier commits are preserved.

| # | Finding | Bead | Result |
| --- | --- | --- | --- |
| 1 | `age-check` notice dropped by the owner-report cap | pibot-wr9m | fixed |
| 2 | reference cap applied before already-visible refs were filtered | pibot-cida | fixed |
| 3 | bare duration read as an age; later date read as a source | pibot-wr9m | fixed |
| 4 | arbitrary rotation rounded to the nearest quarter turn | pibot-0xpf.10 | fixed |
| 5 | rotated display ratio compared against the pre-rotation DAR | pibot-0xpf.10 | fixed |

1. **`OWNER_NOTICE` now protects `⚠️ age-check:`** (`src/durable/task-ledger.ts`).
   The appended age warning survives the head cap exactly like the fact-check
   line. Test drives the real long-result `notify` path: five useful lines plus
   an anchored-age mismatch still delivers the warning in exactly one notice,
   bounded under 4000 chars.
2. **`collectOwnerArtifactRefs` is unbounded; the cap moved after the
   already-visible filter** (`src/durable/task-ledger.ts`). Refs carried by the
   kept head no longer consume the 8-slot allowance, so a deliverable wikilink
   after four head rows carrying two URLs each is still surfaced. When the cap
   must drop refs, `ownerRefRank` favors local note paths / wikilinks / obsidian
   links, then file-extension links, then ordinary web links (stable within a
   class). Tests: the exact 2-URLs-per-row fixture, and 12 unseen refs stay ≤8
   with the "more references omitted" note.
3. **`AGE_LABEL_RE` requires the age marker (`old` / `назад`), and a source date
   must precede a label** (`src/core/fact-check.ts`). "evaluated for 3 days" is a
   duration, not an age, and a later "scheduled for 2026-12-01" date is not a
   source. Both correct sentences are now accepted; the Nov 28 / Nov 18–19
   stated-3 vs 10/9 mismatch fixture is retained.
4. **`normalizeRotation` returns `undefined` for a non-quarter-turn angle**
   (`src/core/media-geometry.ts`); `deriveDisplayGeometry` refuses such a probe
   instead of fabricating a quarter turn. Quarter turns (90/180/270 and
   `-90`/`360`/`450` equivalents) are accepted within a 1° float tolerance. The
   transport catch then falls back to streaming-only metadata — truthful, still
   an upload, never a document downgrade. Real 45° ffmpeg fixture plus transport
   path test.
5. **DAR is compared in the same frame as the displayed box**
   (`src/core/media-geometry.ts`): under 90°/270° the coded DAR is inverted
   before the check, so a real coded-320×180 / SAR 1:1 / DAR 16:9 / rotation-90
   clip (display 180×320) no longer registers a false `darMismatch` and
   `verifyAdvertisedMetadata` returns no gap. A truly contradictory DAR (e.g.
   4:3 on a 16:9 coded frame) is still flagged. Tests cover 90/270, SAR+rotation,
   and the real fixture.

### Checks (repair)

```
$ npx vitest run src/core/fact-check.test.ts src/core/media-geometry.test.ts \
    src/durable/task-ledger.test.ts src/transports/telegram.test.ts   # 4 files, 247 passed
$ npm run typecheck          # exit 0
$ git diff --check           # exit 0
$ npm test                   # 173 files, 3668 tests passed
```

### Residual risks (unchanged by the repair)

- **Client playback is still unverified.** These tests prove the advertised
  metadata/probe contract and the no-fabrication refusals; they do not prove a
  Telegram client plays the clip with that geometry. No production verifier
  caller exists (`verifyAdvertisedMetadata` has no live consumer), so this is
  not evidence of any transport outage. A live canary is still required.
- **No live Telegram / provider call** was made.
- **Activation, merge, and live verification remain pending** for every slice.

### Note on dependencies

The supervisor restored isolated `node_modules` in this worktree after the
shared source dependencies disappeared; the repair keeps that isolation and does
not recreate the old symlink or touch shared `node_modules`.

## Re-audit defect — age/source association (2026-12-01, same handoff)

An independent re-audit of `a0bbb27` confirmed the five original repros pass but
found one remaining P2 false positive in the same age/source association: the old
rule selected every earlier date that had *any* age label after it, so a review
date and a future scheduled date were read as source publication dates.

Repro (both correct sentences, both previously flagged `inconsistent: 1`):

1. `As of 2026-11-28, the review on 2026-11-27 found that the source dated 2026-11-18 is 10 days old.`
   — old `sourceAges` `[1, 10]`; the review date is not a source.
2. `As of 2026-11-28, the source dated 2026-11-18 is 10 days old and the next review scheduled for 2026-12-01 concerns a second source dated 2026-11-19 that is 9 days old.`
   — old `sourceAges` `[10, -3, 9]`; the future review date is not a source.

**Fix** (`src/core/fact-check.ts`, `anchoredAgeClaim`): each age label is now
associated with the *nearest preceding non-anchor date*, and that association is
extended backward only across a coordinated list (`and`/`or`/`&`/`plus`/`also`/
`both` or punctuation-only gap — `coordinatedGap`). Every other earlier date is
ignored. This is a deterministic, positional-plus-connective rule, not NLP. The
anchor, missing-label and multi-anchor skips are unchanged, as is the as-of
derivation.

Retained:
- Original fixture `As of 2026-11-28, the Nov 18 and Nov 19 sources are three days old.`
  still flags `10d, 9d` (coordinated list keeps both sources, wrong shared label caught).
- Valid trailing as-of wording and all prior `scanRelativeDateClaims` /
  `scanNumericClaims` behavior are untouched.

**Tests** (red-before confirmed: the two new direct tests fail against the old
`anchoredAgeClaim`):
- `src/core/fact-check.test.ts` — review-date and future-scheduled-date examples
  accepted with `sourceAges [10]` and `[9, 10]`; coordinated-list wrong label
  still flagged; correct two-label list accepted.
- `src/durable/task-ledger.test.ts` — both sentences flow through the real
  `start → done → notify` path and deliver exactly one notice with no
  `age-check` line.

### Checks (re-audit repair)

```
$ npx vitest run src/core/fact-check.test.ts src/durable/task-ledger.test.ts  # 2 files, 128 passed
$ npm run typecheck          # exit 0
$ git diff --check           # exit 0
$ npm test                   # 173 files, 3672 tests passed
```

### Residual risks (re-audit)

- The age check remains a *label* check against the calendar the text names; it
  does not verify publication dates or source truth externally.
- A sentence that coordinates dates with an unusual connector outside the small
  allow-list is conservatively skipped (never flagged), not guessed.
- Activation/playback/live verification remain pending for every slice.

## Final bounded association correction (2026-12-01, same handoff)

An independent audit of `6d6b4a7` showed the re-audit section above **overstated**
the fix: "nearest preceding non-anchor date" is positional, not an association, so
the *nearest* date before an age label could still be a review or meeting date.
Two concrete correct sentences were still falsely flagged:

1. `As of 2026-11-28, the paper published on 2026-11-18 was reviewed on 2026-11-27 and is 10 days old.`
   — old rule bound the label to the nearest date (`2026-11-27`, age 1) and flagged
   the correct 10-day source.
2. `As of 2026-11-28, the next meeting is 2026-12-01 and the source is 10 days old.`
   — the clause states **no** explicit source publication date; the old rule bound
   the label to the future meeting (`age -3`) and falsely warned.

**Fix** (`src/core/fact-check.ts`, `anchoredAgeClaim` + new `dateRole`): an age
label now binds to the date immediately before it **only when that date carries
source/publication attribution** (source/paper/report/published/dated/… within a
3-word-before / 2-word-after window). A date whose preceding words are an
event/review/meeting/deadline word is an **event date** and is never a source,
even when it is nearest; a date with no attribution is `other`. When the nearest
date is not a `source`, the label is **skipped** rather than mis-associated. A
coordinated list is still extended backward, but only across non-event dates.
This is a bounded allow/deny vocabulary and hugging-word window, not an NLP
truth engine; dates lacking explicit attribution are conservatively skipped.

This supersedes the "every other earlier date is ignored" wording above: it is
not that all ambiguous dates are excluded, but that a date is only counted as a
source when attributively and positionally bound to a required age marker.

Retained:
- `As of 2026-11-28, the Nov 18 and Nov 19 sources are three days old.` still
  flags `10d, 9d` (coordinated source group, wrong shared label).
- `As of 2026-11-28, the Nov 18 source is 10 days old.` still accepted; the
  review-date and scheduled-date fixtures remain accepted; the future-source
  fixture remains flagged.

**Tests** (red-before confirmed: the three new direct tests fail against `6d6b4a7`):
- `src/core/fact-check.test.ts` — the two exact repro sentences and an
  unattributed-date sentence all report `checked: 0`; an explicitly attributed
  wrong age is still flagged (`10d`); the original Nov 18/19 mismatch and all
  prior fixtures unchanged.

### Checks (final association repair)

```
$ npx vitest run src/core/fact-check.test.ts src/durable/task-ledger.test.ts \
    src/core/relative-date-guard.test.ts   # 3 files, 144 passed
$ npm run typecheck          # exit 0
$ git diff --check           # exit 0
$ npm test                   # full suite (see commit)
```

### Residual risks (final association repair)

- Attribution is a bounded English/Russian vocabulary plus a hugging-word window;
  a source date described only by unusual phrasing is skipped, never flagged.
- Still a *label* check against the named calendar only; publication dates and
  source truth are not externally verified.
- Activation/playback/live verification remain pending for every slice.
