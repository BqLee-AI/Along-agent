#!/usr/bin/env bun
// 共享包通过 `"bun": "./src/index.ts"` 条件导出直接提供源码，单测不前置 build:packages。
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 双引号兼容 cmd 与 POSIX shell，避免单引号成为 Windows 下的 glob 字节。
// The browser/code runner tests use the private sockets and network namespace in their dedicated workflows.
// The Web Playwright E2E suite runs exclusively via the dedicated `test:e2e` / `web-e2e` entrypoints.
const UNIT_COMMAND =
  'bun test --parallel=4 --path-ignore-patterns "**/test/{integration,contracts}/**" --path-ignore-patterns "**/browser-test/**" --path-ignore-patterns "**/e2e/**" --path-ignore-patterns "**/browser-runner/test/**" --path-ignore-patterns "**/code-runner/test/**" ./apps ./packages ./scripts/test';

export function runUnit() {
  return spawnSync(UNIT_COMMAND, { cwd: process.cwd(), stdio: 'inherit', shell: true });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runUnit().status ?? 1);
}
