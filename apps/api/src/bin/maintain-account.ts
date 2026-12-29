import { execFileSync } from 'node:child_process';
import { createConfiguredAccountService } from '../bootstrap/identity.js';
import { createAppPool } from '../db/pool.js';

const mode = process.argv[2];
if (
  !process.stdin.isTTY ||
  !process.stdout.isTTY ||
  process.argv.length !== 3 ||
  (mode !== 'bind' && mode !== 'reset')
) {
  console.error('请在受信交互终端使用 bind 或 reset，不接受口令参数。');
  process.exit(1);
}
const pool = createAppPool();
if (!pool) throw new Error('DATABASE_REQUIRED');

function password() {
  // Never fall back to visible input when the terminal cannot disable echo.
  const stty = (flag: string) => execFileSync('stty', [flag], { stdio: 'inherit' });
  stty('-echo');
  try {
    const first = prompt(mode === 'reset' ? '新口令：' : '原口令（未设置时输入新口令）：');
    console.log();
    if (!first || first !== prompt('再次输入口令：')) throw new Error('PASSWORD_MISMATCH');
    return first;
  } finally {
    stty('echo');
    console.log();
  }
}

try {
  const service = createConfiguredAccountService(pool);
  const candidates =
    mode === 'reset'
      ? await service.listPasswordResetCandidates()
      : await service.listMaintenanceCandidates();
  const eligible = candidates.filter((c) => c.eligible);
  if (!eligible.length) throw new Error('NO_CANDIDATES');
  for (const [i, candidate] of eligible.entries()) {
    console.log(i + 1, JSON.stringify(candidate.displayName));
  }
  const choice = prompt(mode === 'reset' ? '重置口令的账户序号：' : '绑定为管理员的账户序号：');
  const candidate = eligible[Number(choice) - 1];
  if (
    !candidate ||
    !choice ||
    !/^[1-9]\d*$/.test(choice) ||
    prompt('输入 CONFIRM 加空格和序号：') !== `CONFIRM ${choice}`
  )
    throw new Error('NOT_CONFIRMED');
  const { selection } = candidate;
  if (mode === 'reset') {
    await service.resetLocalPassword({ selection, confirmed: true, password: password() });
  } else {
    const loginName = prompt('登录名：');
    if (!loginName) throw new Error('LOGIN_REQUIRED');
    await service.bindLocal({ selection, confirmed: true, loginName, password: password() });
  }
  console.log('账户操作已提交。');
} catch {
  console.error('维护未完成，请核实账户资格、选择、确认及口令；如连接中断，先核实账户状态。');
  process.exitCode = 1;
} finally {
  await pool.end();
}
