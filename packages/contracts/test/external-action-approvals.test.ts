import { expect, test } from 'bun:test';
import {
  ExternalActionDecisionBodySchema,
  ExternalActionRevisionBodySchema,
  ExternalActionReconciliationBodySchema,
} from '../src/index.js';

const key = '11111111-1111-4111-8111-111111111111';
const hash = 'a'.repeat(64);
const email = {
  kind: 'email_send',
  sender: 'me@example.test',
  envelope_recipients: ['you@example.test'],
  to: ['you@example.test'],
  cc: [],
  bcc: [],
  subject: 'Review',
  body: '正文\r\n  ',
};

test('external action decisions preserve exact contents and reject untrusted state fields', () => {
  const schema = ExternalActionDecisionBodySchema;
  const body = { idempotency_key: key, presentation_hash: hash, seen_content: email.body };
  expect(schema.safeParse(body)).toMatchObject({ success: true, data: body });
  expect(schema.safeParse({ ...body, state: 'approved' }).success).toBe(false);
  expect(schema.safeParse({ ...body, seen_content: undefined }).success).toBe(false);
});

test('revision carries one complete replacement, not the old body or model-supplied authority', () => {
  const schema = ExternalActionRevisionBodySchema;
  const body = {
    idempotency_key: key,
    presentation_version: 'external-action/v1',
    presentation_hash: hash,
    replacement: email,
  };
  expect(schema.safeParse(body)).toMatchObject({ success: true, data: body });
  expect(schema.safeParse({ ...body, seen_content: email.body }).success).toBe(false);
  expect(
    schema.safeParse({ ...body, replacement: { ...email, action_correlation_key: hash } }).success,
  ).toBe(false);
});

test('unknown reconciliation requires an explicit confirmation and binds the original permit and correlation', () => {
  const schema = ExternalActionReconciliationBodySchema;
  const body = {
    idempotency_key: key,
    permit_id: key,
    action_correlation_key: hash,
    basis: 'Confirmed not received.',
    confirmed_not_effective: true,
  };
  expect(schema.safeParse(body)).toMatchObject({ success: true, data: body });
  expect(schema.safeParse({ ...body, confirmed_not_effective: false }).success).toBe(false);
  expect(schema.safeParse({ ...body, basis: '' }).success).toBe(false);
  expect(schema.safeParse({ ...body, permit_id: undefined }).success).toBe(false);
});
