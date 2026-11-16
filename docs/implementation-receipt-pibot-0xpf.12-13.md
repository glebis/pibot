# Verification receipt — vault-write safety and publication preflight

Date: 2026-11-16 (second review follow-up; original implementation 2026-11-15)
Branch: `handoff/pibot-tqrl-vault-write-and-publishing-preflight`
Base: `main` at `60bbd79`
Original implementation commit: `5c64dc6`
Original receipt commit: `b9dd1a7`
First review-fix commit: `ae92fd3`
Second review-fix commit: `e8b7e9a`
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

- `vault_log_append` (new in `5c64dc6`, hardened in `ae92fd3`): appends one entry to a
  named Markdown section (default `Log`). It refuses a missing section, skips an exact
  duplicate entry, preserves every other byte (frontmatter/template/other sections),
  and refuses to rewrite a file it could not read completely.
- Final-size validation (review fix): the old read cap only bounded the existing file.
  The merged UTF-8 size is now validated before writing, and the new-note path includes
  the `## <section>\n\n` heading overhead. An over-cap append returns a refusal and
  leaves the prior bytes intact; an exact-cap append succeeds. Repeated appends can
  therefore never produce a note that `vault_read`/`readComplete` refuses.
- Fence-aware heading parsing (review fix): backtick and tilde fenced code is skipped
  when selecting and bounding a section, including a longer outer fence wrapping a
  shorter example fence. A documented `## Log` example is never treated as the real
  section. Two real headings with the same title are refused as ambiguous, with their
  line numbers, instead of silently editing the first one. CRLF style and unrelated
  bytes are preserved.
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

`src/core/publication-preflight.ts` (new in `5c64dc6`, corrected in `ae92fd3`):

- `publicationPreflight` returns one precise first blocker plus all blockers, the
  effective upload capability, the exact media+caption intent with `captionSha256`,
  `media`, `dispatchable`, `unknowns`, and distinct states:
  - lifecycle: `not_started | permission_blocked | implemented | staged | activated | verified`
  - delivery: `downloaded | delivered_to_chat | submitted | confirmed_published`
- `lifecycle` is reported **work evidence**, kept separate from current
  `dispatchable`. The earlier version rewrote a reported `staged` state to
  `permission_blocked` whenever the current allowlist lacked upload; that conflated
  history with present capability and erased legitimate staged work. Reported
  `implemented`/`staged`/`activated`/`verified` is now retained, with a blocker that the
  current route cannot dispatch or verify it.
- Timed-out approvals are split by evidence:
  - before any work: `not_started`, says nothing is staged, and says not to recommend a
    restart;
  - after reported work: the work state is retained, the timeout is reported as a later
    fact, activation remains unapproved, and a restart is still not recommended.
- `unknowns` records what the evidence cannot establish (for example, no historical
  evidence at all, or whether activation was ever approved after a timeout) instead of
  guessing.
- Downloaded or chat-delivered media never satisfy submission/publication. A claimed
  submission without upload capability is clamped to the best verifiable local stage.
- `dispatchPublication` refuses to call the publish callback unless the report is
  `ok` (alias of `dispatchable`). It is an **optional helper, not an enforced
  boundary**: no in-repo code dispatches a native-video publication, so nothing in this
  repository guarantees a live agent calls it. See the missing external adapter contract
  in `docs/publication-upload-permission-proposal.md`.
- `validateUploadPermissionRequest(request, trustedRoots)` encodes the narrow proposal:
  fixed endpoint `9240`, `social` agent only, host-supplied `knower/media`/`social/media`
  roots, approved regular video types, realpath containment, symlink rejection, and one
  canonical argv shape (see below).

`src/plugins/exec-plugin.ts`:

- `browserUploadCapability(allowlist)` derives the capability from the **same**
  allowlist the plugin enforces.
- `publication_preflight` (new tool) is registered in the exec capability and returns
  the JSON report; the registry prompt directs the agent to call it before a
  native-video promise/dispatch.

`docs/publication-upload-permission-proposal.md` records the inspectable proposal, the
corrected lifecycle truth table, and a read-only live-verification plan. No permission
was granted and no upload was added.

## Second review follow-up (2026-11-16)

Three audit findings were verified against the code and fixed:

1. **Upload validator hardening (P2).** The previous validator was a blacklist over a
   free-form `argv` tail: `--cdp=9222` and duplicate conflicting `--cdp` flags passed,
   and a valid `mediaPath` could sit next to an `upload /etc/passwd` operand. It now
   accepts exactly one canonical shape after the binary,
   `--cdp 9240 upload <selector> <media>`, with fixed arity. Every other token,
   duplicate or unknown flag, equals-form endpoint, extra operand, URL scheme and shell
   syntax is refused. The single operand is validated as an absolute regular non-symlink
   file under a trusted root with an approved extension **and** must resolve to the same
   realpath as `mediaPath`, so a valid media path cannot legitimise a different file.
   `trustedRoots` moved out of the request into a required host argument; a request that
   carries its own `roots` gains no authority. Fixtures exercise actual argv cases
   (equals-form, duplicate flags, `/etc/passwd`, operand mismatch, extra/missing
   operands, symlink root) and no permission was granted or command executed.
2. **Vault authorization contract restored (P2).** The `vault-file` capability prompt
   had dropped the owner-intent/established-convention restriction when the append and
   replacement mechanics were added. It now keeps both: "Read freely; write only with
   owner intent or when following an established vault convention (e.g. Sources/ and
   Daily notes — match the existing note format exactly)", plus descriptions for
   `vault_stat`, `vault_log_append` and the explicit-replacement path. It states
   explicitly that a matching hash proves only that the file did not change; it is not
   authorization to write. A capability-contract test locks the wording in. The earlier
   three vault fixes and their tests are unchanged.
3. **Publication integration claim corrected (P2).** No genuine in-repo native-video
   dispatch boundary exists (the lab-publication sync is a different, read-only
   curriculum feed). `dispatchPublication` is therefore documented as an optional helper,
   not an enforced boundary, in both the receipt and the proposal. The proposal now
   carries the exact missing external adapter contract the live boundary must implement.
   No private live skill or manifest was edited; integration remains an explicit blocker.

## Integration boundaries

- A is wired into the real `vault-file` capability. This is a deliberate behavioral
  change: an agent that previously overwrote an existing note by calling `vault_write`
  must now call `vault_log_append` (routine addition) or pass `replace:true` with the
  current hash (intentional replacement).
- B inspects the real exec allowlist, but there is **no in-repo native-video dispatch
  boundary** to gate; the workflow lives in private live agent instructions outside this
  repository. Those were not edited. End-to-end enforcement inside live reasoning is
  therefore **not complete**; the contract and proposal are inspectable, the required
  external adapter is specified in the proposal, and activation remains an owner
  decision. `dispatchPublication` is not claimed to be enforced.
- No file was written outside this worktree. No vault, runtime, session, settings,
  browser profile, credential, media, ledger or external service was touched.

## Checks

Install (isolated worktree, existing lockfile, no manifest changes):

```bash
NODE_ENV=development npm ci --ignore-scripts --prefer-offline --include=dev
```

Environment diagnosis: an earlier install ran with `NODE_ENV=production` and npm
`omit=dev`, which silently skipped devDependencies and made `npm run typecheck` report
`Cannot find module 'vitest'`. Re-running with `NODE_ENV=development ... --include=dev`
fixed it. No tests were removed or skipped to hide this. No socket-permission failure
occurred.

Review-follow-up checks (2026-11-16, roughly 10 GiB free before the run; no ENOSPC):

```bash
npx vitest run src/plugins/vault-plugin.test.ts src/core/publication-preflight.test.ts \
  src/plugins/exec-plugin.test.ts src/core/capabilities.test.ts --configLoader runner
# 4 files passed, 109 tests passed

npm test -- --configLoader runner
# 164 files passed, 3320 tests passed (run standalone; no concurrent suites)

npm run typecheck
# exit 0

git diff --check
# exit 0
```

The repository's pre-commit hook also ran its private-id check, typecheck and the full
suite for `ae92fd3`; all passed. The original audit's `3304 passed / 5 ENOSPC` is
environmental evidence, not a green complete run; the current standalone run above is
green.

Second review-follow-up checks (2026-11-16):

```bash
npx vitest run src/core/publication-preflight.test.ts src/core/capabilities.test.ts \
  src/plugins/vault-plugin.test.ts src/plugins/exec-plugin.test.ts --configLoader runner
# 4 files passed, 113 tests passed

npm run typecheck
# exit 0

git diff --check
# exit 0
```

The pre-commit hook ran the repository's full suite for `e8b7e9a`: 164 files passed,
3324 tests passed, plus its private-id and typecheck stages. No concurrent full run was
active, so none was killed. Activation and live verification remain NOT performed.

Targeted fixtures cover: existing daily-note preservation; concurrent in-process
writers; stale concurrent writer refusal; duplicate insertion; oversized/incomplete
read refusal; merged-size refusal with the 88-byte note + 30-byte entry case; exact-cap
success and next-byte refusal; multibyte UTF-8 boundary counting; new-note heading
overhead; fenced backtick and tilde sections; a longer outer fence wrapping an example
fence; ambiguous duplicate real headings; CRLF preservation; missing section; new-note
creation; explicit intentional replacement; path/symlink confinement negatives; missing
upload capability blocking before dispatch; staged work retained when the route is
inactive; downloaded/chat-delivered media not satisfying publication; timed-out
approval before work as `not_started`; a later timeout after work retaining the work;
no-historical-evidence reporting; the proposal contract rejecting alternate
endpoints/escapes/shell chaining; and the hardened argv contract (equals-form endpoint,
duplicate/unknown flags, extra/missing operands, wrong verb, `/etc/passwd` operand,
operand/media realpath mismatch, symlink root, request-supplied root gaining no
authority). All fixtures use temporary directories; none touch the actual vault.

## Implementation vs activation vs live verification

- Implementation: complete in source and tests on this branch (`ae92fd3`, on top of
  `5c64dc6`).
- Activation: **NOT performed** — no agent manifest, live instruction, allowlist,
  service, schedule, queue or state was changed.
- Live verification: **NOT performed** — no upload, post, send, browser drive, external
  call or restart occurred. A read-only plan is in
  `docs/publication-upload-permission-proposal.md` for later owner approval.
- Missing external publication integration remains explicitly incomplete.

No finding ticket was closed from local fixtures.
