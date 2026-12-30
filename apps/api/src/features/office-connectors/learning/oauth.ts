import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerRead, withOwnerTransaction } from '../../../db/transaction.js';
import { recordSecurityAuditEvent } from '../../../platform/audit/security-audit.js';
import { activeOwnerIds, lockViewerAccess } from '../../identity/public.js';
import { ApplicationError, forbidden } from '../../../platform/errors.js';
import { assertWithinResourceQuota, isBillingEnabled } from '../../entitlements/public.js';
import { encryptCredential } from '../../model-providers/public.js';
import { oauthVerifierPurpose, openOAuthVerifier } from '../credential-bindings.js';
import { authorizationUrl, type TokenGrant } from '../feishu/user-oauth.js';
import {
  digest,
  FeishuError,
  officeLearningPath,
  scopes,
  type FeishuClient,
  type FeishuConfig,
  type Purpose,
} from './feishu.js';
import {
  LocalAccessChanged,
  lockIdentity,
  readGrant,
  reserveAuthorization,
  saveGrant,
  type Grant,
  type Viewer,
} from './grant-store.js';
import { countFeishuLearningRoots } from './roots.js';
import type { Candidate, LearningSources } from './sources.js';

export type OAuthResult =
  | 'connected'
  | 'denied'
  | 'expired'
  | 'wrong_identity'
  | 'permission_denied'
  | 'temporary_failure';
export type DiscoveredRoot = { kind: 'wiki' | 'drive'; id: string; title: string };
type Admission = {
  identity: { open_id: string; name: string };
  calendar: Candidate | null;
};
export type AdmitOutcome = {
  status: OAuthResult;
  committedRevision?: string;
  committedSourceStamp?: string;
  initialDocuments?: boolean;
};
const maxAutoWikiPages = 5;
const maxAutoWikiSpaces = 100;
export const authorizationFailure = (error: unknown): OAuthResult =>
  error instanceof FeishuError
    ? error.reason === 'permission_denied' || error.reason === 'missing_scope'
      ? 'permission_denied'
      : error.reason === 'reconnect'
        ? 'expired'
        : 'temporary_failure'
    : 'temporary_failure';

async function discoverDocumentRoots(
  remote: LearningSources,
  token: string,
): Promise<DiscoveredRoot[]> {
  const discovered: DiscoveredRoot[] = [];
  const seenWiki = new Set<string>();
  // Auto-mount personal My Space root when Drive metadata access is granted so scanning starts immediately.
  // Use drivePicker (page_size=200) because real Feishu drive/v1/files rejects/ignores page_size=1.
  try {
    await remote.drivePicker(token, '');
    discovered.push({ kind: 'drive', id: '', title: '我的云盘' });
  } catch (error) {
    if (error instanceof LocalAccessChanged) throw error;
    // Drive root may be unavailable on restricted tenants or minimal test fixtures; continue with Wiki spaces.
  }
  try {
    let page: string | undefined;
    for (
      let index = 0;
      index < maxAutoWikiPages && discovered.length < maxAutoWikiSpaces;
      index++
    ) {
      const result = await remote.wikiPicker(token, page);
      for (const space of result.items) {
        if (seenWiki.has(space.id) || discovered.length >= maxAutoWikiSpaces) continue;
        seenWiki.add(space.id);
        discovered.push({ kind: 'wiki', id: space.id, title: space.title.trim() || '飞书知识库' });
      }
      if (!result.next || result.next === page) break;
      page = result.next;
    }
  } catch (error) {
    if (error instanceof LocalAccessChanged) throw error;
    // Keep any already-discovered roots rather than failing the OAuth connection.
  }
  return discovered;
}

export function oauth(
  pool: Pool,
  config: FeishuConfig,
  feishu: FeishuClient,
  remote: LearningSources,
  onConnected?: (ownerId: string, purpose: Purpose) => Promise<void>,
  requireOwnerBotApp = false,
) {
  async function loadAdmission(
    purpose: Purpose,
    grant: TokenGrant,
    signal?: AbortSignal,
  ): Promise<Admission> {
    const identity = await feishu.identity(grant.access_token, signal);
    const boundedRemote = signal ? remote.withGuard(async () => {}, signal) : remote;
    const calendar =
      purpose === 'calendar' ? await boundedRemote.primary(grant.access_token) : null;
    return { identity, calendar };
  }

  async function populateInitialDocumentRoots(
    owner: string,
    committedRevision: string,
    committedSourceStamp: string,
    accessToken: string,
  ): Promise<void> {
    // Guard every discovery HTTP call & retry against local revocation or explicit scope edits
    // so disconnecting the bot or modifying roots stops remote reads immediately.
    const guardedRemote = remote.withGuard(async () => {
      const check = await withOwnerRead(pool, owner, (client) =>
        client.query(
          `SELECT 1 FROM office_learning_grants
           WHERE owner_id=$1 AND purpose='documents' AND status='connected'
             AND app_id=$2 AND revision=$3 AND source_stamp=$4
             AND refresh_expires_at>clock_timestamp()
             AND owner_id IN (${activeOwnerIds})`,
          [owner, config.appId, committedRevision, committedSourceStamp],
        ),
      );
      if (check.rowCount !== 1) throw new LocalAccessChanged();
    });
    // Run root discovery AFTER committing the validated grant so slow Wiki pagination can
    // never exceed the 35s device-auth polling lease and discard an already-issued token.
    let discovered: DiscoveredRoot[];
    try {
      discovered = await discoverDocumentRoots(guardedRemote, accessToken);
    } catch (error) {
      if (error instanceof LocalAccessChanged) return;
      throw error;
    }
    if (!discovered.length) return;
    await withOwnerTransaction(pool, owner, async (client) => {
      const current = await readGrant(client, owner, 'documents');
      if (
        current?.status !== 'connected' ||
        current.app_id !== config.appId ||
        current.revision !== committedRevision ||
        current.source_stamp !== committedSourceStamp
      )
        return;
      const existing = await client.query(
        `SELECT 1 FROM office_learning_roots WHERE owner_id=$1 AND purpose='documents' LIMIT 1`,
        [owner],
      );
      if (existing.rowCount !== 0) return;
      let populated = false;
      for (const root of discovered) {
        try {
          await assertWithinResourceQuota(
            client,
            owner,
            'maxFeishuLearningRoots',
            countFeishuLearningRoots,
          );
        } catch (error) {
          // Auto-mount remains best effort. Preserve the connection and roots
          // already selected when the plan quota is exhausted.
          if (error instanceof ApplicationError && error.errorCode === 'BUDGET_EXCEEDED') break;
          throw error;
        }
        await client.query(
          `INSERT INTO office_learning_roots(owner_id,purpose,kind,remote_id,title,status,due_at)
           VALUES ($1,'documents',$2,$3,$4,'pending',clock_timestamp())
           ON CONFLICT (owner_id,kind,remote_id) DO UPDATE SET title=excluded.title`,
          [owner, root.kind, root.id, root.title],
        );
        populated = true;
      }
      if (!populated) return;
      await client.query(
        `UPDATE office_learning_grants SET source_stamp=gen_random_uuid()
         WHERE owner_id=$1 AND purpose='documents' AND revision=$2 AND source_stamp=$3`,
        [owner, committedRevision, committedSourceStamp],
      );
    });
  }

  async function admit(
    client: PoolClient,
    owner: string,
    purpose: Purpose,
    row: Grant,
    grant: TokenGrant,
    { identity, calendar }: Admission,
  ): Promise<AdmitOutcome> {
    if (requireOwnerBotApp) {
      // Revalidate the owner's paired bot under lockIdentity so concurrent bot removal
      // can never allow stale credentials from a removed app to be published.
      const paired = await client.query(
        `SELECT 1 FROM feishu_bot_connections
         WHERE owner_id=$1 AND app_id=$2 AND secret_ciphertext IS NOT NULL`,
        [owner, config.appId],
      );
      if (paired.rowCount !== 1) return { status: 'expired' };
    }
    const mismatch = await client.query(
      `SELECT 1 FROM office_learning_grants WHERE owner_id=$1
       AND app_id=$2 AND open_id IS NOT NULL AND open_id<>$3 LIMIT 1`,
      [owner, config.appId, identity.open_id],
    );
    if (mismatch.rowCount) return { status: 'wrong_identity' };
    const isFreshApp = row.app_id === null || row.app_id !== config.appId;
    if (row.app_id !== null && row.app_id !== config.appId)
      await client.query('DELETE FROM office_learning_roots WHERE owner_id=$1 AND purpose=$2', [
        owner,
        purpose,
      ]);
    if (calendar) {
      if (isBillingEnabled()) {
        const existing = await client.query(
          `SELECT 1 FROM office_learning_roots WHERE owner_id=$1 AND kind='calendar'`,
          [owner],
        );
        if (!existing.rowCount)
          await assertWithinResourceQuota(
            client,
            owner,
            'maxFeishuLearningRoots',
            countFeishuLearningRoots,
          );
      }
      await client.query(
        `DELETE FROM office_learning_roots WHERE owner_id=$1 AND kind='calendar' AND remote_id<>$2`,
        [owner, calendar.id],
      );
      await client.query(
        `INSERT INTO office_learning_roots(owner_id,purpose,kind,remote_id,title) VALUES ($1,'calendar','calendar',$2,$3)
        ON CONFLICT (owner_id,kind,remote_id) DO UPDATE SET title=excluded.title`,
        [owner, calendar.id, calendar.title],
      );
    }
    const saved = await saveGrant(client, config, owner, purpose, row, grant, identity);
    // Browser and device authorization share admission; routine token refreshes do not.
    if (saved)
      await recordSecurityAuditEvent(client, {
        eventType: 'credential.feishu',
        outcome: 'succeeded',
        ownerId: owner,
        actorId: owner,
        resourceType: 'office_learning_grant',
        resourceId: purpose,
        metadata: { action: 'authorize' },
      });
    await client.query(
      `UPDATE office_learning_roots SET status='pending', due_at=clock_timestamp(),
      lease_id=NULL, lease_until=NULL, scan_id=NULL, scan_cursor=NULL WHERE owner_id=$1 AND purpose=$2`,
      [owner, purpose],
    );
    await client.query(
      `DELETE FROM office_learning_evidence USING office_learning_roots r
      WHERE root_id=r.id AND r.owner_id=$1 AND r.purpose=$2`,
      [owner, purpose],
    );
    return {
      status: 'connected',
      committedRevision: saved?.revision,
      committedSourceStamp: saved?.sourceStamp,
      // Auto-populate accessible Drive & Wiki roots only on first connection to this app so
      // zero-click learning starts immediately, while an explicit empty-root selection is
      // preserved if the user reconnects the same app later.
      initialDocuments: purpose === 'documents' && isFreshApp,
    };
  }

  return {
    loadAdmission,
    admit,
    populateInitialDocumentRoots,
    async begin(viewer: Viewer, purpose: Purpose) {
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const stateHash = digest(state);
      const sealedVerifier = encryptCredential(
        config.key,
        viewer.ownerId,
        oauthVerifierPurpose(purpose, stateHash),
        verifier,
      );
      await withOwnerTransaction(pool, viewer.ownerId, async (client) => {
        if (requireOwnerBotApp) {
          if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId)))
            throw forbidden();
          await lockIdentity(client, viewer.ownerId);
          const paired = await client.query(
            `SELECT 1 FROM feishu_bot_connections
             WHERE owner_id=$1 AND app_id=$2 AND secret_ciphertext IS NOT NULL`,
            [viewer.ownerId, config.appId],
          );
          if (paired.rowCount !== 1) throw forbidden();
        }
        const { revision } = await reserveAuthorization(
          client,
          viewer,
          purpose,
          randomUUID(),
          config.appId,
        );
        await client.query(
          `DELETE FROM office_learning_device_attempts WHERE owner_id=$1 AND purpose=$2`,
          [viewer.ownerId, purpose],
        );
        await client.query(
          `INSERT INTO office_learning_oauth(owner_id,purpose,session_id,grant_revision,state_hash,verifier,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes')
          ON CONFLICT (owner_id,purpose) DO UPDATE SET session_id=excluded.session_id, grant_revision=excluded.grant_revision,
            state_hash=excluded.state_hash, verifier=excluded.verifier, expires_at=excluded.expires_at, consumed=false`,
          [viewer.ownerId, purpose, viewer.sessionId, revision, stateHash, sealedVerifier],
        );
      });
      return {
        authorizationUrl: authorizationUrl(
          config,
          officeLearningPath,
          scopes[purpose],
          state,
          digest(verifier),
        ),
      };
    },

    async finish(
      viewer: Viewer,
      state: string,
      code: string | null,
      rejected: boolean,
    ): Promise<OAuthResult> {
      const hash = digest(state);
      const attempt = await withOwnerTransaction(pool, viewer.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId))) return null;
        const {
          rows: [row],
        } = await client.query<{ purpose: Purpose; verifier: string }>(
          `UPDATE office_learning_oauth
          SET consumed=true WHERE owner_id=$1 AND session_id=$2 AND state_hash=$3 AND NOT consumed
          AND expires_at>clock_timestamp() RETURNING purpose, verifier`,
          [viewer.ownerId, viewer.sessionId, hash],
        );
        return row ?? null;
      });
      if (!attempt) return 'expired';
      if (rejected || !code) return rejected ? 'denied' : 'expired';
      try {
        const { purpose } = attempt;
        const verifier = openOAuthVerifier(
          config.key,
          viewer.ownerId,
          purpose,
          hash,
          attempt.verifier,
        );
        const grant = await feishu.exchange(purpose, code, verifier);
        const admission = await loadAdmission(purpose, grant);
        const outcome = await withOwnerTransaction(
          pool,
          viewer.ownerId,
          async (client): Promise<AdmitOutcome> => {
            if (!(await lockViewerAccess(client, viewer.ownerId, viewer.sessionId)))
              return { status: 'expired' };
            await lockIdentity(client, viewer.ownerId);
            const row = await readGrant(client, viewer.ownerId, purpose);
            const current = await client.query<{ grant_revision: string }>(
              `DELETE FROM office_learning_oauth WHERE owner_id=$1 AND purpose=$2
             AND session_id=$3 AND state_hash=$4 AND consumed AND expires_at>clock_timestamp()
             RETURNING grant_revision`,
              [viewer.ownerId, purpose, viewer.sessionId, hash],
            );
            const persisted = current.rows[0];
            if (
              current.rowCount !== 1 ||
              !persisted ||
              !row ||
              row.revision !== persisted.grant_revision ||
              row.authorization_app_id !== config.appId
            )
              return { status: 'expired' };
            return admit(client, viewer.ownerId, purpose, row, grant, admission);
          },
        );
        if (outcome.status === 'connected') {
          if (
            outcome.initialDocuments &&
            outcome.committedRevision &&
            outcome.committedSourceStamp
          ) {
            await populateInitialDocumentRoots(
              viewer.ownerId,
              outcome.committedRevision,
              outcome.committedSourceStamp,
              grant.access_token,
            ).catch(() => undefined);
          }
          await onConnected?.(viewer.ownerId, purpose).catch(() => undefined);
        }
        return outcome.status;
      } catch (error) {
        return authorizationFailure(error);
      }
    },
  };
}
