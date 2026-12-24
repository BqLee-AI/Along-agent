import type { Pool, PoolClient } from 'pg';
import { stateConflict } from '../../platform/errors.js';
import type { PersonalBot } from '../bots/public.js';
import type { readSharedMemory, readSharedMemoryOverview } from '../memory/public.js';
import type { requestAccountInference } from '../model-providers/public.js';
import { calendarNotices, noticePrompt } from './calendar-notices.js';
import type { Packed } from './evidence.js';
import { bindDecisions, type BoundDecision, type ReplyWork } from './grounding.js';
import {
  calendarJudgementPrompt,
  draftReviewPrompt,
  parseDraftReview,
  parseJudgement,
  parseReplyPatch,
  judgementPrompt,
  replyDraftPrompt,
  replyPatchPrompt,
  type Intent,
  type Judgement,
  type Matter,
  type ReplyPatch,
  type PendingReply,
  type ServiceSettings,
  type Snapshot,
} from './model.js';

const minute = 60_000;

export class RejectedFeedback extends Error {
  constructor(readonly receipt: PendingReply) {
    super('本人回复未通过模型校验。');
  }
}

export async function inferDecisions(input: {
  pool: Pool;
  settings: ServiceSettings;
  infer: typeof requestAccountInference;
  verify: () => Promise<void>;
  authorize: (client: PoolClient) => Promise<void>;
  packed: Packed;
  reply?: ReplyWork;
  snapshot: Snapshot;
  trigger: Intent[];
  acceptedReplies: PendingReply[];
  hasRelatedMatters: boolean;
  bots: PersonalBot[];
  prior: ReadonlyArray<{ waitingFor?: string }>;
  matters: Matter[];
  memoryOverview: Awaited<ReturnType<typeof readSharedMemoryOverview>> | null;
  memory: Awaited<ReturnType<typeof readSharedMemory>> | null | undefined;
}) {
  const {
    pool,
    settings,
    infer,
    verify,
    authorize,
    packed,
    reply,
    snapshot,
    trigger,
    acceptedReplies,
    hasRelatedMatters,
    bots,
    prior,
    matters,
    memoryOverview,
    memory,
  } = input;
  const owner = settings.owner_id;
  const activeMaterial = packed.length || snapshot.memory || reply;
  let assessment: Judgement = { decisions: [] };
  let decisions: BoundDecision[] = [];
  let patch: Extract<ReplyPatch, { mode: 'patch' }> | undefined;
  let ordinary = settings.policy.ordinary;
  let interruptWhen = settings.policy.interruptWhen;
  if (activeMaterial) {
    await verify();
    const calendarOnly =
      settings.policy.calendar &&
      !settings.policy.document &&
      !settings.policy.email &&
      !settings.policy.memory &&
      !settings.policy.draft;
    const firstNotice =
      calendarOnly &&
      trigger.includes('approaching') &&
      !reply &&
      !acceptedReplies.length &&
      !hasRelatedMatters;
    if (firstNotice) {
      const raw = await infer(pool, {
        ownerId: owner,
        binding: settings.binding,
        purpose: 'service',
        featureSource: 'proactive_service',
        system: noticePrompt,
        shortOutput: true,
        material: JSON.stringify({
          now: settings.clock,
          ordinary: settings.policy.ordinary,
          interruptWhen: settings.policy.interruptWhen,
          bots: bots.map(({ config }) => [
            config.name,
            config.role.slice(0, 140),
            config.instructions.slice(0, 90),
          ]),
          events: packed.map(({ text }) => ({
            title: text.title,
            start: text.event?.startsAt,
            minutesToStart: text.event
              ? (Date.parse(text.event.startsAt) - settings.clock.getTime()) / minute
              : null,
            paragraphs: text.paragraphs.map((p) => p.text),
          })),
        }),
        authorize,
      });
      assessment = calendarNotices(raw, packed, bots);
    } else {
      if (reply) {
        const rawPatch = await infer(pool, {
          ownerId: owner,
          binding: settings.binding,
          purpose: 'service',
          featureSource: 'proactive_service',
          system: replyPatchPrompt,
          shortOutput: true,
          material: JSON.stringify({
            target: { status: reply.target.status, waitingFor: prior[0]?.waitingFor },
            privateDraftAllowed: settings.policy.draft,
            reply: reply.receipt.text,
          }),
          authorize,
        });
        const parsed = parseReplyPatch(rawPatch);
        if (!parsed.ok) {
          console.warn('proactive reply patch rejected', parsed.diagnostic);
          throw new RejectedFeedback(reply.receipt);
        }
        const update = parsed.value;
        if (update.mode === 'unhandled') throw new RejectedFeedback(reply.receipt);
        if (
          update.interruptionPreference &&
          !reply.receipt.text.includes(update.interruptionPreference)
        )
          throw new RejectedFeedback(reply.receipt);
        ordinary = update.ordinaryPreference ?? ordinary;
        interruptWhen = update.interruptionPreference ?? interruptWhen;
        if (update.mode === 'patch') patch = update;
        else if (!settings.policy.draft) throw stateConflict('本人未开启私人草稿。');
      }
      if (!patch) {
        const material = JSON.stringify({
          triggers: trigger,
          now: settings.clock.toISOString(),
          privateDraftAllowed: settings.policy.draft,
          ordinary: settings.policy.ordinary,
          interruptWhen: settings.policy.interruptWhen,
          bots: bots.map(({ id, config: { name, role, introduction, instructions } }) => ({
            id,
            name: name.slice(0, 60),
            role: role.slice(0, 140),
            introduction: introduction.slice(0, 60),
            instructions: instructions.slice(0, 90),
          })),
          sources: packed.map(({ text }, source) => ({
            ...text,
            source,
            paragraphs: text.paragraphs.map((block, paragraph) => ({
              paragraph,
              text: block.text,
            })),
          })),
          memoryTopics: memoryOverview?.topics ?? [],
          relevantMemory: memory?.entries ?? [],
          ...(reply
            ? {
                target: prior[0],
                reply: reply.receipt.text,
                acceptedReplies: acceptedReplies.map(({ text }) => text),
              }
            : {
                prior,
                acceptedReplies: acceptedReplies.map(({ matter_id, text }) => ({
                  priorIndex: matters.findIndex(({ id }) => id === matter_id),
                  text,
                })),
              }),
        });
        const raw = await infer(pool, {
          ownerId: owner,
          binding: settings.binding,
          purpose: 'service',
          featureSource: 'proactive_service',
          system: reply
            ? replyDraftPrompt
            : calendarOnly
              ? calendarJudgementPrompt
              : judgementPrompt,
          shortOutput: calendarOnly && !reply,
          material,
          authorize,
        });
        const parsed = parseJudgement(raw);
        if (!parsed.ok) {
          console.warn('proactive judgement rejected', parsed.diagnostic);
          throw stateConflict('模型未返回可复核的主动事项判定。');
        }
        assessment = parsed.value;
      }
    }
    if (
      reply &&
      !patch &&
      (assessment.decisions.length !== 1 ||
        assessment.decisions[0]?.action !== 'prepare' ||
        !assessment.decisions[0].draft)
    )
      throw stateConflict('模型未能准备本人回复要求的私人草稿。');
    if (assessment.ordinaryPreference || assessment.interruptionPreference)
      throw stateConflict('提醒偏好只能来自本人回复更新。');
    decisions = bindDecisions(assessment, settings, packed, bots, matters, reply);
    const drafts = settings.policy.draft
      ? decisions.flatMap(({ decision, citations, target }, index) => {
          if (!decision.draft || decision.action !== 'prepare') return [];
          return [
            {
              index,
              title: decision.title,
              draft: decision.draft,
              waitingFor: decision.waitingFor,
              citations,
              replies: [
                ...(reply ? [reply.receipt.text] : []),
                ...acceptedReplies
                  .filter((entry) => entry.matter_id === target?.id)
                  .map(({ text }) => text),
              ],
            },
          ];
        })
      : [];
    if (drafts.length) {
      await verify();
      const rawReview = await infer(pool, {
        ownerId: owner,
        binding: settings.binding,
        purpose: 'service',
        featureSource: 'proactive_service',
        system: draftReviewPrompt,
        material: JSON.stringify({ drafts, relevantMemory: memory?.entries ?? [] }),
        authorize,
      });
      const review = parseDraftReview(
        rawReview,
        drafts.map(({ index }) => index),
      );
      if (!review.ok) {
        console.warn('proactive draft review rejected', review.diagnostic);
        throw stateConflict('私人草稿未通过核对，未发布。');
      }
    }
  }
  return { decisions, patch, ordinary, interruptWhen };
}
