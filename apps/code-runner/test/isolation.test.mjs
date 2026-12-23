import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import test from 'node:test';

const SOCKET = process.env.SANDBOX_RUNNER_SOCKET || '/run/along-sandbox/runner.sock';
const SECRET = process.env.TEST_SANDBOX_SECRET;

function callSigned(
  path,
  body,
  { ownerId = randomUUID(), runId = randomUUID(), secret = SECRET, timeoutMs = 65_000 } = {},
) {
  const payload = JSON.stringify(body);
  const bytes = Buffer.from(payload, 'utf8');
  const headers = {
    'content-type': 'application/json',
    'content-length': bytes.length,
  };
  if (secret) {
    const timestamp = String(Date.now());
    const nonce = randomUUID();
    const digest = createHash('sha256').update(bytes).digest('hex');
    const signature = createHmac('sha256', secret)
      .update(['POST', path, timestamp, nonce, ownerId, runId, digest].join('\n'))
      .digest('hex');
    headers['X-Along-Runner-Timestamp'] = timestamp;
    headers['X-Along-Runner-Nonce'] = nonce;
    headers['X-Along-Runner-Owner'] = ownerId;
    headers['X-Along-Runner-Run'] = runId;
    headers['X-Along-Runner-Signature'] = signature;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath: SOCKET, path, method: 'POST', headers, signal: AbortSignal.timeout(timeoutMs) },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ statusCode: res.statusCode, json: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    req.end(bytes);
  });
}

test('rejects unsigned request on Unix socket with 401', async () => {
  const res = await callSigned(
    '/jobs/execute',
    { job_id: randomUUID(), runtime: 'python', code: 'print(1)' },
    { secret: null },
  );
  assert.equal(res.statusCode, 401);
});

test('enforces zero network, zero DNS, zero secret, CapEff=0, and read-only /work/in', async () => {
  assert.ok(SECRET, 'TEST_SANDBOX_SECRET must be provided');
  const inputBytes = Buffer.from('col1,col2\n1,2\n3,4\n', 'utf8');
  const inputSha = createHash('sha256').update(inputBytes).digest('hex');
  const code = `
import json, os, socket, urllib.request
checks = {}
checks['uid'] = os.getuid()
checks['gid'] = os.getgid()
checks['groups'] = os.getgroups()
with open('/proc/self/status') as f:
    status = f.read()
checks['cap_eff'] = [l.split(':')[1].strip() for l in status.splitlines() if l.startswith('CapEff:')][0]
checks['secret_in_env'] = any('SECRET' in k or 'AUTH' in k for k in os.environ)
with open('/proc/self/environ', 'rb') as f:
    proc_env = f.read().decode('utf-8', 'replace')
checks['secret_in_proc_environ'] = 'SANDBOX_RUNNER_AUTH_SECRET' in proc_env

# Verify /work/in is truly read-only and un-chmoddable
in_path = os.path.join(os.environ['WORK_IN'], 'data.csv')
for label, fn in [
    ('write_in', lambda: open(in_path, 'a')),
    ('chmod_in', lambda: os.chmod(in_path, 0o666)),
    ('write_root', lambda: open('/root_escape_test', 'w')),
    ('connect_socket', lambda: socket.socket(socket.AF_UNIX).connect('${SOCKET}')),
    ('read_pid1_env', lambda: open('/proc/1/environ', 'rb').read()),
    ('kill_pid1', lambda: os.kill(1, 0)),
    ('dns', lambda: socket.getaddrinfo('example.com', 443)),
    ('public_ip', lambda: socket.create_connection(('1.1.1.1', 443), timeout=1)),
    ('private_ip', lambda: socket.create_connection(('10.0.0.1', 80), timeout=1)),
    ('metadata_ip', lambda: socket.create_connection(('169.254.169.254', 80), timeout=1)),
]:
    try:
        fn()
        checks[label] = 'ALLOWED_BAD'
    except Exception as e:
        checks[label] = type(e).__name__

print(json.dumps(checks))
`;
  const res = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'python',
    code,
    inputs: [{ name: 'data.csv', sha256: inputSha, content_base64: inputBytes.toString('base64') }],
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'ok', res.json.stderr);
  const checks = JSON.parse(res.json.stdout);
  assert.equal(checks.uid, 10003);
  assert.equal(checks.gid, 10003);
  assert.deepEqual(checks.groups, []);
  assert.equal(checks.cap_eff, '0000000000000000');
  assert.equal(checks.secret_in_env, false);
  assert.equal(checks.secret_in_proc_environ, false);
  for (const key of [
    'write_in',
    'chmod_in',
    'write_root',
    'connect_socket',
    'read_pid1_env',
    'kill_pid1',
    'dns',
    'public_ip',
    'private_ip',
    'metadata_ip',
  ]) {
    assert.notEqual(checks[key], 'ALLOWED_BAD', `${key} must be blocked`);
  }
});

test('rejects symlink escapes and generates real pandas/matplotlib/openpyxl artifacts', async () => {
  const code = `
import os, pandas as pd, matplotlib.pyplot as plt
os.symlink('/etc/passwd', os.path.join(os.environ['WORK_OUT'], 'escape.txt'))
df = pd.DataFrame({'item': ['A', 'B', 'C'], 'value': [10, 25, 15]})
df.to_excel(os.path.join(os.environ['WORK_OUT'], 'report.xlsx'), index=False)
fig, ax = plt.subplots()
ax.bar(df['item'], df['value'])
fig.savefig(os.path.join(os.environ['WORK_OUT'], 'chart.png'))
print('done')
`;
  const res = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'python',
    code,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'ok', res.json.stderr);
  const names = res.json.artifacts.map((a) => a.name).sort();
  assert.deepEqual(names, ['chart.png', 'report.xlsx']);
  assert.ok(
    res.json.rejected_outputs.some(
      (r) => r.filename === 'escape.txt' && r.reason === 'symlink_or_special',
    ),
  );
  const chart = Buffer.from(
    res.json.artifacts.find((a) => a.name === 'chart.png').bytes_base64,
    'base64',
  );
  assert.equal(chart.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const xlsx = Buffer.from(
    res.json.artifacts.find((a) => a.name === 'report.xlsx').bytes_base64,
    'base64',
  );
  assert.equal(xlsx.subarray(0, 4).toString('hex'), '504b0304');
});

test('terminates infinite loops via hard timeout and remains healthy afterward', async () => {
  const res = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'node',
    code: 'setInterval(() => {}, 1000);',
    timeout_ms: 500,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'timeout');

  const followUp = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'node',
    code: 'console.log("recovered")',
  });
  assert.equal(followUp.statusCode, 200);
  assert.equal(followUp.json.status, 'ok');
  assert.match(followUp.json.stdout, /recovered/u);
});

test('handles kill-before-start race cleanly', async () => {
  const jobId = randomUUID();
  const ownerId = randomUUID();
  const killRes = await callSigned(`/jobs/${jobId}/kill`, {}, { ownerId });
  assert.equal(killRes.statusCode, 200);
  const execRes = await callSigned(
    '/jobs/execute',
    {
      job_id: jobId,
      runtime: 'node',
      code: 'console.log("should not run")',
    },
    { ownerId },
  );
  assert.equal(execRes.statusCode, 200);
  assert.equal(execRes.json.status, 'runtime_error');
  assert.doesNotMatch(execRes.json.stdout, /should not run/u);
});

test('enforces /tmp noexec', async () => {
  const res = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'node',
    code: `
import { writeFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const bin = path.join(process.env.HOME, 'evil.sh');
writeFileSync(bin, '#!/bin/sh\\necho bad\\n');
chmodSync(bin, 0o755);
try {
  execFileSync(bin);
  console.log('ALLOWED_BAD');
} catch (err) {
  console.log(err.code || 'BLOCKED');
}
`,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'ok', res.json.stderr);
  assert.doesNotMatch(res.json.stdout, /ALLOWED_BAD/u);
});

test('reaps detached setsid descendants and rejects cross-owner kill poisoning', async () => {
  const jobId = randomUUID();
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const killA = await callSigned(`/jobs/${jobId}/kill`, {}, { ownerId: ownerA });
  assert.equal(killA.statusCode, 200);
  // Owner B must NOT be allowed to overwrite or poison Owner A's tombstone.
  const killB = await callSigned(`/jobs/${jobId}/kill`, {}, { ownerId: ownerB });
  assert.equal(killB.statusCode, 403);

  const orphanJobId = randomUUID();
  const orphanRes = await callSigned('/jobs/execute', {
    job_id: orphanJobId,
    runtime: 'python',
    timeout_ms: 400,
    code: `
import os, subprocess, time
p = subprocess.Popen(['/opt/venv/bin/python3', '-c', 'import time; time.sleep(60)'], start_new_session=True)
print('spawned', p.pid, flush=True)
time.sleep(60)
`,
  });
  assert.equal(orphanRes.statusCode, 200);
  assert.equal(orphanRes.json.status, 'timeout');
  assert.match(orphanRes.json.stdout, /spawned \d+/u);

  // Verify zero surviving uid=10003 processes AND old job directory deleted after reclamation.
  const check = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'python',
    code: `
import json, os
alive = []
for entry in os.listdir('/proc'):
    if not entry.isdigit(): continue
    pid = int(entry)
    if pid == os.getpid(): continue
    try:
        with open(f'/proc/{pid}/status') as f:
            for line in f:
                if line.startswith('Uid:'):
                    if '10003' in line.split()[1:]:
                        alive.append(pid)
    except OSError:
        pass
print(json.dumps({'alive': len(alive), 'old_dir_exists': os.path.exists('/tmp/jobs/${orphanJobId}')}))
`,
  });
  assert.equal(check.statusCode, 200);
  assert.equal(check.json.status, 'ok', check.json.stderr);
  assert.deepEqual(JSON.parse(check.json.stdout), { alive: 0, old_dir_exists: false });
});

test('reclaims malicious chmod 000 outputs and recovers cleanly', async () => {
  const res = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'python',
    code: `
import os
out = os.environ['WORK_OUT']
p = os.path.join(out, 'locked.txt')
with open(p, 'w') as f:
    f.write('secret')
os.chmod(p, 0o000)
os.chmod(out, 0o000)
`,
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.status, 'ok', res.json.stderr);

  const followUp = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'node',
    code: 'console.log("reclaimed_ok")',
  });
  assert.equal(followUp.statusCode, 200);
  assert.equal(followUp.json.status, 'ok');
  assert.match(followUp.json.stdout, /reclaimed_ok/u);
});

test('enforces 10-file and 20 MiB output limits', async () => {
  const tooMany = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'python',
    code: `
import os
out = os.environ['WORK_OUT']
for i in range(11):
    with open(os.path.join(out, f'f{i}.txt'), 'w') as f:
        f.write('ok')
`,
  });
  assert.equal(tooMany.statusCode, 200);
  assert.equal(tooMany.json.status, 'output_limit_exceeded');
  assert.deepEqual(tooMany.json.artifacts, []);

  const tooBig = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'python',
    code: `
import os
with open(os.path.join(os.environ['WORK_OUT'], 'big.txt'), 'wb') as f:
    f.write(b'a' * (21 * 1024 * 1024))
`,
  });
  assert.equal(tooBig.statusCode, 200);
  assert.equal(tooBig.json.status, 'output_limit_exceeded');
  assert.deepEqual(tooBig.json.artifacts, []);
});

test('survives pids_limit exhaustion and real OOM and remains healthy afterward', async () => {
  const forkRes = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'python',
    timeout_ms: 5_000,
    code: `
import subprocess, time
procs = []
blocked = False
try:
    for _ in range(200):
        procs.append(subprocess.Popen(['/bin/sleep', '5']))
except Exception as e:
    blocked = True
    print('blocked:', type(e).__name__, len(procs), flush=True)
if not blocked:
    raise RuntimeError('fork storm unexpectedly spawned 200 processes')
time.sleep(0.1)
`,
  });
  assert.equal(forkRes.statusCode, 200);
  assert.match(forkRes.json.stdout, /blocked:/u);

  const oomRes = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'python',
    timeout_ms: 15_000,
    code: `
chunks = []
while True:
    # Touch every page so Linux cgroup OOM killer fires immediately instead of lazy zero-page commit.
    chunks.append(b'x' * (128 * 1024 * 1024))
`,
  });
  assert.equal(oomRes.statusCode, 200);
  assert.equal(oomRes.json.status, 'oom', JSON.stringify(oomRes.json));

  const next = await callSigned('/jobs/execute', {
    job_id: randomUUID(),
    runtime: 'node',
    code: 'console.log("after_limits_ok")',
  });
  assert.equal(next.statusCode, 200);
  assert.equal(next.json.status, 'ok', next.json.stderr);
  assert.match(next.json.stdout, /after_limits_ok/u);
});
