import { readFileSync } from 'node:fs';
import { verifyJunit } from './verify-junit.mjs';

// Keep expectations independent of test discovery: dropping a suite must fail CI.
const both = [
  'approval',
  'rejected',
  'reminder-approval',
  'cancel',
  'replay',
  'dto',
  'tool-denied',
  'external-action-approval',
  'external-action-frozen-presentation',
  'external-action-session-expiry',
  'external-action-execution',
  'external-action-disclosure',
  'context',
  'recurring-reminders',
  'parallel-read',
  'delegated-create',
  'delegated-workspace',
  'delegated-workspace-conflict',
  'delegated-workspace-full',
  'delegated-workspace-goal-correction',
  'delegated-workspace-split-read-evidence',
  'delegated-workspace-invalid-literal',
  'delegated-workspace-empty',
];
const timezone = [
  'control-correction',
  'control-exhausted',
  'unsupported',
  'save-clear',
  'single-use-context',
  'forged-receipt',
  'cancel-accepted',
  'revoke-accepted',
];
const required = ['D8.delegated-workspace-no-reread.http', 'D8.delegated-workspace-unknown.http'];
required.push('in-process handler shape', 'over HTTP');
for (const mode of ['local', 'http']) {
  required.push(
    `${mode}: official native creates independent reminders with frozen receipts, inbound replay and read-only recovery`,
    `${mode}: a direct DST clarification exposes real candidates and creates only the explicitly selected fold`,
  );
  for (const id of both) required.push(`D8.${id}.${mode}`);
  for (const id of timezone) required.push(`D8.timezone-${mode}-${id}`);
}
const result = verifyJunit(readFileSync(process.argv[2], 'utf8'), required, 'D8 consumers');
console.log(`D8: ${result.passed} required consumers passed exactly once (${result.total} tests).`);
