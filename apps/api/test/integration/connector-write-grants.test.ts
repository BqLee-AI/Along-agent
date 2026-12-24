import { afterEach, describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { connect as tcpConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import pg from 'pg';
import {
  countEmailConnections,
  createEmailConnectorService,
  createEmailSendActionCapability,
  openEmailCredential,
  openEmailWriteCredential,
  rotateEmailCredentials,
  sealEmailCredential,
  sealEmailWriteCredential,
  type EmailReadProvider,
  type SmtpTransport,
} from '../../src/features/email-connectors/public.js';
import {
  createFeishuDocWriteCapability,
  createFeishuWriteClient,
  createOfficeWriteGrantStore,
  readConnectedOfficePurposes,
  rotateOfficeCredentials,
} from '../../src/features/office-connectors/public.js';
import { createOfficeWriteAuth } from '../../src/features/office-connectors/write/auth.js';
import { createExternalAction } from '../../src/features/approvals/external-actions/service.js';
import type { ExternalActionRow } from '../../src/features/approvals/external-actions/store.js';
import { encryptCredential } from '../../src/features/model-providers/public.js';
import { officeWriteGrantPurpose } from '../../src/features/office-connectors/credential-bindings.js';
import { withOwnerTransaction } from '../../src/db/transaction.js';
import { startSmtpStubServer, type SmtpStubHandle } from '../helpers/smtp-stub-server.js';
import { createIntegrationDatabase, databaseUrl, seedAdmittedSession } from './setup.js';

const run = databaseUrl ? describe : describe.skip;
const stubs: SmtpStubHandle[] = [];

afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.close();
});

function smtpTransportForStub(stub: SmtpStubHandle): SmtpTransport {
  return {
    async resolve(hostname) {
      if (hostname === stub.hostname) return [{ address: '127.0.0.1', family: 4 }];
      throw new Error(`unexpected host ${hostname}`);
    },
    allowTestLoopback: true,
    connectTls: ({ address, port, family, servername }) =>
      tlsConnect({
        host: address,
        port,
        family,
        servername,
        rejectUnauthorized: true,
        ca: [stub.cert],
      }),
    connectTcp: ({ address, port, family }) => tcpConnect({ host: address, port, family }),
    upgradeTls: ({ socket, servername }) =>
      tlsConnect({ socket, servername, rejectUnauthorized: true, ca: [stub.cert] }),
  };
}

run('0093 connector write grants, RLS, role guards, rotation, and isolation (PG16)', () => {
  it('enforces B2 FK RESTRICT, independent read/write revocation, identity change revoke, and full disconnect', async () => {
    const db = await createIntegrationDatabase();
    const prevKey = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    const key = Buffer.alloc(32, 5);
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = key.toString('base64');
    try {
      const session = await seedAdmittedSession(db.pool);
      const actor = { ownerId: session.userId, sessionId: session.sessionId };
      const stub = await startSmtpStubServer({
        mode: 'smtps',
        validUser: 'alice@example.com',
        validPassword: 'smtp-secret',
      });
      stubs.push(stub);

      const fakeImapProvider: EmailReadProvider = {
        kind: 'imap',
        async probeAndListFolders() {
          return {
            folders: [{ name: 'INBOX', displayName: 'INBOX', delimiter: '/', selectable: true }],
          };
        },
        async verifyFoldersAccessible() {
          return { uidValidities: { INBOX: 1 } };
        },
        async readFolders() {
          return { results: [] };
        },
      };
      const emailSvc = createEmailConnectorService(db.pool, {
        provider: fakeImapProvider,
        smtpTransport: smtpTransportForStub(stub),
      });

      const connId = randomUUID();
      const imapCipher = sealEmailCredential(
        key,
        {
          ownerId: session.userId,
          connectionId: connId,
          emailAddress: 'alice@example.com',
          imapHost: 'imap.example.com',
          imapPort: 993,
          tlsMode: 'imaps',
        },
        'imap-secret',
      );
      await withOwnerTransaction(db.pool, session.userId, async (client) => {
        await client.query(
          `INSERT INTO email_connections(owner_id,id,email_address,imap_host,imap_port,tls_mode,credential_ciphertext)
           VALUES($1,$2,'alice@example.com','imap.example.com',993,'imaps',$3)`,
          [session.userId, connId, imapCipher],
        );
      });

      const savedWrite = await emailSvc.write.upsert(actor, connId, {
        senderAddress: 'alice@example.com',
        smtpHost: stub.hostname,
        smtpPort: stub.port,
        tlsMode: 'smtps',
        credential: { action: 'replace', password: 'smtp-secret' },
      });
      expect(savedWrite.status).toBe('connected');
      expect(JSON.stringify(savedWrite)).not.toContain('smtp-secret');

      // B2: FK RESTRICT must block direct DELETE of email_connections while email_write_grants references it.
      await expect(
        db.pool.query('DELETE FROM email_connections WHERE owner_id=$1 AND id=$2', [
          session.userId,
          connId,
        ]),
      ).rejects.toThrow();

      // Independent SMTP revoke must leave IMAP read untouched.
      await emailSvc.write.revoke(actor, connId, savedWrite.revision);
      const {
        rows: [afterWriteRevoke],
      } = await db.pool.query(
        `SELECT status, credential_ciphertext FROM email_connections WHERE owner_id=$1 AND id=$2`,
        [session.userId, connId],
      );
      expect(afterWriteRevoke.status).toBe('connected');
      expect(afterWriteRevoke.credential_ciphertext).toBeTruthy();

      // Re-enable SMTP, then disableRead: SMTP write grant must remain connected & visible in list().
      const reenabled = await emailSvc.write.upsert(actor, connId, {
        revision: (
          await db.pool.query(
            `SELECT revision FROM email_write_grants WHERE owner_id=$1 AND connection_id=$2`,
            [session.userId, connId],
          )
        ).rows[0].revision,
        senderAddress: 'alice@example.com',
        smtpHost: stub.hostname,
        smtpPort: stub.port,
        tlsMode: 'smtps',
        credential: { action: 'replace', password: 'smtp-secret' },
      });
      expect(reenabled.writeGrantRevision).not.toBe(savedWrite.writeGrantRevision);

      // P2-04: countEmailConnections must still include read-disabled connections with active SMTP.
      const beforeDisableCount = await withOwnerTransaction(db.pool, session.userId, (c) =>
        countEmailConnections(c, session.userId),
      );
      const currentList = await emailSvc.list(actor);
      await emailSvc.disableRead(actor, connId, currentList.items[0]!.revision);
      const afterDisableCount = await withOwnerTransaction(db.pool, session.userId, (c) =>
        countEmailConnections(c, session.userId),
      );
      expect(afterDisableCount).toBe(beforeDisableCount);
      const afterDisableRead = await emailSvc.list(actor);
      expect(afterDisableRead.items).toHaveLength(1);
      expect(afterDisableRead.items[0]!.status).toBe('revoked');
      expect(afterDisableRead.items[0]!.hasCredential).toBe(false);
      expect(afterDisableRead.items[0]!.writeGrant?.status).toBe('connected');

      // P1-01: omitting revision when a write row already exists must fail with EMAIL_WRITE_GRANT_CHANGED.
      let omitErr: unknown;
      try {
        await emailSvc.write.upsert(actor, connId, {
          senderAddress: 'alice@example.com',
          smtpHost: stub.hostname,
          smtpPort: stub.port,
          tlsMode: 'smtps',
          credential: { action: 'replace', password: 'smtp-secret' },
        });
      } catch (err) {
        omitErr = err;
      }
      expect(omitErr).toMatchObject({
        code: 400010,
        errorCode: 'STATE_CONFLICT',
        details: { reason: 'EMAIL_WRITE_GRANT_CHANGED' },
      });

      // Full disconnect must revoke remaining SMTP write grant atomically and clear ciphertext.
      await emailSvc.disconnect(actor, connId, afterDisableRead.items[0]!.revision);
      const afterFullCount = await withOwnerTransaction(db.pool, session.userId, (c) =>
        countEmailConnections(c, session.userId),
      );
      expect(afterFullCount).toBe(0);
      const {
        rows: [writeAfterFull],
      } = await db.pool.query(
        `SELECT status, revision, credential_ciphertext, write_grant_revision FROM email_write_grants WHERE owner_id=$1 AND connection_id=$2`,
        [session.userId, connId],
      );
      expect(writeAfterFull.status).toBe('revoked');
      expect(writeAfterFull.credential_ciphertext).toBeNull();
      expect(writeAfterFull.write_grant_revision).not.toBe(reenabled.writeGrantRevision);

      // P1-01: a revoked SMTP row must NOT reactivate a fully disconnected connection even with matching revision.
      let reactivateErr: unknown;
      try {
        await emailSvc.write.upsert(actor, connId, {
          revision: writeAfterFull.revision,
          senderAddress: 'alice@example.com',
          smtpHost: stub.hostname,
          smtpPort: stub.port,
          tlsMode: 'smtps',
          credential: { action: 'replace', password: 'smtp-secret' },
        });
      } catch (err) {
        reactivateErr = err;
      }
      expect(reactivateErr).toMatchObject({
        code: 400010,
        errorCode: 'STATE_CONFLICT',
        details: { reason: 'EMAIL_CONNECTION_CHANGED' },
      });
      const {
        rows: [stillRevoked],
      } = await db.pool.query(
        `SELECT status, credential_ciphertext FROM email_write_grants WHERE owner_id=$1 AND connection_id=$2`,
        [session.userId, connId],
      );
      expect(stillRevoked.status).toBe('revoked');
      expect(stillRevoked.credential_ciphertext).toBeNull();

      // P2-06: real emailConnector.update() changing emailAddress revokes SMTP write grant.
      const conn2 = randomUUID();
      const imapCipher2 = sealEmailCredential(
        key,
        {
          ownerId: session.userId,
          connectionId: conn2,
          emailAddress: 'alice@example.com',
          imapHost: 'imap.example.com',
          imapPort: 993,
          tlsMode: 'imaps',
        },
        'imap-secret-2',
      );
      await withOwnerTransaction(db.pool, session.userId, async (client) => {
        await client.query(
          `INSERT INTO email_connections(owner_id,id,email_address,imap_host,imap_port,tls_mode,credential_ciphertext)
           VALUES($1,$2,'alice@example.com','imap.example.com',993,'imaps',$3)`,
          [session.userId, conn2, imapCipher2],
        );
      });
      const write2 = await emailSvc.write.upsert(actor, conn2, {
        senderAddress: 'alice@example.com',
        smtpHost: stub.hostname,
        smtpPort: stub.port,
        tlsMode: 'smtps',
        credential: { action: 'replace', password: 'smtp-secret' },
      });
      const list2 = await emailSvc.list(actor);
      await emailSvc.update(actor, conn2, {
        revision: list2.items[0]!.revision,
        emailAddress: 'alice-renamed@example.com',
        credential: { action: 'replace', password: 'imap-secret-renamed' },
      });
      const {
        rows: [write2AfterIdentityChange],
      } = await db.pool.query(
        `SELECT status, credential_ciphertext, write_grant_revision FROM email_write_grants WHERE owner_id=$1 AND connection_id=$2`,
        [session.userId, conn2],
      );
      expect(write2AfterIdentityChange.status).toBe('revoked');
      expect(write2AfterIdentityChange.credential_ciphertext).toBeNull();
      expect(write2AfterIdentityChange.write_grant_revision).not.toBe(write2.writeGrantRevision);

      // Fail-closed: external action config without SourceAuthority must reject with STATE_CONFLICT.
      let sourceErr: unknown;
      try {
        await withOwnerTransaction(db.pool, session.userId, (client) =>
          createExternalAction(
            client,
            {
              targets: {
                email_send: createEmailSendActionCapability(db.pool, {
                  transport: smtpTransportForStub(stub),
                }),
              },
            },
            session.userId,
            {
              source: { kind: 'conversation', invocation_id: randomUUID() },
              target_connection_id: connId,
              target_grant_revision: reenabled.writeGrantRevision,
              expires_at: new Date(Date.now() + 60_000),
              source_claim: {},
              action: {
                kind: 'email_send',
                sender: 'alice@example.com',
                envelope_recipients: ['bob@example.com'],
                to: ['bob@example.com'],
                cc: [],
                bcc: [],
                subject: 's',
                body: 'b',
              },
            },
          ),
        );
      } catch (err) {
        sourceErr = err;
      }
      expect(sourceErr).toMatchObject({ code: 400010, errorCode: 'STATE_CONFLICT' });
    } finally {
      if (prevKey === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = prevKey;
      await db.close();
    }
  });

  it('blocks SMTP first-time upsert racing with full disconnect or concurrent upsert via probe barrier (P1-01)', async () => {
    const db = await createIntegrationDatabase();
    const prevKey = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    const key = Buffer.alloc(32, 9);
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = key.toString('base64');
    try {
      const session = await seedAdmittedSession(db.pool);
      const actor = { ownerId: session.userId, sessionId: session.sessionId };
      const stub = await startSmtpStubServer({
        mode: 'smtps',
        validUser: 'alice@example.com',
        validPassword: 'smtp-secret',
      });
      stubs.push(stub);

      const probeEntered = Promise.withResolvers<void>();
      const releaseProbe = Promise.withResolvers<void>();
      const baseTransport = smtpTransportForStub(stub);
      const barrierTransport: SmtpTransport = {
        ...baseTransport,
        async resolve(hostname) {
          probeEntered.resolve();
          await releaseProbe.promise;
          return baseTransport.resolve(hostname);
        },
      };

      const emailSvc = createEmailConnectorService(db.pool, { smtpTransport: barrierTransport });
      const connId = randomUUID();
      const imapCipher = sealEmailCredential(
        key,
        {
          ownerId: session.userId,
          connectionId: connId,
          emailAddress: 'alice@example.com',
          imapHost: 'imap.example.com',
          imapPort: 993,
          tlsMode: 'imaps',
        },
        'imap-secret',
      );
      await withOwnerTransaction(db.pool, session.userId, async (client) => {
        await client.query(
          `INSERT INTO email_connections(owner_id,id,email_address,imap_host,imap_port,tls_mode,credential_ciphertext)
           VALUES($1,$2,'alice@example.com','imap.example.com',993,'imaps',$3)`,
          [session.userId, connId, imapCipher],
        );
      });
      const initialList = await emailSvc.list(actor);
      const upsertPromise = emailSvc.write.upsert(actor, connId, {
        senderAddress: 'alice@example.com',
        smtpHost: stub.hostname,
        smtpPort: stub.port,
        tlsMode: 'smtps',
        credential: { action: 'replace', password: 'smtp-secret' },
      });

      await probeEntered.promise;
      await emailSvc.disconnect(actor, connId, initialList.items[0]!.revision);
      releaseProbe.resolve();

      let raceErr: unknown;
      try {
        await upsertPromise;
      } catch (err) {
        raceErr = err;
      }
      expect(raceErr).toMatchObject({
        code: 400010,
        errorCode: 'STATE_CONFLICT',
        details: { reason: 'EMAIL_CONNECTION_CHANGED' },
      });
      expect(
        (
          await db.pool.query(
            'SELECT 1 FROM email_write_grants WHERE owner_id=$1 AND connection_id=$2',
            [session.userId, connId],
          )
        ).rowCount,
      ).toBe(0);

      // Concurrent two first-time upserts: exactly one wins, the other gets EMAIL_WRITE_GRANT_CHANGED.
      const conn2 = randomUUID();
      const imapCipher2 = sealEmailCredential(
        key,
        {
          ownerId: session.userId,
          connectionId: conn2,
          emailAddress: 'bob@example.com',
          imapHost: 'imap.example.com',
          imapPort: 993,
          tlsMode: 'imaps',
        },
        'imap-secret-2',
      );
      await withOwnerTransaction(db.pool, session.userId, async (client) => {
        await client.query(
          `INSERT INTO email_connections(owner_id,id,email_address,imap_host,imap_port,tls_mode,credential_ciphertext)
           VALUES($1,$2,'bob@example.com','imap.example.com',993,'imaps',$3)`,
          [session.userId, conn2, imapCipher2],
        );
      });
      const stub2 = await startSmtpStubServer({
        mode: 'smtps',
        validUser: 'bob@example.com',
        validPassword: 'smtp-secret',
      });
      stubs.push(stub2);
      const t2 = smtpTransportForStub(stub2);
      let entered = 0;
      const bothEntered = Promise.withResolvers<void>();
      const releaseBoth = Promise.withResolvers<void>();
      const dualBarrier: SmtpTransport = {
        ...t2,
        async resolve(hostname) {
          entered += 1;
          if (entered === 2) bothEntered.resolve();
          await releaseBoth.promise;
          return t2.resolve(hostname);
        },
      };
      const emailSvc2 = createEmailConnectorService(db.pool, { smtpTransport: dualBarrier });
      const payload = {
        senderAddress: 'bob@example.com',
        smtpHost: stub2.hostname,
        smtpPort: stub2.port,
        tlsMode: 'smtps' as const,
        credential: { action: 'replace' as const, password: 'smtp-secret' },
      };
      const p1 = emailSvc2.write.upsert(actor, conn2, payload);
      const p2 = emailSvc2.write.upsert(actor, conn2, payload);
      await bothEntered.promise;
      releaseBoth.resolve();
      const results = await Promise.allSettled([p1, p2]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({
        code: 400010,
        errorCode: 'STATE_CONFLICT',
        details: { reason: 'EMAIL_WRITE_GRANT_CHANGED' },
      });
    } finally {
      if (prevKey === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = prevKey;
      await db.close();
    }
  });

  it('enforces B3 DB trigger & RLS using temporary IN ROLE along_worker/along_app logins (no ALTER shared passwords)', async () => {
    const db = await createIntegrationDatabase();
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const workerLogin = `tmp_worker_${suffix}`;
    const appLogin = `tmp_app_${suffix}`;
    const tmpPass = `Tmp!${randomUUID()}`;
    const admin = new pg.Pool({ connectionString: databaseUrl!, max: 1 });
    let workerClient: pg.Client | undefined;
    let appClient: pg.Client | undefined;
    try {
      const s1 = await seedAdmittedSession(db.pool);
      const s2 = await seedAdmittedSession(db.pool);
      const key = Buffer.alloc(32, 4);
      const connId = randomUUID();
      const grantRev = randomUUID();
      const accessCt = encryptCredential(
        key,
        s1.userId,
        officeWriteGrantPurpose('cli_1', 'calendar_write', connId, grantRev, 'ou_1', 'access'),
        'tok-a',
      );
      const refreshCt = encryptCredential(
        key,
        s1.userId,
        officeWriteGrantPurpose('cli_1', 'calendar_write', connId, grantRev, 'ou_1', 'refresh'),
        'tok-r',
      );
      await withOwnerTransaction(db.pool, s1.userId, async (client) => {
        await client.query(
          `INSERT INTO office_write_grants(owner_id,purpose,connection_id,grant_revision,app_id,open_id,display_name,scopes,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at,status)
           VALUES($1,'calendar_write',$2,$3,'cli_1','ou_1','Alice',ARRAY['offline_access','calendar:calendar.event:create'],$4,$5,now()+interval '1 hour',now()+interval '1 day','connected')`,
          [s1.userId, connId, grantRev, accessCt, refreshCt],
        );
      });

      // Completely isolated from learning tables and readConnectedOfficePurposes.
      const connectedPurposes = await withOwnerTransaction(db.pool, s1.userId, (c) =>
        readConnectedOfficePurposes(c, s1.userId),
      );
      expect(connectedPurposes.size).toBe(0);
      expect(
        (await db.pool.query('SELECT 1 FROM office_learning_grants WHERE owner_id=$1', [s1.userId]))
          .rowCount,
      ).toBe(0);
      expect(
        (await db.pool.query('SELECT 1 FROM office_learning_roots WHERE owner_id=$1', [s1.userId]))
          .rowCount,
      ).toBe(0);

      // Provision disposable login roles IN ROLE along_worker / along_app (never touching shared role passwords).
      await admin.query(
        `CREATE ROLE ${workerLogin} LOGIN PASSWORD '${tmpPass}' IN ROLE along_worker`,
      );
      await admin.query(`CREATE ROLE ${appLogin} LOGIN PASSWORD '${tmpPass}' IN ROLE along_app`);
      const schemaName = new URL(db.connectionString).searchParams.get('options') ?? '';
      const targetUrl = new URL(databaseUrl!);
      targetUrl.username = workerLogin;
      targetUrl.password = tmpPass;
      workerClient = new pg.Client({
        connectionString: targetUrl.toString(),
        options: schemaName.replace(/^-c\s+/, ''),
      });
      await workerClient.connect();

      const appUrl = new URL(databaseUrl!);
      appUrl.username = appLogin;
      appUrl.password = tmpPass;
      appClient = new pg.Client({
        connectionString: appUrl.toString(),
        options: schemaName.replace(/^-c\s+/, ''),
      });
      await appClient.connect();

      // Confirm workerClient (scoped to s1 AND via SET ROLE along_worker) sees the real row.
      // Note: PG BYPASSRLS is a non-inherited role attribute, so a temporary IN ROLE along_worker
      // login either scopes app.current_owner_id or switches into `SET ROLE along_worker`.
      await appClient.query('BEGIN');
      await appClient.query("SELECT set_config('app.current_owner_id', $1, true)", [s2.userId]);
      expect((await appClient.query('SELECT * FROM office_write_grants')).rowCount).toBe(0);
      await appClient.query('COMMIT');
      await appClient.query('BEGIN');
      await appClient.query("SELECT set_config('app.current_owner_id', $1, true)", [s1.userId]);
      expect((await appClient.query('SELECT * FROM office_write_grants')).rowCount).toBe(1);
      await appClient.query('COMMIT');

      await workerClient.query('BEGIN');
      await workerClient.query("SELECT set_config('app.current_owner_id', $1, true)", [s1.userId]);
      const seenByTmpWorker = await workerClient.query(
        `SELECT current_user, status FROM office_write_grants WHERE owner_id=$1 AND purpose='calendar_write'`,
        [s1.userId],
      );
      expect(seenByTmpWorker.rowCount).toBe(1);
      expect(seenByTmpWorker.rows[0].current_user).toBe(workerLogin);
      // Even without BYPASSRLS, tmp_worker IN ROLE along_worker cannot disconnect a connected grant.
      await expect(
        workerClient.query(
          `UPDATE office_write_grants SET status='disconnected', access_ciphertext=NULL, refresh_ciphertext=NULL WHERE owner_id=$1 AND purpose='calendar_write'`,
          [s1.userId],
        ),
      ).rejects.toThrow(/worker cannot perform|new grant_revision/);
      await workerClient.query('ROLLBACK');

      // Switch to real along_worker (BYPASSRLS) via the disposable login.
      await workerClient.query('SET ROLE along_worker');
      const seenByWorker = await workerClient.query(
        `SELECT current_user, status FROM office_write_grants WHERE owner_id=$1 AND purpose='calendar_write'`,
        [s1.userId],
      );
      expect(seenByWorker.rowCount).toBe(1);
      expect(seenByWorker.rows[0].current_user).toBe('along_worker');

      // Worker negative test: cannot mutate grant_revision, scopes, or open_id.
      await expect(
        workerClient.query(
          `UPDATE office_write_grants SET grant_revision=gen_random_uuid() WHERE owner_id=$1 AND purpose='calendar_write'`,
          [s1.userId],
        ),
      ).rejects.toThrow(/permission denied|worker cannot mutate/);
      await expect(
        workerClient.query(
          `UPDATE office_write_grants SET scopes=ARRAY['x'] WHERE owner_id=$1 AND purpose='calendar_write'`,
          [s1.userId],
        ),
      ).rejects.toThrow(/permission denied|worker cannot mutate/);
      await expect(
        workerClient.query(
          `UPDATE office_write_grants SET open_id='ou_other' WHERE owner_id=$1 AND purpose='calendar_write'`,
          [s1.userId],
        ),
      ).rejects.toThrow(/permission denied|worker cannot mutate/);

      // Worker negative test: cannot disconnect a connected grant.
      await expect(
        workerClient.query(
          `UPDATE office_write_grants SET status='disconnected', access_ciphertext=NULL, refresh_ciphertext=NULL WHERE owner_id=$1 AND purpose='calendar_write'`,
          [s1.userId],
        ),
      ).rejects.toThrow(/worker cannot perform|new grant_revision/);

      // Worker allowed: connected -> reconnect clearing credentials.
      const invalidated = await workerClient.query(
        `UPDATE office_write_grants SET status='reconnect', access_ciphertext=NULL, refresh_ciphertext=NULL, access_expires_at=NULL, refresh_expires_at=NULL WHERE owner_id=$1 AND purpose='calendar_write'`,
        [s1.userId],
      );
      expect(invalidated.rowCount).toBe(1);

      // Worker negative test (B3 P0): cannot resurrect reconnect -> connected!
      await expect(
        workerClient.query(
          `UPDATE office_write_grants SET status='connected', access_ciphertext=$2, refresh_ciphertext=$3 WHERE owner_id=$1 AND purpose='calendar_write'`,
          [s1.userId, accessCt, refreshCt],
        ),
      ).rejects.toThrow(/worker cannot change|new grant_revision/);

      // Cover ALL THREE non-connected states for along_worker resurrection rejection (P2-06):
      // permission_denied -> connected and disconnected -> connected.
      for (const nonConnected of ['permission_denied', 'disconnected'] as const) {
        await withOwnerTransaction(db.pool, s1.userId, async (client) => {
          await client.query(
            `UPDATE office_write_grants SET status=$2, grant_revision=$3, access_ciphertext=NULL, refresh_ciphertext=NULL, access_expires_at=NULL, refresh_expires_at=NULL WHERE owner_id=$1 AND purpose='calendar_write'`,
            [s1.userId, nonConnected, randomUUID()],
          );
        });
        await expect(
          workerClient.query(
            `UPDATE office_write_grants SET status='connected', access_ciphertext=$2, refresh_ciphertext=$3 WHERE owner_id=$1 AND purpose='calendar_write'`,
            [s1.userId, accessCt, refreshCt],
          ),
        ).rejects.toThrow(/worker cannot change|new grant_revision/);
      }
    } finally {
      await workerClient?.end();
      await appClient?.end();
      await admin.query(`DROP ROLE IF EXISTS ${workerLogin}`);
      await admin.query(`DROP ROLE IF EXISTS ${appLogin}`);
      await admin.end();
      await db.close();
    }
  });

  it('rotates IMAP and SMTP credentials independently without altering write_grant_revision', async () => {
    const db = await createIntegrationDatabase();
    const prevRing = process.env.APP_CREDENTIAL_KEYRING_JSON;
    const prevLegacy = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    const key1 = Buffer.alloc(32, 1).toString('base64');
    const key2 = Buffer.alloc(32, 2).toString('base64');
    try {
      delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
        active: 'k1',
        keys: { k1: key1, k2: key2 },
      });
      const session = await seedAdmittedSession(db.pool);
      const connId = randomUUID();
      const writeRev = randomUUID();
      const k1Buf = Buffer.from(key1, 'base64');
      const imapCt = sealEmailCredential(
        k1Buf,
        {
          ownerId: session.userId,
          connectionId: connId,
          emailAddress: 'alice@example.com',
          imapHost: 'imap.example.com',
          imapPort: 993,
          tlsMode: 'imaps',
        },
        'imap-pw',
      );
      const smtpCt = sealEmailWriteCredential(
        k1Buf,
        {
          ownerId: session.userId,
          connectionId: connId,
          purpose: 'email_send',
          senderAddress: 'alice@example.com',
          smtpHost: 'smtp.example.com',
          smtpPort: 465,
          tlsMode: 'smtps',
        },
        'smtp-pw',
      );
      await withOwnerTransaction(db.pool, session.userId, async (client) => {
        await client.query(
          `INSERT INTO email_connections(owner_id,id,email_address,imap_host,imap_port,tls_mode,credential_ciphertext)
           VALUES($1,$2,'alice@example.com','imap.example.com',993,'imaps',$3)`,
          [session.userId, connId, imapCt],
        );
        await client.query(
          `INSERT INTO email_write_grants(owner_id,connection_id,purpose,sender_address,smtp_host,smtp_port,tls_mode,credential_ciphertext,write_grant_revision)
           VALUES($1,$2,'email_send','alice@example.com','smtp.example.com',465,'smtps',$3,$4)`,
          [session.userId, connId, smtpCt, writeRev],
        );
      });

      // Rotate to k2.
      process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
        active: 'k2',
        keys: { k1: key1, k2: key2 },
      });
      const counts = await rotateEmailCredentials(db.pool, {
        apply: true,
        batchSize: 10,
        activeKeyId: 'k2',
      });
      expect(counts.rotated).toBe(2);

      // Remove k1 completely and verify BOTH channels decrypt cleanly and write_grant_revision is unchanged.
      process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
        active: 'k2',
        keys: { k2: key2 },
      });
      const {
        rows: [imapRow],
      } = await db.pool.query('SELECT credential_ciphertext FROM email_connections WHERE id=$1', [
        connId,
      ]);
      const {
        rows: [smtpRow],
      } = await db.pool.query(
        'SELECT credential_ciphertext, write_grant_revision FROM email_write_grants WHERE connection_id=$1',
        [connId],
      );
      expect(smtpRow.write_grant_revision).toBe(writeRev);
      expect(
        openEmailCredential(
          Buffer.from(key2, 'base64'),
          {
            ownerId: session.userId,
            connectionId: connId,
            emailAddress: 'alice@example.com',
            imapHost: 'imap.example.com',
            imapPort: 993,
            tlsMode: 'imaps',
          },
          imapRow.credential_ciphertext,
        ),
      ).toBe('imap-pw');
      expect(
        openEmailWriteCredential(
          Buffer.from(key2, 'base64'),
          {
            ownerId: session.userId,
            connectionId: connId,
            purpose: 'email_send',
            senderAddress: 'alice@example.com',
            smtpHost: 'smtp.example.com',
            smtpPort: 465,
            tlsMode: 'smtps',
          },
          smtpRow.credential_ciphertext,
        ),
      ).toBe('smtp-pw');
    } finally {
      if (prevRing === undefined) delete process.env.APP_CREDENTIAL_KEYRING_JSON;
      else process.env.APP_CREDENTIAL_KEYRING_JSON = prevRing;
      if (prevLegacy === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = prevLegacy;
      await db.close();
    }
  });

  it('completes device auth with lossless PostgreSQL microsecond lease and rejects replayed old-revision ciphertext (P1-04 + P1-09)', async () => {
    const db = await createIntegrationDatabase();
    try {
      const session = await seedAdmittedSession(db.pool);
      const viewer = { ownerId: session.userId, sessionId: session.sessionId };
      const cfg = {
        appId: 'cli_dev',
        secret: 'sec_dev',
        key: Buffer.alloc(32, 13),
        origin: 'http://localhost:3000',
      };
      let currentAccess = 'dev-access-1';
      let currentOpenId = 'ou_dev_1';
      const client = createFeishuWriteClient(cfg, async (url) => {
        if (url.endsWith('/oauth/v1/device_authorization')) {
          return new Response(
            JSON.stringify({
              device_code: 'dev-code-1',
              user_code: 'CODE-1',
              verification_uri_complete:
                'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=CODE-1',
              expires_in: 600,
              interval: 1,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/oauth/v3/token')) {
          return new Response(
            JSON.stringify({
              access_token: currentAccess,
              refresh_token: 'dev-refresh-1',
              expires_in: 3600,
              refresh_token_expires_in: 86400,
              scope: 'offline_access docx:document:write_only',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({ code: 0, data: { open_id: currentOpenId, name: 'Dev Alice' } }),
          { status: 200 },
        );
      });
      const auth = createOfficeWriteAuth(db.pool, cfg, client);
      const store = createOfficeWriteGrantStore(db.pool, cfg, client);

      const started = await auth.startDevice(viewer, 'document_write');
      // Verify deterministically that PostgreSQL microsecond leases survive lossless text round-trip
      // while millisecond truncation fails the exact lease match.
      const {
        rows: [microRow],
      } = await db.pool.query<{ lease: string }>(
        `UPDATE office_write_device_attempts
         SET next_poll_at = date_trunc('second', clock_timestamp()) + interval '0.123456 seconds'
         WHERE owner_id=$1 AND attempt_id=$2
         RETURNING next_poll_at::text AS lease`,
        [session.userId, started.attemptId],
      );
      expect(microRow!.lease).toContain('.123456');
      const truncatedMsLease = microRow!.lease.replace(/\.(\d{3})\d+/, '.$1');
      expect(
        (
          await db.pool.query(
            `SELECT 1 FROM office_write_device_attempts WHERE owner_id=$1 AND attempt_id=$2 AND next_poll_at=$3::timestamptz`,
            [session.userId, started.attemptId, truncatedMsLease],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await db.pool.query(
            `SELECT 1 FROM office_write_device_attempts WHERE owner_id=$1 AND attempt_id=$2 AND next_poll_at=$3::timestamptz`,
            [session.userId, started.attemptId, microRow!.lease],
          )
        ).rowCount,
      ).toBe(1);
      // Reset past poll wait so checkDevice acquires a live lease and completes cleanly.
      await db.pool.query(
        `UPDATE office_write_device_attempts
         SET next_poll_at = clock_timestamp() - interval '1 second'
         WHERE owner_id=$1 AND attempt_id=$2`,
        [session.userId, started.attemptId],
      );
      const checked = await auth.checkDevice(viewer, started.attemptId);
      expect(checked).toEqual({ status: 'connected' });

      const {
        rows: [firstRow],
      } = await db.pool.query<{
        connection_id: string;
        grant_revision: string;
        access_ciphertext: string;
      }>(
        `SELECT connection_id, grant_revision, access_ciphertext FROM office_write_grants WHERE owner_id=$1 AND purpose='document_write'`,
        [session.userId],
      );
      expect(firstRow).toBeTruthy();

      // Re-authorize under a NEW grant_revision & open_id; replaying old ciphertext must fail AAD check.
      currentAccess = 'dev-access-2';
      currentOpenId = 'ou_dev_2';
      const restarted = await auth.startDevice(viewer, 'document_write');
      expect(await auth.checkDevice(viewer, restarted.attemptId)).toEqual({ status: 'connected' });
      const {
        rows: [secondRow],
      } = await db.pool.query<{ connection_id: string; grant_revision: string }>(
        `SELECT connection_id, grant_revision FROM office_write_grants WHERE owner_id=$1 AND purpose='document_write'`,
        [session.userId],
      );
      expect(secondRow!.grant_revision).not.toBe(firstRow!.grant_revision);

      // Simulate compromised worker writing old-revision ciphertext onto the new revision row.
      await db.pool.query(
        `UPDATE office_write_grants SET access_ciphertext=$2 WHERE owner_id=$1 AND purpose='document_write'`,
        [session.userId, firstRow!.access_ciphertext],
      );
      await expect(
        store.preRefreshForExecution(
          session.userId,
          'document_write',
          secondRow!.connection_id,
          secondRow!.grant_revision,
        ),
      ).rejects.toThrow();
    } finally {
      await db.close();
    }
  });

  it('pre-refreshes Feishu write token pre-permit preserving grant_revision, and rotates office_write_grants', async () => {
    const db = await createIntegrationDatabase();
    const prevRing = process.env.APP_CREDENTIAL_KEYRING_JSON;
    const prevLegacy = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    const k1 = Buffer.alloc(32, 11).toString('base64');
    const k2 = Buffer.alloc(32, 12).toString('base64');
    try {
      delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
        active: 'k1',
        keys: { k1, k2 },
      });
      const session = await seedAdmittedSession(db.pool);
      const connId = randomUUID();
      const grantRev = randomUUID();
      const cfg = {
        appId: 'cli_write',
        secret: 'sec_write',
        key: Buffer.from(k1, 'base64'),
        origin: 'http://localhost:3000',
      };
      const accessCt = encryptCredential(
        cfg.key,
        session.userId,
        officeWriteGrantPurpose(cfg.appId, 'document_write', connId, grantRev, 'ou_w', 'access'),
        'old-access',
      );
      const refreshCt = encryptCredential(
        cfg.key,
        session.userId,
        officeWriteGrantPurpose(cfg.appId, 'document_write', connId, grantRev, 'ou_w', 'refresh'),
        'old-refresh',
      );
      await withOwnerTransaction(db.pool, session.userId, async (client) => {
        await client.query(
          `INSERT INTO office_write_grants(owner_id,purpose,connection_id,grant_revision,app_id,open_id,display_name,scopes,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at,status)
           VALUES($1,'document_write',$2,$3,$4,'ou_w','Alice',ARRAY['offline_access','docx:document:write_only'],$5,$6,now()-interval '5 minutes',now()+interval '1 day','connected')`,
          [session.userId, connId, grantRev, cfg.appId, accessCt, refreshCt],
        );
      });

      let refreshCalls = 0;
      let writeCalls = 0;
      const writeClient = createFeishuWriteClient(cfg, async (url) => {
        if (url.includes('/oauth/v3/token')) {
          refreshCalls += 1;
          return new Response(
            JSON.stringify({
              access_token: 'fresh-access',
              refresh_token: 'fresh-refresh',
              expires_in: 3600,
              refresh_token_expires_in: 86400,
              scope: 'offline_access docx:document:write_only',
            }),
            { status: 200 },
          );
        }
        writeCalls += 1;
        return new Response(JSON.stringify({ code: 1770021, msg: 'too old document' }), {
          status: 400,
        });
      });
      const store = createOfficeWriteGrantStore(db.pool, cfg, writeClient);
      const prepared = await store.preRefreshForExecution(
        session.userId,
        'document_write',
        connId,
        grantRev,
      );
      expect(prepared.accessToken).toBe('fresh-access');
      expect(prepared.grantRevision).toBe(grantRev);
      expect(refreshCalls).toBe(1);
      expect(writeCalls).toBe(0);

      // P1-08: feishu_doc_write fails closed before permit with ZERO external writes and ZERO post-prepare refreshes.
      const docCap = createFeishuDocWriteCapability(store, writeClient);
      const docRow = {
        owner_id: session.userId,
        permit_id: randomUUID(),
        target_connection_id: connId,
        target_grant_revision: grantRev,
        presentation_hash: 'b'.repeat(64),
        action_kind: 'feishu_doc_write',
        frozen_action: {
          kind: 'feishu_doc_write',
          document_id: 'doc_1',
          position: 'append:doc_root',
          base_version: '5',
          before: '',
          after: 'new',
          visibility_effect: 'none',
        },
      } as unknown as ExternalActionRow;
      await expect(docCap.authority.verifyOnline(docRow, 'execution')).rejects.toThrow(
        /strict version-equality/,
      );
      await expect(docCap.executor.prepare(docRow)).rejects.toThrow(/strict version-equality/);
      const dispatch = docCap.executor.executeOnce(docRow, {});
      expect(await dispatch.outcome).toEqual({ kind: 'failed' });
      expect(await dispatch.ended).toEqual({ proof: 'never_started' });
      expect(writeCalls).toBe(0);
      expect(refreshCalls).toBe(1);

      // Rotate office_write_grants to k2.
      process.env.APP_CREDENTIAL_KEYRING_JSON = JSON.stringify({
        active: 'k2',
        keys: { k1, k2 },
      });
      const rotated = await rotateOfficeCredentials(db.pool, {
        apply: true,
        batchSize: 10,
        activeKeyId: 'k2',
      });
      expect(rotated.rotated).toBeGreaterThanOrEqual(1);
    } finally {
      if (prevRing === undefined) delete process.env.APP_CREDENTIAL_KEYRING_JSON;
      else process.env.APP_CREDENTIAL_KEYRING_JSON = prevRing;
      if (prevLegacy === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = prevLegacy;
      await db.close();
    }
  });
});
