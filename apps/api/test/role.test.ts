import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRole } from '../src/bootstrap/role.js';

describe('role', () => {
  it('defaults to all', () => {
    expect(parseRole(undefined)).toBe('all');
  });

  it('accepts api|worker|all', () => {
    expect(parseRole('api')).toBe('api');
    expect(parseRole('worker')).toBe('worker');
    expect(parseRole('all')).toBe('all');
  });

  it('fails fast on unknown role', () => {
    expect(() => parseRole('gateway')).toThrow();
  });

  it('starts and stops worker-only assembly without touching HTTP or workspace configuration', () => {
    const moduleUrl = new URL('../src/bootstrap/application.ts', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--no-env-file',
        '--eval',
        `import { startApplication } from ${JSON.stringify(moduleUrl)};
const application = await startApplication();
console.log(application.role);
await application.stop();
await application.stop();`,
      ],
      {
        env: {
          ...process.env,
          ROLE: 'worker',
          DATABASE_URL: '',
          PORT: 'not-an-http-port',
          WORKSPACE_REGISTRY_FILE: 'not-a-workspace-registry',
        },
        encoding: 'utf8',
        timeout: 8000,
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe('worker');
  });

  it('scans cross-owner orphans only through the worker connection for each role', () => {
    const moduleUrl = new URL('../src/bootstrap/application.ts', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--no-env-file',
        '--eval',
        `import { Client, Pool } from 'pg';
import { setImmediate } from 'node:timers/promises';
import { startApplication } from ${JSON.stringify(moduleUrl)};

// Observe the actual candidate query reaching PG's checkout boundary. Other
// background queries fail immediately; no real PG connection or job is needed.
let scans = [];
let capable = true;
const query = Pool.prototype.query;
Pool.prototype.query = function (sql, ...args) {
  if (typeof sql === 'string' && sql.includes('rolbypassrls OR rolsuper'))
    return Promise.resolve({ rows: [{ capable }] });
  return query.call(this, sql, ...args);
};
Pool.prototype.connect = function (callback) {
  const offline = new Error('unrelated database operation');
  if (callback) {
    queueMicrotask(() => callback(offline));
    return;
  }
  return Promise.resolve({
    query: async (sql) => {
      if (!sql.includes('FROM agent_runs r') || !sql.includes("r.status='running'")) throw offline;
      scans.push(this.options.connectionString);
      return { rows: [] };
    },
    release() {},
  });
};
// LISTEN uses its own dedicated client, separate from the ownership pool.
Client.prototype.connect = async () => { throw new Error('offline LISTEN'); };
Client.prototype.end = async () => {};
const appDsn = 'postgresql://localhost/app';
const workerDsn = 'postgresql://localhost/worker';
const sharedDsn = 'postgresql://localhost/shared';
const results = [];
for (const [role, optIn, workerAvailable, legacy, bypass = true] of [
  ['api', null, true, false],
  ['api', 'false', true, false],
  ['api', 'true', false, false],
  ['api', 'true', true, false],
  ['api', 'true', false, true],
  ['api', 'true', false, true, false],
  ['worker', 'false', true, false],
  ['all', 'true', true, false],
]) {
  capable = bypass;
  process.env.ROLE = role;
  process.env.DATABASE_URL = legacy ? sharedDsn : '';
  if (legacy) {
    delete process.env.APP_DATABASE_URL;
    delete process.env.WORKER_DATABASE_URL;
  } else {
    process.env.APP_DATABASE_URL = appDsn;
    process.env.WORKER_DATABASE_URL = workerAvailable ? workerDsn : '';
  }
  if (optIn === null) delete process.env.RUN_DRIVER_ORPHAN_SCAN;
  else process.env.RUN_DRIVER_ORPHAN_SCAN = optIn;
  scans = [];
  const application = await startApplication();
  await setImmediate();
  await application.stop();
  results.push(scans);
}
console.log(JSON.stringify(results));`,
      ],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: {
          ...process.env,
          PORT: '0',
          ALONG_HOST_TLS_CERT: undefined,
          ALONG_HOST_TLS_KEY: undefined,
        },
        encoding: 'utf8',
        timeout: 8000,
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout.trim().split(/\r?\n/).at(-1)!)).toEqual([
      [],
      [],
      [],
      ['postgresql://localhost/worker'],
      ['postgresql://localhost/shared'],
      [],
      ['postgresql://localhost/worker'],
      ['postgresql://localhost/worker'],
    ]);
  });

  it('loads maintenance assembly without opening pools, listeners, or timers', () => {
    const identity = new URL('../src/bootstrap/identity.ts', import.meta.url).href;
    const release = new URL('../src/bootstrap/release.ts', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--no-env-file',
        '--eval',
        `import ${JSON.stringify(identity)}; import ${JSON.stringify(release)}; console.log('loaded');`,
      ],
      {
        env: { ...process.env, DATABASE_URL: 'not-a-database-url', PORT: 'not-an-http-port' },
        encoding: 'utf8',
        timeout: 8000,
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe('loaded');
  });
});
