# Disk availability: pressure episodes and reserve readiness

Date: 2026-11-16
Scope: disk-pressure facet of `pibot-78qw` (resource context `pibot-0xpf.2`). This is
an operational handoff note, not a new epic. Source changes, activation and live
verification are separate steps.

## Evidence carried into this work

These facts come from the handoff brief and were **not re-measured** here:

- 15 Nov: botmother repeated cleanup/escalation (`581909`, `581982`); the Hermes
  researcher reported ENOSPC and skipped cron (`581957`), then a writable host with
  one skipped run and at most one catch-up per job (`581960`).
- A separate local audit saw 5 ENOSPC failures in 24 MiB fixtures.
- A later read-only `df` showed 27 GiB available, so the host must not be treated as
  continuously full, and cron must not be declared stopped from that snapshot alone.

At implementation time this worktree's shared volume showed about 6.2 GiB available.
Consumer attribution and cleanup safety were not audited, so no claim is made about
which process consumed the space.

Hermes cron is an independent project. Nothing here edits Hermes, and local tests do
not close or claim its implementation bug.

## What changed

### 1. Pressure episodes in `DiskGuard`

`data/disk-guard.json` now carries a fixed-size `episode` alongside the existing
runs, cooldown and escalation markers:

```
episode: {
  startedAt, lowestFreeBytes, worstSeverity,
  lastNoticeAt?, lastNoticeKind?, lastNoticeFreeBytes?,
  recoveredAt?, recoveryNotified?
}
```

Defaults:

- decision window: 6 h (`episodeWindowMs`), matching the existing sustained window;
- critical: below `min(512 MiB, minFreeBytes / 2)` (`criticalFreeBytes`);
- deterioration: a 25 % drop from the last announced level.

Rules:

1. A cleanup run opens an episode if none is active, and always produces the first
   notice for that episode.
2. Further runs in the same episode are logged but **not pushed** while free space is
   unchanged. The state file still records every run (up to 50) with
   `freeBeforeBytes` and `freeAfterBytes`.
3. A pressure→critical transition, or a ≥25 % drop from the last announced level,
   pushes one critical notice.
4. A failed cleanup is never suppressed.
5. The low-water watcher's first healthy observation pushes one recovery notice with
   only bounded fields (current free, episode low, run count, minutes). A recovery
   followed by a refill inside the window stays in the same episode and is suppressed
   unless it is critical/deteriorating.
6. While healthy, an episode older than the window is closed silently. A later
   pressure run opens a new episode and is announced.

The existing 30 min cooldown, safe-preset command, `--empty-trash`, missing-script
warning and once-per-6 h sustained escalation are unchanged. `now` is injectable so
tests advance the window without sleeping or touching a real disk.

### 2. Optional reserve headroom in `ResourcePreflight`

`ResourcePreflight.check` accepts two optional fields:

- `reserveBytes`: a known size for the pending write or job output;
- `reserveMarginBytes`: defaults to 10 % of the reserve, capped at 256 MiB.

It returns bounded `disk` evidence (`freeBytes`, `minFreeBytes`, `reserveBytes`,
`marginBytes`, `requiredBytes`, `headroomBytes`) and, when a reserve is declared and
free space is short, a `disk reserve short` issue. With no reserve the old 1 GiB
floor and `disk headroom low` text are unchanged. No production caller passes a
reserve yet, so admission behavior is unchanged by default.

## What was deliberately not changed

- No cleanup preset, deletion, retention or trash behavior.
- No scheduler replay, catch-up backfill or state reset.
- No scheduler/queue mutation and no daemon restart.
- No durable-write gate, no task cancellation, no permission or provider changes.
- No Hermes edits and no ticket closure from local tests.

## Durable-write admission: prerequisite and exact gap

A hard pre-write admission gate was **not** wired because the prerequisite does not
exist yet:

1. **Known size.** `Schedule` (`src/core/types.ts`) has no output-size field, and
   agent/heartbeat/evolution jobs compose their output from a model at fire time.
   There is no per-job byte bound to reserve against.
2. **Refusal semantics.** `writeJsonAtomic` (`src/core/util.ts`) is used by roughly
   thirty state stores. Several writes protect claims or delivery state
   (`Scheduler.saveNow`, `DeliveryLedger.persist`, Telegram outbox). Refusing one
   would lose state or risk a duplicate side effect; a hard gate is not safe without
   a per-store defer/cancel contract.
3. **Opt-in and observability.** Admission must be default-off, must leave an
   existing task pending rather than cancel it, and must surface the decision.

Exact narrow integration points if the owner opts in later:

- `Scheduler.flush()` (`src/core/scheduler.ts:191`): the serialized payload size is
  known before `writeJsonAtomic`. A pre-write **advisory** can compare that size plus
  margin to free space, log/trigger the guard, and still write. It must not skip the
  write: `saveNow()` protects an occurrence claim (`bd pibot-awhs`), so skipping
  would make a duplicate fire possible.
- `start_task` (`src/plugins/tasks-plugin.ts`): when `IncomingMedia.fileSize`
  (`src/core/types.ts:154`) is known, pass it as `reserveBytes` to
  `preflight.check`. This only affects the existing delegate-lane refusal path.
- `writeJsonAtomic` itself: exact bytes are known (`JSON.stringify`), but it is the
  wrong gate point without a per-store refusal contract.

## Bounded measurement proposal (read-only)

To attribute consumers without filling or cleaning the disk:

1. Probe free bytes before and after one bounded observation using `statfs`/`df -k`.
   The guard already records `freeBeforeBytes`/`freeAfterBytes` per cleanup run.
2. Run `clean.py --preset full --go --dry-run --json` and read `planned_bytes` only;
   do not pass `--go` without `--dry-run`.
3. For consumer attribution, bound the walk: `du -x -d 1` on a named root with a
   timeout, report the top N buckets, never the whole home tree and never delete.
4. Record: timestamp, `freeBeforeBytes`, `freeAfterBytes`, `reserveBytes`,
   `marginBytes`, `requiredBytes`, `headroomBytes`, and at most the top consumer
   bucket per root.

This document does **not** claim measured consumers. The reserve figures above are
from synthetic fixtures and tiny temp files.

## Read-only verification plan

Synthetic (already run, no real disk fill):

```bash
npm test -- --configLoader runner src/core/disk-guard.test.ts src/core/preflight.test.ts
npm run typecheck
git diff --check
```

On-host, read-only, after owner approval:

- `df -k` / `statfs` on the data mount;
- read `data/disk-guard.json` and confirm the episode shape, bounded run count and
  `freeBeforeBytes`/`freeAfterBytes`;
- trigger nothing; no service restart, no schedule/queue changes;
- `clean.py --dry-run --json` only if the owner wants a current planned-bytes figure.

Live activation (restart) and source verification remain distinct steps and are the
owner's decision.

## Limits

- Episode windows and thresholds are defaults, not measured against the 15 Nov
  incident timeline.
- All tests use simulated free-space values and tiny temp files; no test fills a disk.
- Durable-write admission is documented, not implemented. Consumers were not
  attributed.
