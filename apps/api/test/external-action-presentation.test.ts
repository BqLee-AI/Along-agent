import { expect, test } from 'bun:test';
import {
  digest,
  canonicalJson,
  freezePresentation,
} from '../src/features/approvals/external-actions/presentation.js';
import type { ExternalAction } from '@along/contracts';
const emailAction: ExternalAction = {
  kind: 'email_send',
  sender: 'me@example.test',
  envelope_recipients: ['recipient@example.test'],
  to: ['recipient@example.test'],
  cc: [],
  bcc: [],
  subject: 'Review',
  body: '正文\r\n  ',
};
import { randomUUID } from 'node:crypto';

test('frozen presentation hashes exact contents, order, scope, and not jsonb key ordering', () => {
  const row = {
    id: randomUUID(),
    owner_id: randomUUID(),
    source_kind: 'standing' as const,
    source_invocation_id: null,
    standing_run_id: randomUUID(),
    source_action_ordinal: 0,
    delegation_id: 'trusted',
    source_evidence: { b: 2, a: 1 },
    correlation_basis: { namespace: 'email', identity: 'message' },
    action_correlation_key: 'a'.repeat(64),
    target_connection_id: randomUUID(),
    target_purpose: 'email_send' as const,
    target_grant_revision: randomUUID(),
    expires_at: new Date('2030-01-01T00:00:00Z'),
    replaces_approval_id: null,
  };
  const first = freezePresentation(row, emailAction);
  expect(first.seen_content.endsWith(emailAction.body)).toBe(true);
  expect(freezePresentation({ ...row, source_evidence: { a: 1, b: 2 } }, emailAction)).toEqual(
    first,
  );
  expect(
    freezePresentation(row, { ...emailAction, body: emailAction.body + ' ' }).presentation_hash,
  ).not.toBe(first.presentation_hash);
  expect(
    freezePresentation({ ...row, target_grant_revision: randomUUID() }, emailAction)
      .presentation_hash,
  ).not.toBe(first.presentation_hash);
  expect(
    freezePresentation(row, { ...emailAction, envelope_recipients: ['a', 'b'] }).presentation_hash,
  ).not.toBe(
    freezePresentation(row, { ...emailAction, envelope_recipients: ['b', 'a'] }).presentation_hash,
  );
  expect(digest('domain', 'a', 'bc')).not.toBe(digest('domain', 'ab', 'c'));
  for (const body of ['\0', '\ud800', '\udc00'])
    expect(() => freezePresentation(row, { ...emailAction, body })).toThrow(
      'Invalid text encoding',
    );
  expect(canonicalJson('中文😀\n ')).toBe(JSON.stringify('中文😀\n '));
});
