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
