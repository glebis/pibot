# Weekly review capability

29 November 2026 · Implemented on `handoff/pibot-86e1-weekly-review-capability` · P2 · Epic **pibot-86e1**

## Problem

The owner's weekly salience review never reached him (last completed 2026-07-13). A MacBook job
now builds a facts-only packet every Sunday 17:00 (`~/Brains/brain/scripts/weekly_packet.py`,
wrapper `~/.local/bin/weekly-packet`) and pushes it to the Mini as
`~/.pibot/data/weekly-review/current.json`. That push is live and verified.

What was missing — and is added here — is PiBot delivering it **gradually**: one slice per weekday
morning on Telegram, with tappable answers, and logging the answers so they can be applied later.

PiBot never builds the packet and never applies a decision. It only asks and logs.

## What changed

- **New opt-in capability `weekly-review`** (`src/plugins/weekly-review-plugin.ts`), registered in
  `CAPABILITY_REGISTRY` (`src/core/capabilities.ts`) exactly like the other host plugins: a factory,
  a tool allowlist, a prompt description, and a dependency check.
  - `defaultEnabled: false` — it is opt-in, so it is absent from every agent that does not list it.
  - `available` is true only while `$PIBOT_DATA_DIR/weekly-review/current.json` exists, so an agent
    that lists the capability but has no packet gets it reported as **unavailable**, not broken.
  - Tools: `weekly_slice_today`, `weekly_answer_record`.
- **Wiring**: `CapabilityContext.weeklyReview: { dataDir }`, supplied in
  `src/core/agent-manager.ts` from the bot-wide data dir (same pattern as `dictionary`).
- **Docs**: the capability id and a "Weekly review" section in `README.md`.

### Tool behaviour

`weekly_slice_today()`:
- Selects today's slice by weekday **in the owner timezone (Europe/Berlin)**, computed from the
  calendar date (`localDateParts` + `dayNumber`), so it is DST- and UTC-midnight-safe.
- Adds **earlier unanswered** slices of the same week, **max 2 slices per message** (today first,
  then earliest unanswered). Answers already recorded for the week are skipped.
- Returns `"none"` (details `{ ok: true, slices: [], reason }`) on **weekends** (`weekend`), when
  the packet is **older than 8 days** (`stale`), when **today's slice is already answered**
  (`already-answered`), or when the packet has no slice for today (`no-slice`).
- Facts are rendered at most **8 lines** per slice; the full slice (facts, list, options) is in
  `details.slices`.
- A **missing** packet returns `{ ok: false, reason: "packet-missing" }`; a **malformed** packet
  returns `{ ok: false, reason: "packet-malformed", detail }`. Neither throws.

`weekly_answer_record(day, answer, note?)`:
- Appends one JSON line `{week, day, answer, note?, at}` to
  `$PIBOT_DATA_DIR/weekly-review/answers-<week>.jsonl` (dir `0700`, file `0600`).
- **Idempotent per (week, day)**: a second record for the same day is refused
  (`{ ok: false, reason: "already-recorded" }`), never duplicated.
- Normalises the day spelling (`monday` → `Mon`); refuses an invalid day (`invalid-day`), a day the
  week's packet has no slice for (`unknown-slice`), an empty answer (`empty-answer`), or a
  missing/malformed packet (`packet-missing` / `packet-malformed`).
- Free-text answers are allowed and stored trimmed.

### Delivery (schedule)

No schedule is created in code — the owner's runtime is on another machine. Create **one** recurring
Mon–Fri morning schedule (owner TZ, after quiet hours) whose prompt makes the agent:

1. call `weekly_slice_today` **once** and stay silent if it says `"none"`;
2. render each returned slice's facts (≤ 8 lines) and its question;
3. ask through `ask_user` with the slice's options **plus `"skip"`** (free text is allowed);
4. call `weekly_answer_record` with the slice's weekday and the answer.

The prompt below enforces **at most one weekly-review message per day**.

## What the owner must do (runtime, on the Mini — NOT changed here)

These are documentation only. Do not edit the owner's runtime config from this worktree.

### 1. Grant the capability to the `assistant` agent

In the `assistant` agent's `agent.json`, add `"weekly-review"` to `capabilities` (keep the ones it
already has — the list is explicit, so omitting an existing id disables it):

```json
{
  "capabilities": ["scheduler", "memory", "calendar-read", "skills", "agent-comms", "questions", "weekly-review"]
}
```

Restart/reload the agent so the session rebuilds with the `weekly_slice_today` and
`weekly_answer_record` tools. The capability stays **unavailable** until
`~/.pibot/data/weekly-review/current.json` exists, which it already does on the Mini.

### 2. Create the Mon–Fri morning schedule

`schedule_create`'s `when` grammar accepts one weekday (or a plain daily time) per call — it has no
"weekdays only" form (see `parseWhen` in `src/core/util.ts`). Because `weekly_slice_today`
deliberately returns `"none"` on weekends, a single **daily** job is the simplest correct setup: it
fires seven mornings, and the agent stays silent on Saturday and Sunday.

Ask the `assistant` agent (a normal chat turn) to run `schedule_create` once:

```
title:   Weekly review
when:    daily at 09:30
kind:    task
wake:    normal
delivery: agent
detail:  Weekly salience review. Call weekly_slice_today ONCE.
         If it returns "none", stay completely silent — send nothing.
         Otherwise render each returned slice: at most 8 fact lines plus its question,
         then ask through ask_user with the slice's options plus "skip" (free text is allowed).
         Record each answer with weekly_answer_record using the slice's weekday.
         Send at most ONE weekly-review message today. Never apply decisions — only ask and log.
```

`09:30` is after the default quiet hours (`23:00–08:00`). If the owner's manifest keeps different
quiet hours, pick a time after `quietHours.to`.

If the owner would rather the *schedule* itself skip weekends, create five separate weekday jobs
instead (`monday 09:30`, `tuesday 09:30`, …, `friday 09:30`), each with the same `detail`. Both
forms behave identically to the owner; the daily form is one job and the weekend guard makes it
Monday–Friday in effect.

`delivery: agent` is required: the agent must compose the message and drive `ask_user`; a `direct`
ping cannot ask tappable questions.

### 3. Verify

- `schedule_list` shows the `Weekly review` job (↻ at 09:30).
- On the next weekday morning the bot sends one slice and the options as buttons.
- After answering, `$PIBOT_DATA_DIR/weekly-review/answers-<week>.jsonl` gains one line, and a second
  answer for the same day is refused.

## Not in scope (unchanged)

- Applying decisions (archiving, trail moves, focus edits) — PiBot only asks and logs.
- Reading the vault, or LLM summarisation of the saves list.
- The MacBook return path (pulling answers back into the vault) — done separately afterwards.

## Checks

```
npm run typecheck             # clean
npx vitest run src/plugins/weekly-review-plugin.test.ts   # 24 passed
npm test                      # 172 files, 3609 tests passed
```

Unit tests cover: weekday/TZ selection (including a late-Sunday-UTC-is-Monday-Berlin case),
weekend `"none"`, the 8-day staleness boundary (8 ok, 9 stale), already-answered `"none"`,
carry-over capped at 2 and skipping answered earlier slices, no-slice `"none"`, the 8-fact-line
cap, missing/malformed/invalid packet typed errors, answer logging with the required fields and
`0600` perms, free-text answers, idempotency per (week, day), day-spelling normalisation, and
capability availability gating on `current.json`.
