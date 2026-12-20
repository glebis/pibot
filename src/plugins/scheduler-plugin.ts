import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Scheduler } from "../core/scheduler.js";
import { isRoutableChat } from "../core/scheduler.js";
import type { ChatRef } from "../core/types.js";
import { fmtAbsolute, fmtRecurrence, fmtWhen, nextQuietEnd, parseDuration, parseWhen, uid } from "../core/util.js";

export interface SchedulerPluginDeps {
  scheduler: Scheduler;
  agentId: string;
  /** chat that owns the session this plugin instance is bound to */
  chat: ChatRef;
  /** the agent's quiet hours — night snoozes are capped at the wake time */
  getQuietHours?: () => { from: string; to: string } | undefined;
}

/**
 * Appended to schedule_list (bd pibot-cida): scan, review, approval and publication stay distinct.
 * It states what schedule metadata can and cannot prove. It must not deny an approval that exists
 * in the canonical approval record/context, and it must not infer one from titles or detail prose.
 */
export const SCHEDULE_NOT_APPROVAL_NOTE =
  "Note: a scheduled item is only a wake/delivery time. Schedule metadata alone (title, detail, time, recurrence) does not establish owner approval to publish; check the canonical approval record or conversation context before treating any item as approved.";

const KINDS = `one of: reminder (ping me), task (something I must do), note (capture this later), subject (recurring topic to think about), custom`;

/**
 * Shared plugin: schedule_create / schedule_list / schedule_cancel / snooze tools.
 * Created jobs are auto-confirmed; the host renders an adjustment card
 * (✅ / +10m / +1h / Cancel) right after the agent's turn.
 */
export function schedulerPlugin(deps: SchedulerPluginDeps): InlineExtension {
  const { scheduler, agentId, chat } = deps;

  return {
    name: "scheduler",
    factory: (pi) => {
      pi.registerTool({
        name: "schedule_create",
        label: "Schedule",
        description: [
          `Schedule a future event: reminders, tasks, notes to take, subjects to revisit, anything.`,
          `"when" accepts natural language: "in 20m", "2h30m", "at 18:00", "tomorrow 9am", "daily at 08:00", "every 2h", "hourly", "friday 18:00".`,
          `Scheduling is immediate — no user confirmation needed. Use wake:"important" only for hard commitments (deadlines, meds); use wake:"notify" when a task-kind item should only be announced, not executed.`,
        ].join(" "),
        parameters: Type.Object({
          title: Type.String({ description: "Short title of the item, e.g. 'stretch break' or 'take meds'" }),
          when: Type.String({ description: 'When it should fire. Examples: "in 20m", "tomorrow 9am", "daily at 08:00", "every 2h", "friday 18:00"' }),
          kind: Type.Optional(Type.String({ description: KINDS })),
          detail: Type.Optional(Type.String({ description: "Optional extra context included when it fires" })),
          wake: Type.Optional(Type.String({ description: '"normal" (default), "important" (fires even when the user snoozed everything), or "notify" (awareness-only: the agent composes a due-notification instead of executing)' })),
          delivery: Type.Optional(Type.String({ description: '"direct" (default, quick ping) or "agent" (you compose the message when it fires)"' })),
          digestScope: Type.Optional(Type.Array(Type.String(), { description: "Only for a scheduled research digest: the subjects the owner authorized for this occurrence. Recorded as immutable schedule metadata and forwarded to the fired turn." })),
          digestExclusions: Type.Optional(Type.Array(Type.String(), { description: "Only for a scheduled research digest: subjects the owner explicitly excluded. Pass [] only when the owner explicitly excluded nothing; OMIT it when exclusions were never captured — coverage is then incomplete and must never be treated as []." })),
          digestCutoffAt: Type.Optional(Type.Number({ description: "Only for a scheduled research digest: epoch ms by which results must land. Do not default this to the fire time — evidence after it is a late reply, not a new search. On a RECURRING schedule this is read as the window for the FIRST occurrence and converted into a per-occurrence policy." })),
          digestCutoffOffsetMs: Type.Optional(Type.Number({ description: "Only for a scheduled research digest: how long after each occurrence starts results are due. Required (or implied by digestCutoffAt) for a recurring digest — a single absolute deadline cannot name every occurrence's window." })),
          digestTimeZone: Type.Optional(Type.String({ description: "Only for a scheduled research digest: IANA timezone the cutoff and occurrence identity are interpreted in, e.g. Europe/Berlin." })),
        }),
        async execute(_toolCallId, params) {
          const parsed = parseWhen(params.when);
          let text: string;
          let details: { scheduleId: string; dueAt: number };
          if (!parsed) {
            text = `ERROR: could not understand when "${params.when}". Ask the user for a clearer time.`;
            details = { scheduleId: "", dueAt: 0 };
          } else {
            try {
              const wake = params.wake === "important" ? "important" : params.wake === "notify" ? "notify" : "normal";
              // A session bound to a synthetic chat (`agent:task-…`) cannot be routed later:
              // `agent` is a marker, not a transport. Such a job is agent-delivered and falls
              // back to the agent's own owned chat at fire time (Oct 30: three jobs stored
              // transport "agent" and were permanently undeliverable).
              const delivery = params.delivery === "agent" || !isRoutableChat(chat) ? "agent" : "direct";
              const kind = (params.kind as never) ?? "reminder";
              // Structured digest metadata is persisted verbatim. An OMITTED exclusion list stays
              // omitted (never `[]`), so a fired turn can tell "nothing excluded" apart from
              // "exclusions never captured" (bd pibot-sfsv).
              //
              // A RECURRING digest cannot keep one absolute deadline: every later fire would
              // inherit the first occurrence's window, and the contract would look valid while
              // being stale. An absolute deadline supplied for a recurring schedule is converted
              // once into a per-occurrence offset (from the FIRST occurrence's start); the
              // absolute instant itself is NOT stored. When no offset can be derived, no deadline
              // is stored and the contract fails closed at fire time instead of reusing it
              // (bd pibot-sfsv review).
              const explicitOffset = params.digestCutoffOffsetMs;
              const anchoredOffset = parsed.repeat && params.digestCutoffAt !== undefined && params.digestCutoffAt > parsed.dueAt
                ? params.digestCutoffAt - parsed.dueAt
                : undefined;
              const digestOffset = explicitOffset ?? anchoredOffset;
              const digest = params.digestScope !== undefined || params.digestExclusions !== undefined
                || params.digestCutoffAt !== undefined || params.digestCutoffOffsetMs !== undefined
                || params.digestTimeZone !== undefined
                ? {
                    ...(params.digestScope !== undefined ? { scope: params.digestScope } : {}),
                    ...(params.digestExclusions !== undefined ? { exclusions: params.digestExclusions } : {}),
                    ...(parsed.repeat
                      ? (digestOffset !== undefined ? { cutoffOffsetMs: digestOffset } : {})
                      : (params.digestCutoffAt !== undefined ? { cutoffAt: params.digestCutoffAt } : {})),
                    ...(params.digestTimeZone !== undefined ? { timeZone: params.digestTimeZone } : {}),
                  }
                : undefined;
              const job = scheduler.create({
                agentId,
                chat: delivery === "direct" ? chat : { transport: "", chatId: "" },
                title: params.title,
                detail: params.detail,
                kind,
                dueAt: parsed.dueAt,
                repeat: parsed.repeat,
                wake,
                delivery,
                ...(digest ? { digest } : {}),
                cardPending: !jobIsInternal(kind),
              });
              const when = `${fmtWhen(job.dueAt)}${job.repeat ? " ↻" : ""} [${fmtAbsolute(job.dueAt, job.digest?.timeZone)}; ${fmtRecurrence(job.repeat)}]`;
              text = `Scheduled ✅ "${job.title}" fires ${when} (id ${job.id})${wake === "important" ? ", pierces snooze" : wake === "notify" ? ", notify-only" : ""}`;
              details = { scheduleId: job.id, dueAt: job.dueAt };
            } catch (error) {
              text = `ERROR: ${error instanceof Error ? error.message : String(error)}`;
              details = { scheduleId: "", dueAt: 0 };
            }
          }
          return { content: [{ type: "text", text }], details };
        },
      });

      pi.registerTool({
        name: "promise_make",
        label: "Make promise",
        description: [
          `Track a commitment ("I'll send the report by Friday", "gym 3x this week").`,
          `Creates the promise (fires at the deadline — you compose a keep-or-broken message) plus an automatic pre-check before the deadline where you ask the user if they're on track and offer help.`,
          `Use calendar_today first if the deadline is tight. Mark kept with promise_keep when fulfilled.`,
        ].join(" "),
        parameters: Type.Object({
          title: Type.String({ description: 'The commitment, e.g. "send invoice to Anna"' }),
          deadline: Type.String({ description: 'When it must be done: "friday 18:00", "tomorrow", "in 3d"' }),
          detail: Type.Optional(Type.String({ description: "Context: who, what exactly, how to verify it's done" })),
        }),
        async execute(_tcid, params) {
          const parsed = parseWhen(params.deadline);
          let text: string;
          let details: { groupId: string; promiseId: string };
          if (!parsed) {
            text = `ERROR: could not understand deadline "${params.deadline}".`;
            details = { groupId: "", promiseId: "" };
          } else {
            // pre-check: 24h before, or midway if that's already past
            let preCheck = parsed.dueAt - 86400e3;
            if (preCheck <= Date.now()) preCheck = Date.now() + Math.max(5 * 60e3, (parsed.dueAt - Date.now()) / 2);
            const neededSlots = preCheck < parsed.dueAt ? 2 : 1;
            try {
              scheduler.assertCapacity(agentId, neededSlots);
              const groupId = uid("pr", 6);
              const promise = scheduler.create({
                agentId,
                chat,
                title: params.title,
                detail: params.detail,
                kind: "promise",
                dueAt: parsed.dueAt,
                repeat: parsed.repeat,
                wake: "important",
                delivery: "agent",
                groupId,
                cardPending: true,
              });
              if (preCheck < promise.dueAt) {
                scheduler.create({
                  agentId,
                  chat,
                  title: `pre-check: ${params.title}`,
                  detail: `A promise is due ${fmtWhen(promise.dueAt)}. Check in with the user: are they on track? Offer help, don't nag.`,
                  kind: "promise",
                  dueAt: preCheck,
                  wake: "normal",
                  delivery: "agent",
                  groupId,
                  cardPending: false,
                });
              }
              text = `Promise tracked ✅ "${params.title}" — due ${fmtWhen(promise.dueAt)}, I'll pre-check ${fmtWhen(preCheck)} (id ${promise.id})`;
              details = { groupId, promiseId: promise.id };
            } catch (error) {
              text = `ERROR: ${error instanceof Error ? error.message : String(error)}`;
              details = { groupId: "", promiseId: "" };
            }
          }
          return { content: [{ type: "text", text }], details };
        },
      });

      pi.registerTool({
        name: "promise_keep",
        label: "Keep promise",
        description: "Mark a promise as fulfilled — removes it and its pre-check.",
        parameters: Type.Object({
          id: Type.String({ description: "Promise id (from promise_make or schedule_list)" }),
          note: Type.Optional(Type.String({ description: "How it was fulfilled" })),
        }),
        async execute(_tcid, params) {
          const job = scheduler.get(params.id);
          if (!job || !job.groupId) {
            const c = scheduler.cancel(params.id);
            return { content: [{ type: "text", text: c ? "Removed." : "No promise matches that id." }], details: {} };
          }
          let n = 0;
          for (const j of scheduler.list(agentId)) {
            if (j.groupId === job.groupId) {
              scheduler.cancel(j.id);
              n++;
            }
          }
          return { content: [{ type: "text", text: `Promise kept 🎉${params.note ? ` (${params.note})` : ""} — removed ${n} item(s).` }], details: {} };
        },
      });

      pi.registerTool({
        name: "schedule_list",
        label: "List schedule",
        description: "List your pending scheduled items, soonest first.",
        parameters: Type.Object({}),
        async execute() {
          const jobs = scheduler.list(agentId, { includePaused: true }).filter((j) => !j.internal);
          if (!jobs.length) {
            return { content: [{ type: "text", text: "Nothing scheduled." }], details: {} };
          }
          const lines = jobs.slice(0, 30).map((j) => {
            // Causal trace for the last occurrence (bd pibot-0xpf.5): run identity and, for
            // direct delivery, the message the transport actually sent. An agent-composed
            // digest has no receipt here — distinguish that from "nothing was delivered".
            const trace = j.lastRunId
              ? ` — last run ${j.lastRunId}${j.lastAttemptAt ? ` ${fmtWhen(j.lastAttemptAt)}` : ""}${j.lastReceipt?.messageId !== undefined ? `, msg ${j.lastReceipt.messageId}` : ""}${j.lastReceipt?.evidence ? ` (${j.lastReceipt.evidence})` : ""}`
              : "";
            // Canonical absolute time and stored recurrence (bd pibot-cida): never leave the
            // weekday or "biweekly" to be inferred from a relative time or from prose.
            return `- [${j.id}]${j.status === "paused" ? " PAUSED" : ""} ${j.title} — ${fmtWhen(j.dueAt)}${j.repeat ? " ↻" : ""} [${fmtAbsolute(j.dueAt, j.digest?.timeZone)}; ${fmtRecurrence(j.repeat)}]${j.wake === "important" ? " (!)" : ""}${j.detail ? ` — ${j.detail}` : ""}${j.status === "paused" && j.lastDeliveryError ? ` — last error: ${j.lastDeliveryError}` : ""}${trace}`;
          });
          // A schedule records WHEN the agent wakes or a ping is sent. No schedule field
          // carries owner approval, so a listed item is never an approved publication slot.
          lines.push(SCHEDULE_NOT_APPROVAL_NOTE);
          return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
        },
      });

      pi.registerTool({
        name: "schedule_resume",
        label: "Resume schedule",
        description: "Resume an automatically paused schedule after its delivery problem has been fixed.",
        parameters: Type.Object({
          id: Type.String({ description: "Paused schedule id, prefixes allowed" }),
        }),
        async execute(_tcid, params) {
          const job = scheduler.resume(params.id);
          if (!job) return { content: [{ type: "text", text: `No paused schedule matching "${params.id}".` }], details: {} };
          return { content: [{ type: "text", text: `Resumed "${job.title}" (${job.id}).` }], details: {} };
        },
      });

      pi.registerTool({
        name: "schedule_cancel",
        label: "Cancel schedule",
        description: "Cancel a scheduled item by id (see schedule_list).",
        parameters: Type.Object({
          id: Type.String({ description: "Schedule id, prefixes allowed" }),
        }),
        async execute(_tcid, params) {
          const job = scheduler.cancel(params.id);
          if (!job) return { content: [{ type: "text", text: `No pending schedule matching "${params.id}".` }], details: {} };
          return { content: [{ type: "text", text: `Cancelled "${job.title}" (${job.id}).` }], details: {} };
        },
      });

      pi.registerTool({
        name: "snooze",
        label: "Snooze rhythm",
        description: [
          `Snooze EVERYTHING: the heartbeat rhythm and all normal scheduled items pause until the time passes.`,
          `Use when the user asks to snooze / pause / go quiet. "important" items still fire.`,
        ].join(" "),
        parameters: Type.Object({
          duration: Type.String({ description: 'How long to snooze, e.g. "2h", "until tomorrow", "30m", "evening"' }),
          reason: Type.Optional(Type.String({ description: "Optional reason, e.g. 'focus block', 'sleeping'" })),
        }),
        async execute(_tcid, params) {
          let until = parseDuration(params.duration);
          let whenText = params.duration;
          if (until == null) {
            const parsed = parseWhen(params.duration.replace(/^until\s+/, "in ").replace(/^tomorrow$/, "tomorrow 09:00"));
            if (!parsed) {
              return { content: [{ type: "text", text: `ERROR: could not understand snooze duration "${params.duration}".` }], details: {} };
            }
            until = parsed.dueAt;
          }
          const quietEnd = nextQuietEnd(deps.getQuietHours?.());
          const st = scheduler.snooze(agentId, Date.now() + until, params.reason, quietEnd ?? undefined);
          return {
            content: [{ type: "text", text: `Snoozed everything until ${fmtWhen(st.until)}${params.reason ? ` (${params.reason})` : ""}. Important items still come through.` }],
            details: {},
          };
        },
      });
    },
  };
}

function jobIsInternal(kind: string): boolean {
  return kind === "heartbeat";
}
