import { stateConflict } from '../../platform/errors.js';
import type { PersonalBot } from '../bots/public.js';
import type { Citation, Judgement, Matter, PendingReply, ServiceSettings } from './model.js';
import type { Packed } from './evidence.js';

function citationsFor(decision: Judgement['decisions'][number], packed: Packed): Citation[] {
  return decision.citations.map(({ source, paragraph }) => {
    const selected = packed[source];
    const block = selected?.text.paragraphs[paragraph];
    if (!selected || !block) throw stateConflict('主动事项的引文无法在当前来源定位。');
    const { sourceId, version, observedAt, modifiedAt, title, url } = selected.ref;
    // Persist only the authorized excerpt actually shown to the model.
    return {
      sourceId,
      version,
      observedAt,
      modifiedAt,
      title,
      url,
      paragraph: block.id,
      quote: block.text,
    };
  });
}

export type ReplyWork = { receipt: PendingReply; target: Matter };
export type BoundDecision = {
  decision: Judgement['decisions'][number];
  anchor: string;
  key: string;
  botId: string;
  citations: Citation[];
  target: Matter | undefined;
};

export function bindDecisions(
  assessment: Judgement,
  settings: ServiceSettings,
  packed: Packed,
  bots: PersonalBot[],
  matters: Matter[],
  reply: ReplyWork | undefined,
): BoundDecision[] {
  return assessment.decisions.map((decision) => {
    const citations = citationsFor(decision, packed);
    if (reply) {
      return {
        decision,
        citations,
        anchor: reply.target.anchor_source_id,
        key: reply.target.matter_key,
        botId: reply.target.bot_id,
        target: reply.target,
      };
    }
    const { anchor: anchorIndex, key, botId } = decision;
    if (anchorIndex === undefined || !key || !botId || !bots.some((bot) => bot.id === botId))
      throw stateConflict('主动事项选择了未知资料或 Bot。');
    const citedCalendar = decision.citations
      .map(({ source }) => packed[source]?.ref)
      .find((row) => row?.kind === 'calendar');
    const anchor =
      citedCalendar?.sourceId ??
      (anchorIndex === null
        ? (citations[0]?.sourceId ?? 'account-memory')
        : packed[anchorIndex]?.ref.sourceId);
    if (!anchor) throw stateConflict('主动事项选择了未知资料。');
    const bound = { decision, anchor, key, botId, citations };
    if (decision.priorIndex !== undefined) {
      const target = matters[decision.priorIndex];
      if (!target) throw stateConflict('主动事项引用了未知事项。');
      return { ...bound, target };
    }
    const exact = matters.find((row) => row.anchor_source_id === anchor && row.matter_key === key);
    if (exact) return { ...bound, target: exact };

    // A batch snapshot can include unrelated documents. Use the paragraphs the
    // decisions actually cited, and require corroboration before reusing an item.
    const points = new Set(
      citations.map(({ sourceId, paragraph }) => JSON.stringify([sourceId, paragraph])),
    );
    const grounded = points.size
      ? matters.filter((row) => {
          if (row.consent_id !== settings.consent_id) return false;
          const sameKey = row.matter_key === key;
          const sameTitle = row.result.title === decision.title;
          if (!sameKey && (!sameTitle || row.result.summary !== decision.summary)) return false;
          const oldPoints = row.result.citations.map(({ sourceId, paragraph }) =>
            JSON.stringify([sourceId, paragraph]),
          );
          // A revised obligation can retain its key and one cited paragraph while
          // the new notice replaces its title, anchor, deadline and other citations.
          if (sameKey) return oldPoints.some((point) => points.has(point));
          if (
            new Set(oldPoints).size !== points.size ||
            !oldPoints.every((point) => points.has(point))
          )
            return false;
          return (
            (row.deadline_at?.getTime() ?? null) ===
            (decision.deadline ? Date.parse(decision.deadline) : null)
          );
        })
      : [];
    if (grounded.length > 1) throw stateConflict('主动事项需要明确选择原事项。');
    return { ...bound, target: grounded[0] };
  });
}
