import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  DRAFT_APPROVE_OPTION,
  DRAFT_VERDICT_OPTIONS,
  buildDraftPresentation,
  classifyDraftVerdict,
  draftReviewDigest,
  draftReviewQuestionKey,
  renderDraftReviewText,
  type DraftFormat,
  type DraftReferenceInput,
} from "../core/draft-review.js";
import type { QuestionAnswer, QuestionSpec } from "../core/questions.js";
import type { ChatRef } from "../core/types.js";

export type DraftAskFn = ((spec: QuestionSpec) => Promise<QuestionAnswer | null>) & {
  /** durable answer lookup riding on the ask hook (bd pibot-47lc) */
  answerFor?: (questionKey: string) => QuestionAnswer | undefined;
  /** whether a logical question was ever presented (bounds the single correction) */
  wasAsked?: (questionKey: string) => boolean;
};

export interface DraftReviewPluginDeps {
  agentId: string;
  /** the chat this session serves */
  chat: ChatRef;
  /** original invoking owner chat for a delegated turn; the question is asked there */
  deliveryChat?: ChatRef;
  /** QuestionBus hook (CapabilityContext.ask) — the durable, deduping owner-question route */
  ask: DraftAskFn;
  /**
   * Durable answer reader (QuestionBus.answerFor). Defaults to `ask.answerFor`. Used ONLY to prove
   * that the generation-0 review of this revision was reported unreadable before a bounded corrected
   * re-presentation is allowed. Absent = the corrected path is refused (fail closed).
   */
  readOwnerAnswer?: (questionKey: string) => QuestionAnswer | undefined;
  /**
   * Whether a logical key was ever presented (any status). Bounds the single corrected
   * re-presentation even when its verdict never arrived. Defaults to `ask.wasAsked`; absent means a
   * presented-but-unanswered correction cannot be detected and a second attempt is refused only
   * once an answer is recorded (fail closed on the safe side).
   */
  wasAsked?: (questionKey: string) => boolean;
}

const REFERENCE_SCHEMA = Type.Object({
  kind: Type.Union([Type.Literal("file"), Type.Literal("url"), Type.Literal("message")], {
    description: 'Supplementary provenance for the draft. Only "url" is accepted; a local file path or a chat message id is not openable from the chat and is refused.',
  }),
  value: Type.String({ description: "An http(s) URL the owner can open" }),
  protocol: Type.Optional(Type.String({ description: 'For a "message" reference: the id namespace, exactly "bot_api" or "mtproto". Ignored — message references are refused; include the draft text instead' })),
  chat: Type.Optional(Type.String({ description: 'For a "message" reference: the chat the message id belongs to. Ignored — message references are refused' })),
});

const chatKeyOf = (chat: ChatRef): string => `${chat.transport}:${chat.chatId}`;

/**
 * Shared plugin: artifact-aware DRAFT REVIEW with a bounded approval lifecycle (bd pibot-47lc).
 *
 * This is the host route for "review this exact draft and tell me whether to publish it". It is
 * NOT a generic clarifying question: the review copy (bounded body or an openable reference) is
 * shown in the message, the verdict is a small fixed option set rendered as inline buttons, and
 * approval is derived structurally from the one approving option — never from wording.
 *
 * Lifecycle guarantees come from the existing QuestionBus/QuestionStore, reused rather than
 * duplicated:
 *   - the question key is agent + target chat + action + content revision, so an unchanged review
 *     re-attaches to its pending lifecycle (no second ping) and a changed draft gets a new key
 *     (an old approval never covers new text);
 *   - a timeout is "no consent" and is never re-armed by re-asking unchanged;
 *   - a missing/unreadable draft suspends verdict collection and the ONE bounded corrected
 *     re-presentation is a distinct generation; there is no automatic re-ask loop.
 */
export function draftReviewPlugin(deps: DraftReviewPluginDeps): InlineExtension {
  const targetChat = deps.deliveryChat ?? deps.chat;
  const targetChatKey = chatKeyOf(targetChat);

  return {
    name: "draft-review",
    factory: (pi) => {
      pi.registerTool({
        name: "draft_review",
        label: "Draft review",
        description: [
          `Ask the owner to review ONE exact draft and decide whether to proceed with an explicit action (publish, send, post).`,
          `Use this — not a generic ask_user question — for any request for a verdict on one specific draft or whether to publish it, even when the message is terse such as "…verdict?" or "publish post107?".`,
          `Always pass the COMPLETE readable draft text as "body" — that exact text is what the owner reads and approves. A "reference" is supplementary provenance only (an http(s) url the owner can open); a local file path, a chat message id, a raw message number, or an API receipt is NOT a readable review copy and is refused before any verdict is asked.`,
          `The drafted text must fit one readable message; shorten it rather than relying on a reference to carry the rest.`,
          `The action ("publish to the channel") is REQUIRED. Approval is granted ONLY when the owner taps "${DRAFT_APPROVE_OPTION}"; a typed reply (even a yes-like word or a number), a timeout, or a free-text reply is feedback, never consent.`,
          `If the owner answers "Can't see the draft", the verdict is suspended. Do not ask for publication again for that revision: re-present the SAME revision ONCE with corrected:true and a readable body, then wait for the verdict.`,
          `A changed draft (different body or reference) is a NEW revision and needs its own approval; never reuse an earlier approval for it.`,
        ].join(" "),
        parameters: Type.Object({
          action: Type.String({ description: 'The concrete action being approved, e.g. "publish this post to the X channel"' }),
          body: Type.String({ description: "The COMPLETE readable draft text the owner reviews and approves. Required — a reference cannot stand in for it." }),
          reference: Type.Optional(REFERENCE_SCHEMA),
          revision: Type.Optional(Type.String({ description: "Optional caller-stable revision id (max 80 chars). The content hash is still folded in, so changed text never inherits an old approval." })),
          format: Type.Optional(Type.Union([Type.Literal("plain"), Type.Literal("rich")], { description: 'Requested presentation. "rich" is downgraded to the readable plain-text + inline-button surface; richer media is never sent automatically for review.' })),
          corrected: Type.Optional(Type.Boolean({ description: "Set true ONLY for the single bounded corrected re-presentation after the owner reports the draft is unreadable. It is refused if the draft was not reported unreadable, and a second corrected attempt is refused." })),
        }),
        async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }> {
          const corrected = params.corrected === true;
          const pres = buildDraftPresentation({
            action: params.action,
            body: params.body,
            reference: params.reference as DraftReferenceInput | undefined,
            revision: params.revision,
            format: params.format as DraftFormat | undefined,
            corrected,
          });
          if (!pres.ok) {
            // Fail honestly, before any verdict question: the owner cannot review nothing.
            return {
              content: [{ type: "text" as const, text: `Draft review not started: ${pres.reason}. Do not ask for approval until you can show the complete readable draft text.` }],
              details: { ok: false as const, reason: pres.reason },
            };
          }

          const digest = draftReviewDigest({ agentId: deps.agentId, chatKey: targetChatKey, action: pres.action, contentKey: pres.contentKey! });
          const generation: 0 | 1 = corrected ? 1 : 0;
          const questionKey = draftReviewQuestionKey(digest, generation);

          // Generation 1 is only valid as a repair of a generation-0 review the owner already
          // reported as unreadable, and only ONCE. If generation 1 was ALREADY presented (answered,
          // or left unanswered), a second corrected request is refused — no skip, no correction
          // loop. A resumed identical request for an ALREADY-ANSWERED generation 1 replays the
          // recorded verdict instead of erroring (bd pibot-47lc review finding 5).
          const readOwnerAnswer = deps.readOwnerAnswer ?? deps.ask.answerFor;
          const wasAsked = deps.wasAsked ?? deps.ask.wasAsked;
          let replayed: QuestionAnswer | undefined;
          if (corrected) {
            replayed = readOwnerAnswer?.(questionKey);
            if (replayed === undefined) {
              // Never presented a corrected review for this revision yet: require the unreadable report.
              if (wasAsked?.(questionKey)) {
                return {
                  content: [{ type: "text" as const, text: "Corrected re-presentation refused: a corrected review of this revision was already presented. Present the draft once and wait for the verdict." }],
                  details: { ok: false as const, reason: "not-a-repair" },
                };
              }
              const prior = readOwnerAnswer?.(draftReviewQuestionKey(digest, 0));
              if (!prior || classifyDraftVerdict(prior) !== "unreadable") {
                return {
                  content: [{ type: "text" as const, text: "Corrected re-presentation refused: this revision was not reported unreadable. Present the draft once and wait for the verdict." }],
                  details: { ok: false as const, reason: "not-a-repair" },
                };
              }
            }
          }

          const spec: QuestionSpec = {
            text: renderDraftReviewText(pres, { corrected }),
            options: [...DRAFT_VERDICT_OPTIONS],
            kind: "approval",
            approveOption: DRAFT_APPROVE_OPTION,
            questionKey,
            poll: false,
            // A typed reply must never collapse into an option: "Publish? No, do not publish" or a
            // bare "1" is corrective feedback, not a verdict. Approval requires the explicit button
            // tap (or a poll vote) the contract allows. bd pibot-47lc review finding 1.
            textOptionMatch: false,
            // one readable review per message; do not wait forever on a draft review
            timeoutMs: 30 * 60_000,
          };
          let answer: QuestionAnswer | null = replayed ?? null;
          let err: string | null = null;
          if (!replayed) {
            try {
              answer = await deps.ask(spec);
            } catch (e) {
              err = String(e);
            }
          }
          if (err !== null) {
            return { content: [{ type: "text" as const, text: `ERROR asking for the draft review: ${err}` }], details: { ok: false as const, reason: "ask-failed" } };
          }

          const verdict = classifyDraftVerdict(answer);
          const base = { ok: true as const, verdict, revision: pres.displayRevision, action: pres.action, corrected, questionKey };
          const ownerText = answer && answer.index < 0 && !answer.timedOut && !answer.replaced && !answer.spoken ? answer.choice : undefined;

          switch (verdict) {
            case "approved":
              return {
                content: [{ type: "text" as const, text: `Owner APPROVED "${pres.action}" for revision ${pres.displayRevision}. Proceed with exactly that action on this revision; a later change needs a new review.` }],
                details: { ...base },
              };
            case "unreadable":
              return {
                content: [{ type: "text" as const, text: `The owner cannot see the draft. Verdict collection is suspended for revision ${pres.displayRevision}. Do NOT ask for publication again: re-present this SAME revision once with corrected:true and a readable body (or an openable reference), then wait.` }],
                details: { ...base },
              };
            case "changes":
              return {
                content: [{ type: "text" as const, text: `Owner requested CHANGES for revision ${pres.displayRevision}. Revise the draft; a changed draft is a new revision and needs its own review. Do not publish.` }],
                details: { ...base },
              };
            case "feedback":
              return {
                content: [{ type: "text" as const, text: `Owner replied with feedback instead of choosing a verdict: "${ownerText}". This is NOT approval. Revise the draft and present the new revision; do not publish.` }],
                details: { ...base, feedback: ownerText },
              };
            case "timeout":
              return {
                content: [{ type: "text" as const, text: `No verdict within the timeout. That is NOT consent — do not publish. Do not automatically re-ask the unchanged revision; wait for an explicit re-review request.` }],
                details: { ...base },
              };
            case "superseded":
              return {
                content: [{ type: "text" as const, text: "A newer question replaced this draft review. Do not treat it as an answer or as approval; wait for the owner." }],
                details: { ...base },
              };
            case "spoken":
              return {
                content: [{ type: "text" as const, text: "The owner is on a live voice call and cannot tap the review buttons. Read the draft verdict question out loud and end your turn; their next spoken message is the answer. Do not infer approval." }],
                details: { ...base },
              };
            case "declined":
              return {
                content: [{ type: "text" as const, text: `Owner DECLINED "${pres.action}" for revision ${pres.displayRevision}. Do not publish or repeat the same request.` }],
                details: { ...base },
              };
            default:
              return {
                content: [{ type: "text" as const, text: "No usable verdict was recorded. Do not publish; report the state and wait for the owner." }],
                details: { ...base },
              };
          }
        },
      });
    },
  };
}
