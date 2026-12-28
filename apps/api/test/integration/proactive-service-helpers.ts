import { randomUUID } from 'node:crypto';
import {
  createProactiveService,
  type ProactiveServiceOptions,
} from '../../src/features/proactive-service/public.js';
import type { OfficeEvidence } from '../../src/features/office-connectors/public.js';
import { runUnifiedChannelDeliveryTick } from '../../src/worker/channel-deliveries.js';
import { seedPersonalBot } from '../helpers/bot-conversation.js';
import { seedAdmittedSession, type IntegrationDatabase } from './setup.js';

export async function seedShipment(db: IntegrationDatabase, deadlineIn = 3_600_000) {
  const owner = await seedAdmittedSession(db.pool, { timezoneId: 'UTC' });
  const actor = { ownerId: owner.userId, sessionId: owner.sessionId };
  const bot = await seedPersonalBot(db.pool, owner.userId, {
    config: { name: '校对助理', role: '核对发货和收件安排', tool_ids: [], workspace_ids: [] },
  });
  const wechat = randomUUID();
  await db.pool.query(
    `INSERT INTO channel_bindings(id,owner_id,channel_kind,platform_user_id,credential_ciphertext,status)
     VALUES($1,$2,'wechat_ilink',$3,'fixture','active')`,
    [wechat, owner.userId, `fixture-${wechat}`],
  );
  const provider = {
    provider_id: randomUUID(),
    model_id: 'costed-model',
    version_id: randomUUID(),
  };
  const startsAt = Date.now() + deadlineIn;
  const deadline = new Date(startsAt).toISOString();
  const doc: OfficeEvidence = {
    kind: 'document',
    sourceId: 'packing',
    version: 'v1',
    permissionVersion: 'p1',
    title: '打包记录',
    url: null,
    observedAt: '2026-01-01T00:00:00Z',
    modifiedAt: null,
    paragraphs: [{ id: 'pack', text: '按新方式封箱；商务尚未确认收件地点。' }],
  };
  const event: OfficeEvidence = {
    ...doc,
    kind: 'calendar',
    sourceId: 'dispatch',
    title: '发货时间',
    event: { startsAt: deadline, endsAt: new Date(startsAt + 3_600_000).toISOString() },
    paragraphs: [{ id: 'date', text: '发货安排已经锁定。' }],
  };
  const sources = { documents: [doc], calendarVisible: true };
  const documentStamp = () => sources.documents.map((d) => `${d.sourceId}:${d.version}`).join('|');
  const calendarStamp = () => (sources.calendarVisible ? event.version : 'empty');
  const deliveries: string[] = [];
  const evidenceMatches = (
    ref: Pick<OfficeEvidence, 'sourceId' | 'version' | 'permissionVersion'>,
  ) => {
    const item =
      ref.sourceId === event.sourceId
        ? sources.calendarVisible
          ? event
          : undefined
        : sources.documents.find(({ sourceId }) => sourceId === ref.sourceId);
    return item?.version === ref.version && item.permissionVersion === ref.permissionVersion;
  };
  const office: Parameters<typeof createProactiveService>[1] = {
    readSourceStamp: async (_owner, kind) =>
      kind === 'calendar' ? calendarStamp() : documentStamp(),
    verifyLocalSourceStamps: async (_client, _owner, expected) =>
      expected.document === documentStamp() && expected.calendar === calendarStamp(),
    listEvidence: async (_owner, kind) =>
      kind === 'calendar' ? (sources.calendarVisible ? [event] : []) : sources.documents,
    verifyEvidence: async (_owner, ref) => (evidenceMatches(ref) ? 'eligible' : 'ineligible'),
    verifyLocalEvidence: async (_client, _owner, refs) => refs.every(evidenceMatches),
  };
  async function start(
    infer: NonNullable<ProactiveServiceOptions['infer']>,
    time?: ProactiveServiceOptions['time'],
  ) {
    const service = createProactiveService(db.pool, office, {
      readBinding: async () => provider,
      infer,
      time,
    });
    await service.saveSettings(actor, {
      destination: provider,
      policy: {
        enabled: true,
        document: true,
        calendar: true,
        memory: false,
        draft: true,
        channel: 'wechat',
        ordinary: 'timely',
      },
    });
    const origTick = service.tick.bind(service);
    return {
      ...service,
      async tick() {
        await origTick();
        await runUnifiedChannelDeliveryTick(db.pool, {
          proactiveService: service,
          send: async (_auth, _owner, _binding, _recipient, text) => {
            deliveries.push(text);
            return { status: 'unknown' };
          },
        });
      },
    };
  }
  async function wake() {
    await db.pool.query('UPDATE proactive_service_settings SET probe_at=now() WHERE owner_id=$1', [
      owner.userId,
    ]);
  }
  async function makeCalendarDue() {
    const { rows } = await db.pool.query<{ calendar_at: Date }>(
      `UPDATE proactive_service_settings SET calendar_at=now()-interval '1 second',probe_at=now()
         WHERE owner_id=$1 RETURNING calendar_at`,
      [owner.userId],
    );
    return rows[0]!.calendar_at;
  }
  async function readCheckpoint() {
    const { rows } = await db.pool.query<{
      calendar_at: Date | null;
      probe_at: Date;
      source_stamp: string | null;
      backed_off: boolean | null;
    }>(
      `SELECT calendar_at,probe_at,source_stamp,probe_at>last_failure_at AS backed_off
         FROM proactive_service_settings WHERE owner_id=$1`,
      [owner.userId],
    );
    return rows[0]!;
  }
  async function readMatters() {
    const { rows } = await db.pool.query<{
      id: string;
      conversation_id: string | null;
      draft_revision: number | null;
    }>('SELECT id,conversation_id,draft_revision FROM proactive_matters WHERE owner_id=$1', [
      owner.userId,
    ]);
    return rows;
  }
  return {
    actor,
    bot,
    doc,
    deadline,
    deliveries,
    start,
    wake,
    makeCalendarDue,
    readMatters,
    readCheckpoint,
    sources,
    office,
    provider,
  };
}

export async function pause(db: IntegrationDatabase, ownerId: string, expired = false) {
  await db.pool.query(
    `UPDATE users SET
       background_paused_since = clock_timestamp() - interval '1 minute',
       background_paused_until = CASE WHEN $2 THEN clock_timestamp() - interval '1 millisecond' END,
       background_resumed_at = NULL,
       background_pause_updated_at = clock_timestamp()
     WHERE id = $1`,
    [ownerId, expired],
  );
}

export function shipmentDecision(
  fixture: { bot: string; deadline: string },
  draft: string | null = null,
) {
  return JSON.stringify({
    decisions: [
      {
        key: 'oversight-shipment',
        anchor: 0,
        botId: fixture.bot,
        action: 'prepare',
        title: '发货材料核对',
        whyNow: '发货日期已定',
        summary: '请核对封箱材料',
        delivery: 'timely',
        affectsDeadline: true,
        material: true,
        deadline: fixture.deadline,
        reviewAt: null,
        waitingFor: null,
        draft,
        citations: [{ source: 0, paragraph: 0 }],
      },
    ],
  });
}
