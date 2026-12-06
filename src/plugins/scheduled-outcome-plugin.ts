import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { SCHEDULED_OUTCOME_VALUES, parseScheduledOutcome, type ScheduledOutcome, type ScheduledOutcomeRegistry } from "../core/scheduled-outcome.js";

export interface ScheduledOutcomePluginDeps {
  registry: ScheduledOutcomeRegistry;
  /** the agent + chat this session serves */
  agentId: string;
  chatKey: string;
}

/** One stable details shape so the SDK tool generic never drifts between branches. */
interface ScheduledOutcomeDetails {
  ok: boolean;
  outcome?: ScheduledOutcome;
  reason?: string;
}

/**
 * Host-level, not a capability (bd pibot-lv77): a scheduled work-item turn must be able to
 * say "nothing changed" as STRUCTURED data instead of prose the host would have to
 * string-match. Registered on every session so a cached session built before a schedule
 * fired still carries it; it refuses to record anything unless a scheduled turn is live
 * for this chat. The final delivery decision (suppress/keep) belongs to the host, not the
 * model — this tool only records the declared outcome.
 */
export function scheduledOutcomePlugin(deps: ScheduledOutcomePluginDeps): InlineExtension {
  return {
    name: "scheduled-outcome",
    factory: (pi) => {
      pi.registerTool({
        name: "scheduled_outcome",
        label: "Scheduled outcome",
        description: [
          `Declare the structured outcome of the scheduled work-item turn you are running now, exactly once, after doing the actual work.`,
          `Use "unchanged" ONLY for a successful run that found nothing new and needs no owner action — the owner is then not messaged.`,
          `Use "changed" for useful new output, "blocked" or "failed" for an actionable problem, and "decision" when the owner must choose.`,
          `pass a short \`note\` as the owner-facing line for changed/blocked/failed/decision when you are not composing a message of your own.`,
        ].join(" "),
        parameters: Type.Object({
          outcome: Type.String({ description: `One of: ${SCHEDULED_OUTCOME_VALUES.join(", ")}` }),
          note: Type.Optional(Type.String({ description: "One-line owner-facing reason (max 1000 chars). Required in practice for changed/blocked/failed/decision when you write no message." })),
        }),
        async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: ScheduledOutcomeDetails }> {
          const parsed = parseScheduledOutcome(params);
          if (!parsed.ok) {
            return { content: [{ type: "text" as const, text: `ERROR: ${parsed.reason}` }], details: { ok: false, reason: parsed.reason } };
          }
          const recorded = deps.registry.declare(deps.agentId, deps.chatKey, parsed.declaration!);
          if (!recorded.ok) {
            return { content: [{ type: "text" as const, text: `ERROR: ${recorded.reason}` }], details: { ok: false, reason: recorded.reason } };
          }
          const unchanged = parsed.declaration!.outcome === "unchanged";
          return {
            content: [{
              type: "text" as const,
              text: unchanged
                ? "Recorded: unchanged. This successful no-op stays internal — do not compose a message; end the turn."
                : `Recorded: ${parsed.declaration!.outcome}. This will surface to the owner once.`,
            }],
            details: { ok: true, outcome: parsed.declaration!.outcome },
          };
        },
      });
    },
  };
}
