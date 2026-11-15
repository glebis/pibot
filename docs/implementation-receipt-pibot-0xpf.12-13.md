# Verification receipt — vault-write safety and publication preflight

Date: 2026-11-15
Branch: `handoff/pibot-tqrl-vault-write-and-publishing-preflight`
Base: `main` at `60bbd79`
Implementation commit: `5c64dc6`
Findings: `pibot-0xpf.12` (P1), `pibot-0xpf.13` (P2), under `pibot-0xpf`

## What existed already

- `src/plugins/vault-plugin.ts` exposed `vault_search`, `vault_read`, `vault_write`
  with vault/symlink confinement. `vault_write` accepted full replacement content and
  used `fs.writeFileSync` with no version precondition — the reported hazard.
- `src/plugins/exec-plugin.ts` pinned `agent-browser --cdp 9240` and curated a
  posting-loop allowlist. `upload` was already absent and refused.
- `src/core/preflight.ts`, `src/core/capability-profile.ts` covered resource and
  accept-time capability evidence, but not publication readiness.
- `pibot-dkpg` owns research completion, publication idempotency (`.9`) and video
  geometry (`.10`). Its branch was not resumed, merged, or edited.

## What changed

### A — `pibot-0xpf.12`

`src/plugins/vault-plugin.ts`:

- `vault_log_append` (new, wired into the `vault-file` capability): appends one entry
  to a named Markdown section (default `Log`). It refuses a missing section, skips an
  exact duplicate entry, preserves every other byte (frontmatter/template/other
  sections), and refuses to rewrite a file it could not read completely.
- `vault_stat` (new): size, mtime and sha256 without reading content into the
  conversation; refuses to hash a file above the read cap.
- `vault_write` semantics: a new path is still created normally. Replacing an existing
  file now requires `replace:true` **and** a matching `expectedSha256`; a stale hash is
  refused and the prior file is left intact. A truncated `vault_read` reports
  `truncated:true` and no hash, so it cannot be used as a replacement precondition.
- Persistence: complete bounded read, temp file + `fsync` + `rename`, in-process
  per-path serialization, and an advisory per-file cross-process lock
  (`.<name>.pibot.lock`, O_EXCL, stale-holder reclaim, never steals a live/foreign-host
  holder).
- `src/core/capabilities.ts` and its contract test list the new tools and guidance.

Cross-process guarantee and limit: cooperating PiBot processes serialize on the lock
and a stale `expectedSha256` is refused. A foreign writer that ignores the lock can
still race the final `rename`; `expectedSha256` narrows but cannot eliminate that TOCTOU
window. This is documented in the tool description and code comment.

### B — `pibot-0xpf.13`

`src/core/publication-preflight.ts` (new):

- `publicationPreflight` returns one precise first blocker plus all blockers, the
  effective upload capability, the exact media+caption intent with `captionSha256`,
  and distinct states:
  - lifecycle: `not_started | permission_blocked | implemented | staged | activated | verified`
  - delivery: `downloaded | delivered_to_chat | submitted | confirmed_published`
- Downloaded or chat-delivered media never satisfy submission/publication. A claimed
  submission without upload capability is clamped to the best verifiable local stage.
- A timed-out approval forces `not_started`, states that nothing was staged, and says
  not to recommend a restart.
- `dispatchPublication` refuses to call the publish callback unless the report is `ok`.
- `validateUploadPermissionRequest` encodes the narrow proposal: fixed endpoint
  `9240`, `social` agent only, `knower/media`/`social/media` roots, approved regular
  video types, realpath containment, symlink rejection, and no alternate
  host/port/URL/CDP flags or shell chaining.

`src/plugins/exec-plugin.ts`:

- `browserUploadCapability(allowlist)` derives the capability from the **same**
  allowlist the plugin enforces.
- `publication_preflight` (new tool) is registered in the exec capability and returns
  the JSON report; the registry prompt directs the agent to call it before a
  native-video promise/dispatch.

`docs/publication-upload-permission-proposal.md` records the inspectable proposal and
a read-only live-verification plan. No permission was granted and no upload was added.

## Integration boundaries

- A is wired into the real `vault-file` capability. This is a deliberate behavioral
  change: an agent that previously overwrote an existing note by calling `vault_write`
  must now call `vault_log_append` (routine addition) or pass `replace:true` with the
  current hash (intentional replacement).
- B inspects the real exec allowlist, but the publication workflow itself is understood
  to live in private live agent instructions outside this repository. Those were not
  edited. End-to-end enforcement inside live reasoning is therefore **not complete**;
  the adapter and proposal are inspectable but activation remains an owner decision.
- No file was written outside this worktree. No vault, runtime, session, settings,
  browser profile, credential, media, ledger or external service was touched.

## Checks

Install (isolated worktree, existing lockfile, no manifest changes):

```bash
NODE_ENV=development npm ci --ignore-scripts --prefer-offline --include=dev
```

Environment diagnosis: the first install ran with `NODE_ENV=production` and npm
`omit=dev`, which silently skipped devDependencies and made `npm run typecheck` report
`Cannot find module 'vitest'`. Re-running with `NODE_ENV=development ... --include=dev`
fixed it. No tests were removed or skipped to hide this. No socket-permission failure
occurred.

```bash
npm test -- --configLoader runner
# 164 files passed, 3309 tests passed

npm run typecheck
# exit 0

git diff --check
# exit 0
```

Targeted production-path suites:

```bash
npx vitest run src/plugins/vault-plugin.test.ts src/core/publication-preflight.test.ts \
  src/plugins/exec-plugin.test.ts src/core/capabilities.test.ts --configLoader runner
# 4 files passed, 98 tests passed
```

Fixtures cover: existing daily note preservation, concurrent in-process writers,
stale concurrent writer refusal, duplicate insertion, oversized/incomplete read
refusal, missing section, new-note creation, explicit intentional replacement, path/
symlink confinement negatives, missing upload capability blocking before dispatch,
downloaded/chat-delivered media not satisfying publication, timed-out approval as
`not_started`, and the proposal contract rejecting alternate endpoints/escapes/shell
chaining. All fixtures use temporary directories; none touch the actual vault.

## Implementation vs activation vs live verification

- Implementation: complete in source and tests on this branch (`5c64dc6`).
- Activation: **NOT performed** — no agent manifest, live instruction, allowlist,
  service, schedule, queue or state was changed.
- Live verification: **NOT performed** — no upload, post, send, browser drive, external
  call or restart occurred. A read-only plan is in
  `docs/publication-upload-permission-proposal.md` for later owner approval.

No finding ticket was closed from local fixtures.
