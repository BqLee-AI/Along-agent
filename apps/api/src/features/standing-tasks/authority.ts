import type { StandingActionProposalPolicy } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError, isUuid } from '../../platform/errors.js';
import { lockPersonalBot } from '../bots/public.js';
import {
  assertStandingMemory,
  freezeStandingMemory,
  readAccountInferenceGrant,
  readStandingMemory,
  verifyStandingMemory,
  type StandingMemoryRef,
} from '../memory/public.js';
import { readModelGrantRevision, type AccountInferenceBinding } from '../model-providers/public.js';
import { lockActiveChannelBinding, readActiveChannelBindingId } from '../channels/public.js';
import { BackgroundPausedError } from '../oversight/public.js';
import {
  assertCalendarWriteGrant,
  readActiveCalendarWriteGrant,
  type ActiveCalendarWriteGrantOption,
  type OfficeLearning,
  type StandingOfficeProof,
  type StandingOfficeSource,
} from '../office-connectors/public.js';
import {
  assertEmailWriteGrant,
  listActiveEmailWriteGrants,
  type ActiveEmailWriteGrantOption,
  type StandingEmailAccess,
  type StandingEmailProof,
  type StandingEmailSource,
} from '../email-connectors/public.js';
import type { Material } from './basis.js';

export type SourceChoice = { kind: 'document' | 'calendar' | 'memory' | 'email'; id: string };
export type Destination = AccountInferenceBinding;
export type AuthoritySnapshot = {
  botId: string;
  botRevision: number;
  botName: string;
  destination: Destination;
  destinationEpoch: string;
  modelGrantRevision: string;
  wechatBindingId: string | null;
  office: StandingOfficeSource[];
  memory: StandingMemoryRef[];
  email?: StandingEmailSource[];
  actionProposalPolicy?: StandingActionProposalPolicy;
};
/** Exact read identities/versions for Feishu & email. Memory evidence and revisions are exact in the snapshot. */
export type AuthorityProof = {
  office: StandingOfficeProof[];
  email?: StandingEmailProof[];
};
type SourceOption = SourceChoice & { label: string; url?: string };
export type StandingAuthorityOptions = {
  sources: SourceOption[];
  destination: (Destination & { providerName: string }) | null;
  wechatAvailable: boolean;
  writeGrants?: {
    emailSend: ActiveEmailWriteGrantOption[];
    calendarWrite: ActiveCalendarWriteGrantOption | null;
  };
};
type Guard = () => Promise<void>;
type StandingRead = {
  material: Material[];
  proof: AuthorityProof;
  /** Host-structured email message segments aligned 1:1 with `proof.email` (P0-05). */
  emailMessageSegments?: Array<Array<{ uid: number; text: string }>>;
};
type WechatBinding = { platform_user_id: string; credential_ciphertext: string };
type Confirm = {
  botId: string;
  sources: readonly SourceChoice[];
  delivery: 'conversation' | 'brief' | 'wechat';
  destination: Destination;
  actionProposalPolicy?: StandingActionProposalPolicy;
};
export type StandingOffice = Pick<
  OfficeLearning,
  | 'listStandingSources'
  | 'freezeStandingSource'
  | 'assertStandingSource'
  | 'readStandingSource'
  | 'verifyStandingSource'
  | 'eligibleLocalEvidence'
  | 'verifyLocalEvidence'
  | 'verifyEvidence'
>;

const memoryId = 'account-memory';
const materialLimit = 40 * 1024; // Bounded JSON; leave space for the separately approved scope and output.

export class StandingAuthorityError extends ApplicationError {
  constructor(
    readonly kind: 'access' | 'unavailable',
    message: string,
    details?: unknown,
  ) {
    super(
      kind === 'access' ? 403 : 503,
      kind === 'access' ? 'FORBIDDEN' : 'NOT_READY',
      message,
      details,
    );
  }
}

function access(message = '常事的授权已变更，请重新确认。'): never {
  throw new StandingAuthorityError('access', message);
}

function unavailable(message: string, details?: unknown): never {
  throw new StandingAuthorityError('unavailable', message, details);
}

async function checked<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof BackgroundPausedError) throw error;
    if (!(error instanceof ApplicationError) || error instanceof StandingAuthorityError)
      throw error;
    if (['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode))
      access(error.message);
    if (error.errorCode === 'NOT_READY') unavailable(error.message, error.details);
    throw error;
  }
}

function sameDestination(a: Destination, b: Destination) {
  return (
    a.provider_id === b.provider_id && a.model_id === b.model_id && a.version_id === b.version_id
  );
}

function assertProof(snapshot: AuthoritySnapshot, { office, email = [] }: AuthorityProof) {
  const snapshotEmail = snapshot.email ?? [];
  if (
    office.length !== snapshot.office.length ||
    snapshot.office.some((source, index) => {
      const proof = office[index];
      return proof?.id !== source.id || proof.kind !== source.kind;
    }) ||
    email.length !== snapshotEmail.length ||
    snapshotEmail.some((source, index) => {
      const proof = email[index];
      return (
        proof?.id !== source.id ||
        proof.kind !== 'email' ||
        proof.connectionId !== source.connectionId ||
        proof.connectionGrantRevision !== source.connectionGrantRevision ||
        proof.folderGrantRevision !== source.folderGrantRevision ||
        proof.folderName !== source.folderName
      );
    })
  )
    access();
}

export interface StandingAuthority {
  options(client: PoolClient, ownerId: string): Promise<StandingAuthorityOptions>;
  freeze(client: PoolClient, ownerId: string, input: Confirm): Promise<AuthoritySnapshot>;
  assertLocal(client: PoolClient, ownerId: string, snapshot: AuthoritySnapshot): Promise<void>;
  assertWechat(
    client: PoolClient,
    ownerId: string,
    snapshot: AuthoritySnapshot,
  ): Promise<WechatBinding | null>;
  read(ownerId: string, snapshot: AuthoritySnapshot, authorize: Guard): Promise<StandingRead>;
  verifyLive(
    ownerId: string,
    snapshot: AuthoritySnapshot,
    proof: AuthorityProof,
    authorize?: Guard,
    purpose?: 'execution' | 'disclosure',
  ): Promise<void>;
  verifyLocal(
    client: PoolClient,
    ownerId: string,
    snapshot: AuthoritySnapshot,
    proof: AuthorityProof,
  ): Promise<void>;
}

export function createStandingAuthority(
  pool: Pool,
  office: StandingOffice,
  email?: StandingEmailAccess,
): StandingAuthority {
  async function requireBot(client: PoolClient, ownerId: string, botId: string) {
    const bot = isUuid(botId) ? await lockPersonalBot(client, ownerId, botId) : null;
    if (!bot || bot.read_only) access('所选 Bot 不再可用。');
    return bot;
  }

  async function currentGrant(client: PoolClient, ownerId: string) {
    const grant = await readAccountInferenceGrant(client, ownerId);
    if (!grant) return null;
    const revision = await readModelGrantRevision(client, ownerId, grant.binding);
    return revision ? { ...grant, revision } : null;
  }

  async function assertWritePolicy(
    client: PoolClient,
    ownerId: string,
    policy?: StandingActionProposalPolicy,
  ) {
    if (!policy?.enabled) return;
    if (policy.allowedActions.includes('email_send')) {
      if (
        !policy.emailWriteConnectionId ||
        !policy.emailWriteGrantRevision ||
        !(await assertEmailWriteGrant(
          client,
          ownerId,
          policy.emailWriteConnectionId,
          policy.emailWriteGrantRevision,
        ))
      ) {
        access('所选 SMTP 发信授权已变更或失效，请重新确认。');
      }
    }
    if (policy.allowedActions.includes('feishu_calendar_upsert')) {
      if (
        !policy.calendarWriteConnectionId ||
        !policy.calendarWriteGrantRevision ||
        !(await assertCalendarWriteGrant(
          client,
          ownerId,
          policy.calendarWriteConnectionId,
          policy.calendarWriteGrantRevision,
        ))
      ) {
        access('所选飞书日历写授权已变更或失效，请重新确认。');
      }
    }
  }

  async function local(
    client: PoolClient,
    ownerId: string,
    snapshot: AuthoritySnapshot,
    options?: { includeWritePolicy?: boolean },
  ) {
    const grant = await currentGrant(client, ownerId);
    if (
      !grant ||
      !sameDestination(grant.binding, snapshot.destination) ||
      grant.epoch !== snapshot.destinationEpoch ||
      grant.revision !== snapshot.modelGrantRevision
    )
      access();
    const bot = await requireBot(client, ownerId, snapshot.botId);
    if (bot.revision !== snapshot.botRevision) access('所选 Bot 已变更，请重新确认。');
    // Memory can lock its exact chat or office evidence; take locks in the same order as freeze.
    await assertStandingMemory(client, ownerId, snapshot.memory, office);
    for (const source of snapshot.office)
      await office.assertStandingSource(client, ownerId, source);
    for (const source of snapshot.email ?? []) {
      if (!email) access('个人邮箱连接器暂不可用。');
      await email.assertStandingSource(client, ownerId, source);
    }
    if (options?.includeWritePolicy) {
      await assertWritePolicy(client, ownerId, snapshot.actionProposalPolicy);
    }
  }

  function guard(ownerId: string, snapshot: AuthoritySnapshot, authorize?: Guard): Guard {
    const deadline = AbortSignal.timeout(45_000);
    return async () => {
      if (deadline.aborted) unavailable('未能在时限内核对常事资料。');
      if (authorize) await authorize();
      else await withOwnerTransaction(pool, ownerId, (client) => local(client, ownerId, snapshot));
    };
  }

  return {
    async options(client: PoolClient, ownerId: string) {
      const grant = await currentGrant(client, ownerId);
      const sources: SourceOption[] = [
        ...(await office.listStandingSources(client, ownerId)),
        ...(email ? await email.listStandingSources(client, ownerId) : []),
      ];
      if (grant) sources.push({ kind: 'memory', id: memoryId, label: '账号记忆' });
      const emailSend = await listActiveEmailWriteGrants(client, ownerId);
      const calendarWrite = await readActiveCalendarWriteGrant(client, ownerId);
      return {
        sources,
        destination: grant ? { ...grant.binding, providerName: grant.providerName } : null,
        wechatAvailable: Boolean(await readActiveChannelBindingId(client, ownerId, 'wechat_ilink')),
        writeGrants: { emailSend, calendarWrite },
      };
    },
    async freeze(client: PoolClient, ownerId: string, input: Confirm): Promise<AuthoritySnapshot> {
      return checked(async () => {
        const grant = await currentGrant(client, ownerId);
        if (!grant || !sameDestination(grant.binding, input.destination))
          access('请重新确认当前可用的模型目的地。');
        const bot = await requireBot(client, ownerId, input.botId);
        const keys = new Set(input.sources.map(({ kind, id }) => `${kind}:${id}`));
        if (
          !keys.size ||
          keys.size !== input.sources.length ||
          input.sources.some(({ kind, id }) => kind === 'memory' && id !== memoryId)
        )
          access('请选择有效且不重复的资料。');
        const memory = keys.has(`memory:${memoryId}`)
          ? await freezeStandingMemory(
              client,
              { ownerId, botId: bot.id, binding: grant.binding },
              office,
            )
          : [];
        const selected: StandingOfficeSource[] = [];
        const selectedEmail: StandingEmailSource[] = [];
        // Each choice is an implicit read capability only; never use a Bot/chat tool allowlist.
        for (const { kind, id } of input.sources) {
          if (kind === 'email') {
            if (!email) access('个人邮箱连接器暂不可用。');
            selectedEmail.push(await email.freezeStandingSource(client, ownerId, { kind, id }));
          } else if (kind !== 'memory') {
            selected.push(await office.freezeStandingSource(client, ownerId, { kind, id }));
          }
        }
        const wechatBindingId =
          input.delivery === 'wechat'
            ? await readActiveChannelBindingId(client, ownerId, 'wechat_ilink')
            : null;
        if (
          input.delivery === 'wechat' &&
          (!wechatBindingId ||
            !(await lockActiveChannelBinding(client, ownerId, 'wechat_ilink', wechatBindingId)))
        )
          access('请先绑定本人的微信。');
        await assertWritePolicy(client, ownerId, input.actionProposalPolicy);
        return {
          botId: bot.id,
          botRevision: bot.revision,
          botName: bot.config.name,
          destination: grant.binding,
          destinationEpoch: grant.epoch,
          modelGrantRevision: grant.revision,
          wechatBindingId,
          office: selected,
          memory,
          email: selectedEmail,
          ...(input.actionProposalPolicy
            ? { actionProposalPolicy: input.actionProposalPolicy }
            : {}),
        };
      });
    },
    async assertLocal(client: PoolClient, ownerId: string, snapshot: AuthoritySnapshot) {
      await checked(() => local(client, ownerId, snapshot, { includeWritePolicy: true }));
    },
    async assertWechat(client: PoolClient, ownerId: string, snapshot: AuthoritySnapshot) {
      if (snapshot.wechatBindingId === null) return null;
      return lockActiveChannelBinding(client, ownerId, 'wechat_ilink', snapshot.wechatBindingId);
    },
    async read(ownerId: string, snapshot: AuthoritySnapshot, authorize: Guard) {
      return checked(async () => {
        const check = guard(ownerId, snapshot, authorize);
        await check();
        const memories = await withOwnerTransaction(pool, ownerId, async (client) => {
          await local(client, ownerId, snapshot);
          return readStandingMemory(client, ownerId, snapshot.memory);
        });
        const material: Material[] = [];
        const proof: AuthorityProof = { office: [], email: [] };
        const emailMessageSegments: Array<Array<{ uid: number; text: string }>> = [];
        let bytes = 2;
        const append = (item: Material) => {
          bytes += Buffer.byteLength(JSON.stringify(item)) + (material.length ? 1 : 0);
          if (bytes > materialLimit) unavailable('资料超出常事可完整核对的范围。');
          material.push(item);
        };
        for (const source of snapshot.office) {
          const result = await office.readStandingSource(ownerId, source, check);
          proof.office.push(result.proof);
          append(result.material);
        }
        // Share remaining per-connection message budget across multiple folders of the
        // same email connection within a single standing run (P0-4).
        const emailConnectionBudgets = new Map<string, number>();
        for (const source of snapshot.email ?? []) {
          if (!email) access('个人邮箱连接器暂不可用。');
          const remaining = emailConnectionBudgets.get(source.connectionId);
          const result = await email.readStandingSource(
            ownerId,
            source,
            check,
            remaining !== undefined ? { maxMessagesRemaining: remaining } : undefined,
          );
          const startingBudget =
            remaining !== undefined
              ? Math.min(remaining, result.effectiveMaxMessages)
              : result.effectiveMaxMessages;
          emailConnectionBudgets.set(
            source.connectionId,
            Math.max(0, startingBudget - result.fetchedCount),
          );
          proof.email!.push(result.proof);
          emailMessageSegments.push(result.messageSegments ?? []);
          append(result.material);
        }
        await verifyStandingMemory(ownerId, snapshot.memory, office, check);
        for (const { title, scope, summary } of memories) {
          append({
            source: `账号记忆：${title}`,
            text: [title, scope, summary].filter(Boolean).join('\n'),
          });
        }
        await check();
        await withOwnerTransaction(pool, ownerId, (client) => local(client, ownerId, snapshot));
        return { material, proof, emailMessageSegments };
      });
    },
    async verifyLive(
      ownerId: string,
      snapshot: AuthoritySnapshot,
      proof: AuthorityProof,
      authorize?: Guard,
      purpose: 'execution' | 'disclosure' = 'execution',
    ) {
      await checked(async () => {
        assertProof(snapshot, proof);
        const check = guard(ownerId, snapshot, authorize);
        await check();
        for (const [index, source] of snapshot.office.entries()) {
          await office.verifyStandingSource(ownerId, source, proof.office[index]!, check, purpose);
        }
        for (const [index, source] of (snapshot.email ?? []).entries()) {
          if (!email) access('个人邮箱连接器暂不可用。');
          await email.verifyStandingSource(ownerId, source, proof.email![index]!, check, purpose);
        }
        await verifyStandingMemory(ownerId, snapshot.memory, office, check);
        await check();
      });
    },
    async verifyLocal(
      client: PoolClient,
      ownerId: string,
      snapshot: AuthoritySnapshot,
      proof: AuthorityProof,
    ) {
      assertProof(snapshot, proof);
      await checked(() => local(client, ownerId, snapshot));
    },
  };
}
