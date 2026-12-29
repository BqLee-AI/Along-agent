import { expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  setTransactionOwner,
  withOwnerRead,
  withOwnerTransaction,
} from '../../src/db/transaction.js';
import {
  readObjectBytes,
  runStorageGcTick,
  storeBytes,
} from '../../src/features/storage/public.js';
import { reclaimUnboundObject } from '../../src/features/storage/service.js';
import { serve } from '../../src/http/server.js';
import { configuredStorage, storageKey } from '../../src/platform/object-storage/index.js';
import { waitForPgBlocker } from '../helpers/channels-fixture.js';
import { createRlsTestDatabase, createSecondaryPool } from '../helpers/pg.js';
import { databaseUrl, seedAdmittedSession } from './setup.js';

const integration = databaseUrl && configuredStorage() ? test : test.skip;
const text = Buffer.from('核对原始字节\r\n');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const reservation = {
  category: 'attachment',
  filename: '资料.txt',
  content_type: 'text/plain',
  byte_size: text.length,
  sha256: sha256(text),
};
interface Ticket {
  object_id: string;
  upload_url: string;
  method: 'PUT';
  headers: Record<string, string>;
}

async function fixture() {
  const db = await createRlsTestDatabase(databaseUrl!);
  const pool = createSecondaryPool(db.appPool, 4);
  const a = await seedAdmittedSession(db.pool);
  const b = await seedAdmittedSession(db.pool);
  const server = serve({
    port: 0,
    deps: { pool, apiRateLimitEnabled: false },
  });
  if (!server.listening) await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/storage`;
  function call(path: string, method = 'GET', session = a, body?: unknown, csrf = true) {
    return fetch(url + path, {
      method,
      headers: {
        cookie: `better-auth.session_token=${session.token}`,
        ...(csrf ? { 'x-csrf-token': session.csrfToken } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }
  async function reserve(category = reservation.category) {
    const response = await call('/uploads', 'POST', a, { ...reservation, category });
    expect(response.status).toBe(200);
    return ((await response.json()) as { data: Ticket }).data;
  }
  async function put(ticket: Ticket) {
    const response = await fetch(ticket.upload_url, {
      method: ticket.method,
      headers: ticket.headers,
      body: text,
    });
    expect(response.status).toBe(200);
  }
  async function usage(committed: number, pending: number, count: number) {
    const response = await call('/usage');
    expect(await response.json()).toMatchObject({
      data: { committed_bytes: committed, pending_bytes: pending, object_count: count },
    });
  }
  return {
    db,
    pool,
    a,
    b,
    call,
    reserve,
    put,
    usage,
    storage: configuredStorage()!,
    async close() {
      server.closeAllConnections();
      server.close();
      await pool.end();
      await db.close();
    },
  };
}

integration(
  'PG16 + MinIO: signed upload, single commit, restricted RLS, download, soft delete and purge',
  async () => {
    const f = await fixture();
    const { db, storage, a, b, call, reserve, put, usage } = f;
    try {
      expect((await call('/uploads', 'POST', a, reservation, false)).status).toBe(403);
      expect(
        (await call('/uploads', 'POST', a, { ...reservation, filename: '../escape' })).status,
      ).toBe(400);
      await usage(0, 0, 0);
      const ticket = await reserve();
      const id = ticket.object_id;
      const key = storageKey(a.userId, 'attachment', id);
      const commit = `/uploads/${id}/commit`;
      const download = `/objects/${id}/download-url`;
      await usage(0, text.length, 0);
      expect((await call(download)).status).toBe(404);
      expect((await call(commit, 'POST')).status).toBe(409);
      const bad = await fetch(ticket.upload_url, {
        method: ticket.method,
        headers: ticket.headers,
        body: Buffer.alloc(text.length),
      });
      expect(bad.ok).toBe(false);
      await put(ticket);
      expect((await call(commit, 'POST', b)).status).toBe(404);
      const race = await Promise.all([call(commit, 'POST'), call(commit, 'POST')]);
      expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
      await usage(text.length, 0, 1);
      expect(
        (
          await db.appPool.query(
            'SELECT current_user,rolbypassrls FROM pg_roles WHERE rolname=current_user',
          )
        ).rows,
      ).toEqual([{ current_user: db.appRole, rolbypassrls: false }]);
      expect((await db.appPool.query('SELECT id FROM stored_objects')).rows).toEqual([]);
      await withOwnerRead(db.appPool, b.userId, async (client) => {
        expect((await client.query('SELECT id FROM stored_objects')).rows).toEqual([]);
      });
      expect((await call(download, 'GET', b)).status).toBe(404);
      expect((await call(`/objects/${id}`, 'DELETE', b)).status).toBe(404);
      const { data } = (await (await call(download)).json()) as { data: { download_url: string } };
      expect(new URL(data.download_url).searchParams.get('X-Amz-Expires')).toBe('120');
      const file = await fetch(data.download_url);
      expect(file.status).toBe(200);
      expect(file.headers.get('content-disposition')).toContain('attachment;');
      expect(Buffer.from(await file.arrayBuffer())).toEqual(text);
      expect((await call(`/objects/${id}`, 'DELETE', a, undefined, false)).status).toBe(403);
      expect((await call(`/objects/${id}`, 'DELETE')).status).toBe(200);
      await usage(0, 0, 0);
      expect((await call(download)).status).toBe(404);
      expect((await storage.head(key))?.byteSize).toBe(text.length);
      await runStorageGcTick(db.pool, storage);
      expect((await storage.head(key))?.byteSize).toBe(text.length);
      await db.pool.query(
        "UPDATE stored_objects SET deleted_at=now()-interval '61 seconds' WHERE id=$1",
        [id],
      );
      await runStorageGcTick(db.pool, storage);
      expect(await storage.head(key)).toBeNull();
    } finally {
      await f.close();
    }
  },
  30000,
);

integration(
  'PG16 + MinIO: cancelling an unbound attachment refunds only its reservation and late signed PUT bytes are purged',
  async () => {
    const f = await fixture();
    const { a, b, call, db, reserve, put, storage, usage } = f;
    const ticket = await reserve();
    const id = ticket.object_id;
    const key = storageKey(a.userId, 'attachment', id);
    try {
      const workspace = await reserve('workspace_file');
      expect((await call(`/objects/${workspace.object_id}`, 'DELETE')).status).toBe(404);
      expect((await call(`/objects/${id}`, 'DELETE', b)).status).toBe(404);
      await usage(0, 2 * text.length, 0);

      const deleted = await call(`/objects/${id}`, 'DELETE');
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toMatchObject({ data: { object_id: id, status: 'deleted' } });
      await usage(0, text.length, 0);
      expect((await call(`/objects/${id}`, 'DELETE')).status).toBe(404);

      await db.pool.query(
        "UPDATE stored_objects SET deleted_at=now()-interval '61 seconds' WHERE id=$1",
        [id],
      );
      await runStorageGcTick(db.pool, storage);
      expect(await storage.head(key)).toBeNull();

      // Reuse the genuine signed PUT after GC acknowledged an empty key.
      await put(ticket);
      expect((await storage.head(key))?.byteSize).toBe(text.length);
      expect((await call(`/uploads/${id}/commit`, 'POST')).status).toBe(409);
      await usage(0, text.length, 0);

      // Model a purge after the reservation deadline but before the cleanup
      // window closed. A purge logged then is not a final acknowledgement.
      const aged = await db.pool.query(
        `UPDATE stored_objects SET expires_at=now()-interval '75 seconds',
           purged_at=now()-interval '30 seconds' WHERE id=$1 AND purged_at IS NOT NULL`,
        [id],
      );
      expect(aged.rowCount).toBe(1);
      await runStorageGcTick(db.pool, storage);
      expect(await storage.head(key)).toBeNull();
    } finally {
      try {
        await storage.delete(key);
      } finally {
        await f.close();
      }
    }
  },
  30000,
);

integration(
  'PG16 + MinIO: a commit blocked after HEAD cannot resurrect a reclaimed attachment',
  async () => {
    const f = await fixture();
    const { a, call, db, reserve, put, storage, usage } = f;
    const ticket = await reserve();
    const id = ticket.object_id;
    const key = storageKey(a.userId, 'attachment', id);
    try {
      await put(ticket);
      const { pendingCommit } = await withOwnerTransaction(db.appPool, a.userId, async (client) => {
        const { rows } = await client.query<{ pid: number }>(
          'SELECT pg_backend_pid() AS pid FROM stored_objects WHERE id=$1 FOR UPDATE',
          [id],
        );
        const pendingCommit = call(`/uploads/${id}/commit`, 'POST');
        expect(await waitForPgBlocker(db.pool, rows[0]!.pid)).toBe(true);
        await reclaimUnboundObject(client, a.userId, id);
        return { pendingCommit };
      });
      expect((await pendingCommit).status).toBe(409);
      await usage(0, 0, 0);
    } finally {
      try {
        await storage.delete(key);
      } finally {
        await f.close();
      }
    }
  },
  30000,
);

integration(
  'PG16 + MinIO: wrong size cannot commit, expiry releases pending bytes once across GC workers',
  async () => {
    const f = await fixture();
    try {
      const { object_id: id } = await f.reserve();
      const key = storageKey(f.a.userId, 'attachment', id);
      const shorter = text.subarray(1);
      await f.storage.put(key, shorter, 'text/plain', sha256(shorter));
      expect((await f.call(`/uploads/${id}/commit`, 'POST')).status).toBe(409);
      await f.usage(0, text.length, 0);
      await f.db.pool.query(
        "UPDATE stored_objects SET expires_at=now()-interval '1 minute' WHERE id=$1",
        [id],
      );
      const workers = createSecondaryPool(f.db.pool, 2);
      try {
        await Promise.all([
          runStorageGcTick(workers, f.storage, { deleteGraceSeconds: 0 }),
          runStorageGcTick(workers, f.storage, { deleteGraceSeconds: 0 }),
        ]);
      } finally {
        await workers.end();
      }
      await f.usage(0, 0, 0);
      expect(await f.storage.head(key)).toBeNull();
    } finally {
      await f.close();
    }
  },
  30000,
);

integration(
  'PG16: simultaneous reservations serialize entitlement checks and cannot overbook the default limit',
  async () => {
    const saved = process.env.MAX_STORAGE_BYTES_PER_OWNER;
    const f = await fixture();
    try {
      process.env.MAX_STORAGE_BYTES_PER_OWNER = String(text.length);
      const race = await Promise.all([
        f.call('/uploads', 'POST', f.a, reservation),
        f.call('/uploads', 'POST', f.a, reservation),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([200, 429]);
      await f.usage(0, text.length, 0);
    } finally {
      if (saved === undefined) delete process.env.MAX_STORAGE_BYTES_PER_OWNER;
      else process.env.MAX_STORAGE_BYTES_PER_OWNER = saved;
      await f.close();
    }
  },
  30000,
);

integration(
  'PG16: a plan denial rolls back first allocation and concurrent uploads cannot overbook an override',
  async () => {
    const saved = process.env.BILLING_ENABLED;
    const f = await fixture();
    try {
      process.env.BILLING_ENABLED = 'true';
      await f.db.pool.query(
        `INSERT INTO account_entitlement_overrides(id,owner_id,overrides,reason)
         VALUES ($1,$2,$3,'storage test')`,
        [randomUUID(), f.a.userId, { maxStorageBytes: text.length }],
      );
      const denied = await f.call('/uploads', 'POST', f.a, {
        ...reservation,
        byte_size: text.length + 1,
      });
      expect(denied.status).toBe(429);
      expect(await denied.json()).toMatchObject({
        error: { details: { quota_key: 'maxStorageBytes' } },
      });
      await f.usage(0, 0, 0);
      const race = await Promise.all([
        f.call('/uploads', 'POST', f.a, reservation),
        f.call('/uploads', 'POST', f.a, reservation),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([200, 429]);
      await f.usage(0, text.length, 0);
      expect((await f.db.pool.query('SELECT status FROM stored_objects')).rows).toEqual([
        { status: 'pending' },
      ]);
    } finally {
      if (saved === undefined) delete process.env.BILLING_ENABLED;
      else process.env.BILLING_ENABLED = saved;
      await f.close();
    }
  },
  30000,
);

integration(
  'PG16 + S3: a saturated parent reuses its RLS reservation connection and drains both on end',
  async () => {
    const f = await fixture();
    const url = new URL(f.db.appPool.options.connectionString!);
    const name = randomUUID();
    url.searchParams.set('application_name', name);
    const pool = createSecondaryPool(url.toString(), 1);
    const backends = async () =>
      (
        await f.db.pool.query(
          'SELECT pid FROM pg_stat_activity WHERE application_name=$1 ORDER BY pid',
          [name],
        )
      ).rows;
    try {
      const write = () =>
        withOwnerTransaction(pool, f.a.userId, (client) =>
          storeBytes(pool, client, f.a.userId, 'workspace_file', text, 'text/plain'),
        );
      const stored = await write();
      expect(stored).toMatchObject({ sha256: reservation.sha256, byteSize: text.length });
      const first = await backends();
      expect(first).toHaveLength(2);
      await write();
      expect(await backends()).toEqual(first);
      await f.usage(text.length * 2, 0, 2);
      const read = (expected: string) =>
        withOwnerRead(pool, f.a.userId, (client) =>
          readObjectBytes(client, f.a.userId, stored.id, expected),
        );
      expect(await read(stored.sha256)).toEqual(text);
      await expect(read('0'.repeat(64))).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
      // Same size, different physical content: the frozen metadata alone is not proof.
      const corrupt = Buffer.alloc(text.length);
      await f.storage.put(
        storageKey(f.a.userId, 'workspace_file', stored.id),
        corrupt,
        'text/plain',
        sha256(corrupt),
      );
      await expect(read(stored.sha256)).rejects.toThrow('integrity mismatch');
      await pool.end();
      expect(await backends()).toEqual([]);
    } finally {
      if (!pool.ending) await pool.end();
      await f.close();
    }
  },
  30000,
);

integration(
  'PG16 + MinIO: known rollback retires internal reservation and GC purges bytes',
  async () => {
    const f = await fixture();
    try {
      let id = '';
      await expect(
        withOwnerTransaction(f.pool, f.a.userId, async (client) => {
          ({ id } = await storeBytes(
            f.pool,
            client,
            f.a.userId,
            'workspace_file',
            text,
            'text/plain',
          ));
          throw new Error('abort publication');
        }),
      ).rejects.toThrow('abort publication');
      await f.usage(0, 0, 0);
      const key = storageKey(f.a.userId, 'workspace_file', id);
      expect(
        (await f.db.pool.query('SELECT status FROM stored_objects WHERE id=$1', [id])).rows,
      ).toEqual([{ status: 'deleted' }]);
      expect((await f.call(`/objects/${id}/download-url`)).status).toBe(404);
      expect((await f.storage.head(key))?.byteSize).toBe(text.length);
      await runStorageGcTick(f.db.pool, f.storage, { deleteGraceSeconds: 0 });
      expect(await f.storage.head(key)).toBeNull();
    } finally {
      await f.close();
    }
  },
  30000,
);

integration(
  'PG16 + MinIO: lost business transaction leaves a durable pending reservation for GC',
  async () => {
    const f = await fixture();
    try {
      // The restricted pool has a single connection. A second checkout from it
      // would deadlock; the independent reservation must retain its schema/role.
      const client = await f.db.appPool.connect();
      let id: string;
      try {
        await client.query('BEGIN');
        await setTransactionOwner(client, f.a.userId);
        ({ id } = await storeBytes(
          f.db.appPool,
          client,
          f.a.userId,
          'workspace_file',
          text,
          'text/plain',
        ));
        const { rows } = await f.db.pool.query(
          `SELECT status,bound,expires_at>now() AS live,
                  expires_at<=now()+interval '5 minutes' AS bounded
           FROM stored_objects WHERE id=$1`,
          [id],
        );
        expect(rows).toEqual([{ status: 'pending', bound: false, live: true, bounded: true }]);
        await f.usage(0, text.length, 0);
        // Destroy the business connection without invoking rollback compensation,
        // as a process crash would. The database rolls its transaction back.
      } finally {
        client.release(true);
      }
      const key = storageKey(f.a.userId, 'workspace_file', id);
      expect((await f.storage.head(key))?.byteSize).toBe(text.length);
      expect((await f.call(`/objects/${id}/download-url`)).status).toBe(404);
      await f.db.pool.query(
        "UPDATE stored_objects SET expires_at=now()-interval '1 second' WHERE id=$1",
        [id],
      );
      await runStorageGcTick(f.db.pool, f.storage, { deleteGraceSeconds: 0 });
      await f.usage(0, 0, 0);
      expect(await f.storage.head(key)).toBeNull();
    } finally {
      await f.close();
    }
  },
  30000,
);
