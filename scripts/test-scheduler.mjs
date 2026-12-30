import { $ } from 'bun';
import { existsSync } from 'node:fs';

// An empty argv would make Bun discover unrelated suites. A missing file among
// valid filters would silently narrow the dedicated scheduler run.
const files = (await Bun.file('ci/scheduler-tests.txt').text()).trim().split(/\r?\n/);
for (const file of files) {
  if (!/^\.\/apps\/api\/test\/integration\/[\w-]+\.test\.ts$/.test(file) || !existsSync(file)) {
    throw new Error(`Invalid scheduler test path: ${JSON.stringify(file)}`);
  }
}
await $`bun test --parallel=4 --timeout 30000 ${files} ${process.argv.slice(2)}`;
