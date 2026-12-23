import { createHash } from 'node:crypto';
import { ExternalActionSchema, MAX_HTTP_BODY_BYTES, type ExternalAction } from '@along/contracts';
import {
  ApplicationError,
  presentationMismatch,
  validationError,
} from '../../../platform/errors.js';
import type { ExternalActionRow } from './store.js';

export const presentationVersion = 'external-action/v1';
const sampleKey = '11111111-1111-4111-8111-111111111111';
const sampleHash = 'a'.repeat(64);

// Canonical object order is independent of PG jsonb key order. Arrays are ordered
// facts (including recipients); never sort or normalize their content.
export function canonicalJson(value: unknown): string {
  if (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return JSON.stringify(value);
  if (typeof value === 'string') {
    if (value.includes('\0') || /\p{Surrogate}/u.test(value))
      throw validationError('Invalid text encoding.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (
    value &&
    typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) => `${canonicalJson(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`;
  }
  throw validationError('Invalid frozen action.');
}
export function digest(domain: string, ...fields: unknown[]): string {
  const hash = createHash('sha256');
  for (const field of [domain, ...fields]) {
    const bytes = canonicalJson(field);
    hash.update(`${Buffer.byteLength(bytes)}:`).update(bytes);
  }
  return hash.digest('hex');
}
export function assertRequestSize(value: unknown): void {
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_HTTP_BODY_BYTES)
    throw new ApplicationError(413, 'PAYLOAD_TOO_LARGE', 'request body too large');
}
export function freezePresentation(
  row: Pick<
    ExternalActionRow,
    | 'id'
    | 'owner_id'
    | 'source_kind'
    | 'source_invocation_id'
    | 'standing_run_id'
    | 'source_action_ordinal'
    | 'delegation_id'
    | 'source_evidence'
    | 'correlation_basis'
    | 'action_correlation_key'
    | 'target_connection_id'
    | 'target_purpose'
    | 'target_grant_revision'
    | 'expires_at'
    | 'replaces_approval_id'
  >,
  candidate: ExternalAction,
) {
  const parsed = ExternalActionSchema.safeParse(candidate);
  if (!parsed.success) throw validationError('Invalid external action.');
  const action = parsed.data;
  // Keep the actual text (including newlines and trailing spaces) in the exact
  // presentation. Byte lengths delimit text fields even when their contents
  // resemble other field labels; ordered identity arrays retain JSON quoting.
  const text = (label: string, value: string) =>
    `${label}（UTF-8 ${Buffer.byteLength(value)} 字节）\n${value}`;
  const body = (
    action.kind === 'email_send'
      ? [
          '发送邮件',
          `发件身份：${JSON.stringify(action.sender)}`,
          `实际信封收件人：${JSON.stringify(action.envelope_recipients)}`,
          `To：${JSON.stringify(action.to)}`,
          `Cc：${JSON.stringify(action.cc)}`,
          `Bcc：${JSON.stringify(action.bcc)}`,
          text('主题', action.subject),
          text('邮件正文', action.body),
        ]
      : action.kind === 'feishu_calendar_upsert'
        ? [
            action.mode === 'create' ? '新建飞书日程' : '更新飞书日程',
            `日历：${JSON.stringify(action.calendar_id)}`,
            `事件：${JSON.stringify(action.event_id)}`,
            `基线版本：${JSON.stringify(action.base_version)}`,
            `开始时间：${canonicalJson(action.start)}`,
            `结束时间：${canonicalJson(action.end)}`,
            `参与人：${JSON.stringify(action.participants)}`,
            text('邀请影响', action.invitation_effect),
            text('标题', action.title),
            text('描述', action.description),
          ]
        : [
            '修改飞书文档',
            `文档：${JSON.stringify(action.document_id)}`,
            `位置：${JSON.stringify(action.position)}`,
            `基线版本：${JSON.stringify(action.base_version)}`,
            text('可见影响', action.visibility_effect),
            text('变更前全文', action.before),
            text('变更后全文', action.after),
          ]
  ).join('\n\n');
  const hash = digest(
    presentationVersion,
    row.id,
    row.owner_id,
    row.source_kind,
    row.source_invocation_id,
    row.standing_run_id,
    row.source_action_ordinal,
    row.delegation_id,
    row.source_evidence,
    row.correlation_basis,
    row.action_correlation_key,
    row.target_connection_id,
    row.target_purpose,
    row.target_grant_revision,
    row.expires_at.toISOString(),
    row.replaces_approval_id,
    action,
    body,
  );
  assertRequestSize({ idempotency_key: sampleKey, presentation_hash: hash, seen_content: body });
  assertRequestSize({
    idempotency_key: sampleKey,
    presentation_version: presentationVersion,
    presentation_hash: sampleHash,
    replacement: action,
  });
  return {
    frozen_action: action,
    presentation_version: presentationVersion,
    presentation_hash: hash,
    seen_content: body,
  };
}

/** Stored preview bytes are not an authority. Rebuild with the version that
 * produced them, and require all frozen material to match before disclosure,
 * owner decisions, or execution permission. Unknown versions fail closed. */
export function assertFrozenPresentation(row: ExternalActionRow): void {
  if (row.presentation_version !== presentationVersion) throw presentationMismatch();
  let recomputed;
  try {
    recomputed = freezePresentation(row, row.frozen_action);
  } catch (error) {
    if (error instanceof ApplicationError) throw presentationMismatch();
    throw error;
  }
  if (
    recomputed.frozen_action.kind !== row.action_kind ||
    recomputed.presentation_hash !== row.presentation_hash ||
    recomputed.seen_content !== row.seen_content
  )
    throw presentationMismatch();
}
