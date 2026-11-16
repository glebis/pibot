# Native-video publication: upload preflight and narrow permission proposal

Date: 2026-11-15
Tracking: `pibot-0xpf.13` (P2), under `pibot-0xpf`
Status: **implementation prepared; NOT activated; NOT live-verified**

This document is a reviewable proposal and an inspectable adapter. It grants no
permission and performs no upload. Nothing here was applied to a production agent,
browser profile, vault, or live instruction set.

## Observed boundary (current committed source)

- `src/plugins/exec-plugin.ts` exposes `agent-browser` only through an entry pinned to
  `--cdp 9240`.
- `validateAgentBrowser` accepts a curated posting-loop table (`AB_SUBCOMMANDS`):
  `open`, `back`, `forward`, `reload`, `click`, `dblclick`, `hover`, `focus`,
  `scrollintoview`, `check`, `uncheck`, `press`, `type`, `fill`, `select`, `scroll`,
  `keyboard`, `snapshot`, `screenshot`, `get`, `is`, `wait`, `tab`.
- `upload` (and `download`, `eval`, `cookies`, `storage`, `auth`, `network`, `set`,
  `record`, `trace`, `dashboard`, `connect`, `pdf`, `batch`, `chat`) is absent from
  that table and is refused.

This proves a **local permission boundary** in the exec allowlist. It does not prove
that CDP, Playwright, or any library is universally unable to upload. It does not
justify requesting desktop-wide OS access, a login flow, or a new browser profile.

The actual publication workflow (profile selection, caption approval, posting UI) is
understood to live in private live agent instructions that are outside this repository.
This brief does not edit them, so end-to-end enforcement inside the agent's live
reasoning remains an **integration boundary**, not a completed change.

## What was implemented here

`src/core/publication-preflight.ts` is a pure, bounded contract:

- `publicationPreflight(input)` returns one precise blocker when publication cannot
  proceed, the effective upload capability, the exact media+caption intent with a
  caption hash, the media fact, and a distinct lifecycle state:
  `not_started | permission_blocked | implemented | staged | activated | verified`.
- `lifecycle` is reported **work evidence**, kept separate from current
  `dispatchable`. A missing allowlist entry today does not erase a reported
  `implemented`/`staged` adapter, and a later timed-out approval does not erase work
  that was already reported. `unknowns` records what the evidence cannot establish.
- `dispatchPublication(report, dispatch)` refuses to call the publication callback
  unless the report is `ok` (an alias of `dispatchable`), so a missing capability blocks
  **before** dispatch.
- Delivery is tracked separately: `downloaded | delivered_to_chat | submitted |
  confirmed_published`. A downloaded file or a chat delivery is never promoted to
  submission or publication. A claimed submission with no upload capability is clamped
  to the strongest verifiable local stage and reported as a contradiction.
- A timed-out approval before any work reports `not_started`, says nothing is staged,
  and says not to recommend a restart. If work was already reported, the timeout is
  reported as a later fact without erasing that work; activation still remains
  unapproved and non-dispatchable.
- `src/plugins/exec-plugin.ts` registers `publication_preflight`, which computes the
  capability from the **same allowlist that plugin enforces** (including per-agent
  overrides) via `browserUploadCapability`.

## Narrow permission proposal (for owner review, not applied)

If native-video upload is later approved, the smallest reviewable contract is:

| Limit | Proposed value |
| --- | --- |
| Agent | `social` only |
| Browser endpoint | existing fixed `--cdp 9240` only |
| Media roots | resolved `knower/media` and `social/media` only |
| Media types | regular `.mp4`, `.mov`, `.m4v`, `.webm` files |
| Path checks | `realpath` must stay under a permitted root; symlinks rejected |
| Arguments | no alternate host/port/URL/CDP flags; no shell chaining |
| New privileges | none — no desktop control, login, profile, network or filesystem broadening |
| Tools | none installed (no Peekaboo or equivalent) |

`validateUploadPermissionRequest` encodes exactly these rejections and is covered by
deterministic fixtures. It is a review artifact: adding the `upload` subcommand to
`AB_SUBCOMMANDS` or to the allowlist would be a separate, owner-approved change and is
**not** done here.

## Lifecycle truth table used by the report

| Situation | lifecycle | dispatchable |
| --- | --- | --- |
| no approval, no work claim | `not_started` or `permission_blocked` (capability-dependent) | false |
| approval timed out before any work | `not_started`; `unknowns` says no historical evidence | false |
| approval timed out after reported work | reported `implemented`/`staged` retained; timeout is a later fact | false |
| approved, upload missing, no work claim | `permission_blocked`; `unknowns` says no historical evidence | false |
| adapter reported, upload missing | `implemented` retained as work evidence | false |
| staging reported, upload missing | `staged` retained as work evidence | false |
| upload present, staged but not activated | `staged` | false |
| upload present, activated, approved | `activated` | true |
| upload present, live verification done | `verified` | true |
| submitted but not confirmed | unchanged | false — verify canonical id, do not repost |
| confirmed published | unchanged | false — do not repost/delete |

## Live verification plan (NOT executed)

For a later owner-approved run, in this order, on a disposable test destination:

1. Confirm `browserUploadCapability` still reports the intended boundary from the
   deployed allowlist.
2. Confirm the fixed endpoint `9240` and the `social` agent are the only route used.
3. Confirm a media file inside an approved root is accepted and a symlink/traversal
   outside it is rejected.
4. Upload one small test video with an approved caption; distinguish locally:
   downloaded -> delivered to chat (test copy) -> submitted -> confirmed published with
   canonical post id/url/account/content version.
5. Confirm a repeated read of one cache is not treated as independent confirmation.
6. Record the lifecycle as `verified` only after step 4's canonical confirmation.

Activation and live verification require separate owner decisions. This brief does not
perform either.
