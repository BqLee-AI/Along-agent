// Generate an OCI Localhost profile for the runner container only. Kubernetes
// NetworkPolicy cannot separate Chromium from a networked sidecar in one Pod.
import { readFileSync } from 'node:fs';

const base = JSON.parse(
  readFileSync(new URL('../../apps/browser-runner/seccomp-chromium.json', import.meta.url), 'utf8'),
);
const arch = process.argv[2];
if (arch !== 'amd64' && arch !== 'arm64')
  throw new Error('Specify the node architecture: amd64 or arm64');

// Docker evaluates includes/excludes itself; OCI does not. Resolve for a
// modern Linux node with ALL capabilities dropped, native ABI only.
const syscalls = [];
for (const { includes, excludes, names, ...rule } of base.syscalls) {
  if (
    includes?.caps ||
    (includes?.arches && !includes.arches.includes(arch)) ||
    excludes?.arches?.includes(arch)
  )
    continue;
  const allowed = names.filter(
    (name) => name !== 'socket' && name !== 'socketcall' && !name.startsWith('io_uring_'),
  );
  if (allowed.length) syscalls.push({ names: allowed, ...rule });
}
for (const value of [1, 16]) {
  // AF_UNIX for transport, AF_NETLINK for local interface queries.
  syscalls.push({
    names: ['socket'],
    action: 'SCMP_ACT_ALLOW',
    args: [{ index: 0, value, op: 'SCMP_CMP_EQ' }],
  });
}
console.log(
  JSON.stringify({
    defaultAction: base.defaultAction,
    defaultErrnoRet: base.defaultErrnoRet,
    architectures: [arch === 'amd64' ? 'SCMP_ARCH_X86_64' : 'SCMP_ARCH_AARCH64'],
    syscalls,
  }),
);
