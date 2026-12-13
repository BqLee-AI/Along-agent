import type { OfficeEvidence } from '../office-connectors/public.js';
import type { SourceInput } from './model.js';

export const hour = 3_600_000;
export const dateLeads = [48 * hour, 6 * hour, hour, 0];
export const discoveryBatch = 16;
const verificationBudget = 30_000;

export function calendarCheckpoints(evidence: OfficeEvidence[], now: Date, pending: Date | null) {
  const through = +now;
  const since = pending ? +pending : Infinity;
  const due = new Map<string, Date>();
  let next = Infinity;
  for (const row of evidence) {
    if (!row.event) continue;
    const start = Date.parse(row.event.startsAt);
    let latest = -Infinity;
    for (const lead of dateLeads) {
      const at = start - lead;
      if (at > through && at < next) next = at;
      if (at >= since && at <= through) latest = Math.max(latest, at);
    }
    if (Number.isFinite(latest)) due.set(row.sourceId, new Date(latest));
  }
  return { next: Number.isFinite(next) ? new Date(next) : null, due };
}

export function evidenceBatch(
  evidence: OfficeEvidence[],
  offset: number,
  related: ReadonlySet<string>,
) {
  if (evidence.length <= discoveryBatch) return prioritize(evidence, related);
  const primary = evidence.slice(offset, offset + discoveryBatch);
  const primaryIds = new Set(primary.map(({ sourceId }) => sourceId));
  const terms = new Set(
    primary.flatMap((row) => row.title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []),
  );
  const neighbours = evidence.flatMap((row) => {
    if (primaryIds.has(row.sourceId)) return [];
    const title = row.title.toLowerCase();
    if (related.has(row.sourceId)) return [{ row, score: Infinity }];
    let score = row.kind === 'calendar' ? 1 : 0;
    for (const term of terms) if (term.length >= 2 && title.includes(term)) score++;
    return score > 0 ? [{ row, score }] : [];
  });
  neighbours.sort((a, b) => b.score - a.score);
  // Keep the cursor on the original source order, and reserve the start of the
  // inference budget for the evidence needed by this reply or deadline.
  const selected = [...primary, ...neighbours.slice(0, 6).map(({ row }) => row)];
  return prioritize(selected, related);
}

function prioritize(rows: OfficeEvidence[], related: ReadonlySet<string>) {
  if (!related.size) return rows;
  const preferred = new Map(
    rows.filter((row) => related.has(row.sourceId)).map((row) => [row.sourceId, row]),
  );
  return [
    ...[...related].flatMap((id) => {
      const row = preferred.get(id);
      return row ? [row] : [];
    }),
    ...rows.filter((row) => !related.has(row.sourceId)),
  ];
}

// Keep the model's selected source indexes bound to exact visible blocks. Distribute
// a UTF-8 budget across sources rather than let one very long original crowd the rest out.
export function packSources(evidence: OfficeEvidence[]) {
  const out: Array<{ ref: OfficeEvidence; text: SourceInput }> = [];
  let remaining = verificationBudget;
  for (const ref of evidence) {
    const metadata = {
      kind: ref.kind,
      title: ref.title.slice(0, 180),
      event: ref.event,
      observedAt: ref.observedAt,
      modifiedAt: ref.modifiedAt,
    };
    const base = Buffer.byteLength(JSON.stringify(metadata)) + 32;
    const share = Math.min(4600, Math.max(350, Math.floor(verificationBudget / evidence.length)));
    if (remaining < base + 80) break;
    const paragraphs: SourceInput['paragraphs'] = [];
    let left = Math.max(80, Math.min(share, remaining) - base);
    for (const block of ref.paragraphs) {
      const id = block.id;
      if (id.length > 360) continue;
      let text = block.text.slice(0, Math.min(2600, left));
      if (!text.trim()) continue;
      let size = Buffer.byteLength(JSON.stringify({ id, text })) + 1;
      if (size > left) {
        text = text.slice(0, Math.max(0, Math.floor((text.length * (left - 25)) / size))).trimEnd();
        size = Buffer.byteLength(JSON.stringify({ id, text })) + 1;
      }
      if (!text || size > left) break;
      paragraphs.push({ id, text });
      left -= size;
      remaining -= size;
      if (left < 80) break;
    }
    remaining -= base;
    out.push({ ref, text: { ...metadata, paragraphs } });
  }
  return out;
}

export type Packed = ReturnType<typeof packSources>;
