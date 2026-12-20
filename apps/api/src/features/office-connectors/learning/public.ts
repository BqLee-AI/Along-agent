import type { Pool, PoolClient } from 'pg';
import { withSystemClient } from '../../../db/transaction.js';
import { notReady } from '../../../platform/errors.js';
import { ownerReadySql } from '../../../platform/scheduling/fairness.js';
import { activeOwnerIds } from '../../identity/public.js';
import { backgroundRunningSql } from '../../oversight/public.js';
import { readOwnerFeishuBotConfig } from '../feishu/connections/bot.js';
import { deviceAuth, type DeviceCheck, type DeviceStart } from './device-auth.js';
import {
  feishuClient,
  loadConfig,
  type FeishuConfig,
  type Purpose,
  type Transport,
} from './feishu.js';
import {
  grantStore,
  deleteUnconfiguredGrant,
  readConnectedOfficePurposes,
  type Viewer,
} from './grant-store.js';
import { oauth, type OAuthResult } from './oauth.js';
import { roots, type LearningRootAccess } from './roots.js';
import { sources } from './sources.js';
import { syncDue } from './sync.js';
import { standingReads, type StandingOfficeAccess } from './standing-read.js';
import { evidence, type LearningEvidenceAccess } from './verify.js';

export { eligibleLocalOfficeEvidence, verifyLocalOfficeEvidence } from './verify.js';
export { readConnectedOfficePurposes };
export type { EvidenceEligibility, EvidenceRef, OfficeEvidence, OfficeKind } from './sources.js';
export type { OfficeLearningStatus, RootPage } from './roots.js';
export type OfficeLearningConfig = FeishuConfig;

export type { StandingOfficeProof, StandingOfficeSource } from './standing-read.js';
export interface OfficeLearning
  extends LearningRootAccess, LearningEvidenceAccess, StandingOfficeAccess {
  begin(viewer: Viewer, purpose: Purpose): Promise<{ authorizationUrl: string }>;
  finish(
    viewer: Viewer,
    state: string,
    code: string | null,
    rejected: boolean,
  ): Promise<OAuthResult>;
  startDevice(viewer: Viewer, purpose: Purpose): Promise<DeviceStart>;
  checkDevice(viewer: Viewer, attemptId: string): Promise<DeviceCheck>;
  disconnect(viewer: Viewer, purpose: Purpose): Promise<{ upstreamRevoked: boolean | null }>;
  runDue(limit?: number): Promise<number>;
}

function buildOfficeLearning(
  pool: Pool,
  config: OfficeLearningConfig | null,
  request?: Transport,
  onConnected?: (ownerId: string, purpose: Purpose) => Promise<void>,
  requireOwnerBotApp = false,
  onlyOwner?: string,
): OfficeLearning {
  const remoteClient = config ? feishuClient(config, request) : null;
  const remote = remoteClient ? sources(remoteClient) : null;
  const bindings = config && remoteClient ? grantStore(pool, config, remoteClient) : null;
  const browser =
    config && remoteClient && remote
      ? oauth(pool, config, remoteClient, remote, onConnected, requireOwnerBotApp)
      : null;
  const device =
    config && remoteClient && browser
      ? deviceAuth(pool, config, remoteClient, browser, onConnected, requireOwnerBotApp)
      : null;
  return {
    ...roots(pool, config, bindings, remote),
    ...evidence(pool, config, bindings, remote, request === undefined),
    ...standingReads(pool, config, bindings, remote),
    async begin(viewer, purpose) {
      if (!browser) throw notReady('Feishu learning is not configured');
      return browser.begin(viewer, purpose);
    },
    async finish(viewer, state, code, rejected) {
      return browser ? browser.finish(viewer, state, code, rejected) : 'temporary_failure';
    },
    async startDevice(viewer, purpose) {
      if (!device) throw notReady('Feishu learning is not configured');
      return device.startDevice(viewer, purpose);
    },
    async checkDevice(viewer, attemptId) {
      return device ? device.checkDevice(viewer, attemptId) : { status: 'temporary_failure' };
    },
    async disconnect(viewer, purpose) {
      return bindings
        ? bindings.disconnect(viewer, purpose)
        : deleteUnconfiguredGrant(pool, viewer, purpose);
    },
    async runDue(limit = 4) {
      return bindings && config && remote
        ? syncDue(pool, config.appId, bindings, remote, limit, onlyOwner)
        : 0;
    },
  };
}

export function createOfficeLearning(
  pool: Pool,
  config: OfficeLearningConfig | null = loadConfig(),
  request?: Transport,
  onConnected?: (ownerId: string, purpose: Purpose) => Promise<void>,
): OfficeLearning {
  if (config) return buildOfficeLearning(pool, config, request, onConnected);

  // When deployment-wide FEISHU_APP_ID/SECRET are not set, dynamically reuse each owner's
  // own paired Feishu bot app credentials (feishu_bot_connections) so personal Feishu and
  // Feishu bot operate as a single unified connection with zero extra env setup.
  const forOwner = async (ownerId: string, db: Pool | PoolClient = pool) =>
    buildOfficeLearning(
      pool,
      await readOwnerFeishuBotConfig(db, ownerId),
      request,
      onConnected,
      true,
      ownerId,
    );

  const dynamicVerifyEvidence: OfficeLearning['verifyEvidence'] = async (
    ownerId,
    ref,
    signal,
    beforeRequest,
    purpose,
  ) => (await forOwner(ownerId)).verifyEvidence(ownerId, ref, signal, beforeRequest, purpose);

  const dynamicVerifyEvidenceReadOnly: NonNullable<
    OfficeLearning['verifyEvidenceReadOnly']
  > = async (ownerId, ref, signal) =>
    (await forOwner(ownerId)).verifyEvidenceReadOnly!(ownerId, ref, signal);

  return {
    status: async (viewer) => (await forOwner(viewer.ownerId)).status(viewer),
    browse: async (viewer, kind, parent, page) =>
      (await forOwner(viewer.ownerId)).browse(viewer, kind, parent, page),
    addRoot: async (viewer, selection) =>
      (await forOwner(viewer.ownerId)).addRoot(viewer, selection),
    removeRoot: async (viewer, id) => (await forOwner(viewer.ownerId)).removeRoot(viewer, id),
    begin: async (viewer, purpose) => (await forOwner(viewer.ownerId)).begin(viewer, purpose),
    finish: async (viewer, state, code, rejected) =>
      (await forOwner(viewer.ownerId)).finish(viewer, state, code, rejected),
    startDevice: async (viewer, purpose) =>
      (await forOwner(viewer.ownerId)).startDevice(viewer, purpose),
    checkDevice: async (viewer, attemptId) =>
      (await forOwner(viewer.ownerId)).checkDevice(viewer, attemptId),
    disconnect: async (viewer, purpose) =>
      (await forOwner(viewer.ownerId)).disconnect(viewer, purpose),
    readSourceStamp: async (ownerId, kind) =>
      (await forOwner(ownerId)).readSourceStamp(ownerId, kind),
    verifyLocalSourceStamps: async (client, ownerId, expected) =>
      (await forOwner(ownerId, client)).verifyLocalSourceStamps(client, ownerId, expected),
    listEvidence: async (ownerId, kind, beforeRequest) =>
      (await forOwner(ownerId)).listEvidence(ownerId, kind, beforeRequest),
    readEvidence: async (ownerId, ref, beforeRequest) =>
      (await forOwner(ownerId)).readEvidence(ownerId, ref, beforeRequest),
    verifyEvidence: dynamicVerifyEvidence,
    createVerificationSession(options) {
      const readOnly = Boolean(options?.readOnly);
      // Preserve test or caller overrides such as `{ ...office, verifyEvidence: stub }`
      // instead of bypassing the overridden verifier with a fresh session.
      if (readOnly) {
        if (this.verifyEvidenceReadOnly !== dynamicVerifyEvidenceReadOnly) {
          return {
            verifyEvidence: (ownerId, ref, signal) =>
              this.verifyEvidenceReadOnly?.(ownerId, ref, signal) ?? Promise.resolve('unavailable'),
          };
        }
      } else if (this.verifyEvidence !== dynamicVerifyEvidence) {
        return this;
      }
      const sessions = new Map<string, Promise<Pick<OfficeLearning, 'verifyEvidence'>>>();
      return {
        async verifyEvidence(ownerId, ref, signal, beforeRequest, purpose) {
          let session = sessions.get(ownerId);
          if (!session) {
            session = forOwner(ownerId).then((ownerService) =>
              ownerService.createVerificationSession
                ? ownerService.createVerificationSession(options)
                : ownerService,
            );
            sessions.set(ownerId, session);
          }
          return (await session).verifyEvidence(ownerId, ref, signal, beforeRequest, purpose);
        },
      };
    },
    verifyEvidenceReadOnly: dynamicVerifyEvidenceReadOnly,
    eligibleLocalEvidence: async (client, ownerId, refs) =>
      (await forOwner(ownerId, client)).eligibleLocalEvidence!(client, ownerId, refs),
    verifyLocalEvidence: async (client, ownerId, refs) =>
      (await forOwner(ownerId, client)).verifyLocalEvidence(client, ownerId, refs),
    listStandingSources: async (client, ownerId) =>
      (await forOwner(ownerId, client)).listStandingSources(client, ownerId),
    freezeStandingSource: async (client, ownerId, choice) =>
      (await forOwner(ownerId, client)).freezeStandingSource(client, ownerId, choice),
    assertStandingSource: async (client, ownerId, source) =>
      (await forOwner(ownerId, client)).assertStandingSource(client, ownerId, source),
    readStandingSource: async (ownerId, source, authorize) =>
      (await forOwner(ownerId)).readStandingSource(ownerId, source, authorize),
    verifyStandingSource: async (ownerId, source, proof, authorize, purpose) =>
      (await forOwner(ownerId)).verifyStandingSource(ownerId, source, proof, authorize, purpose),
    async runDue(limit = 4) {
      // Exclude currently background-paused owners before LIMIT and paginate across all
      // remaining eligible owners so paused or skipped owners can never starve others.
      const batchSize = Math.max(limit * 4, 16);
      const excluded: string[] = [];
      let processed = 0;
      while (processed < limit) {
        const { rows } = await withSystemClient(pool, (client) =>
          client.query<{ owner_id: string }>(
            `SELECT c.owner_id
             FROM feishu_bot_connections c
             JOIN office_learning_roots r ON r.owner_id=c.owner_id
             JOIN office_learning_grants g ON g.owner_id=r.owner_id AND g.purpose=r.purpose
             WHERE c.app_id IS NOT NULL AND c.secret_ciphertext IS NOT NULL
               AND c.owner_id IN (${activeOwnerIds})
               AND NOT (c.owner_id = ANY($2::uuid[]))
               AND ${ownerReadySql('c.owner_id', 'office-learning')}
               AND ${backgroundRunningSql('c.owner_id')}
               AND g.status='connected' AND g.app_id=c.app_id
               AND r.due_at<=clock_timestamp()
               AND g.refresh_expires_at>clock_timestamp()
               AND (r.lease_until IS NULL OR r.lease_until<=clock_timestamp())
             GROUP BY c.owner_id
             ORDER BY min(r.due_at) ASC, c.owner_id ASC
             LIMIT $1`,
            [batchSize, excluded],
          ),
        );
        if (!rows.length) break;
        for (const { owner_id } of rows) {
          excluded.push(owner_id);
          if (processed >= limit) break;
          const ownerService = await forOwner(owner_id);
          processed += await ownerService.runDue(1);
        }
      }
      return processed;
    },
  };
}
