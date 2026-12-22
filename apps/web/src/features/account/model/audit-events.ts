import { z } from 'zod';
import { readEnvelope } from '@/shared/http/client';
import { api } from '@/shared/http/eden';

export const filters = ['全部', '登录与会话', '凭据与密钥', '订阅与权益', '审批'] as const;
export type Filter = (typeof filters)[number];
const events: Record<string, [string, Exclude<Filter, '全部'>]> = {
  'auth.sign_in': ['登录', '登录与会话'],
  'auth.sign_out': ['退出登录', '登录与会话'],
  'auth.sign_up': ['注册账户', '登录与会话'],
  'auth.session_revoke': ['撤销会话', '登录与会话'],
  'auth.invitation': ['成员邀请', '登录与会话'],
  'account.status_change': ['账户状态变更', '登录与会话'],
  'auth.password_change': ['修改密码', '凭据与密钥'],
  'auth.password_reset': ['重置密码', '凭据与密钥'],
  'auth.extension_token': ['浏览器扩展令牌', '凭据与密钥'],
  'credential.model_provider': ['模型服务商凭据', '凭据与密钥'],
  'credential.mcp_server': ['MCP 服务凭据', '凭据与密钥'],
  'external_action.approval': ['外部行动批准', '审批'],
  'credential.feishu': ['飞书凭据', '凭据与密钥'],
  'credential.tencent_docs': ['腾讯文档凭据', '凭据与密钥'],
  'credential.email': ['邮箱凭据', '凭据与密钥'],
  'credential.wechat': ['微信凭据', '凭据与密钥'],
  'credential.key_rotation': ['密钥轮换', '凭据与密钥'],
  'billing.subscription_change': ['订阅变更', '订阅与权益'],
  'entitlement.override_change': ['权益调整', '订阅与权益'],
};
const outcomes = {
  succeeded: '成功',
  failed: '失败',
  denied: '已拒绝',
  rate_limited: '已限流',
};
const actions = new Map(
  Object.entries({
    create: '创建',
    update: '更新',
    import: '导入',
    delete: '删除',
    revoke: '撤销',
    connect: '连接',
    disconnect: '断开连接',
    authorize: '授权',
    propose: '创建提案',
    confirm: '确认',
    reject: '拒绝',
    revise: '修改提案',
    resolve_not_effective: '登记未生效核对',
    permit: '记录一次写许可',
    receipt: '记录上游回执',
    receipt_conflict: '记录矛盾回执',
    failed: '记录明确未受理',
    unknown: '记录结果未知',
    recover_unknown: '恢复未知结果记录',
    transport_drained: '记录传输结束',
    never_started: '记录未发起调用',
    process_exit_verified: '记录原执行进程退出',
    resend: '重新发送',
    accept: '接受',
    accept_invitation: '接受邀请',
    self_signup: '自助注册',
    revoke_one: '撤销单个会话',
    revoke_all: '撤销全部会话',
    revoke_other: '撤销其他会话',
    disable: '停用账户',
    request_deletion: '申请删除账户',
    initialize: '初始化',
    bind_local: '绑定本机账户',
    claim: '认领账户',
    admit_local: '本机准入',
    reset_local: '本机重置',
  }),
);

const resources = new Map(
  Object.entries({
    account: '账户',
    session: '会话',
    invitation: '邀请',
    extension_token: '扩展令牌',
    model_provider: '模型服务商',
    mcp_server: 'MCP 服务',
    external_action_approval: '外部行动批准',
    email_connection: '邮箱连接',
    feishu_bot: '飞书机器人',
    feishu_bot_connection: '飞书机器人连接',
    tencent_docs_connection: '腾讯文档连接',
    office_learning_grant: '学习授权',
    office_learning_oauth: '学习授权凭据',
    office_learning_device_attempt: '设备授权',
    subscription: '订阅',
    entitlement_override: '权益调整',
  }),
);

// The owner projection exposes only a sanitized action, never network identifiers
// or raw audit metadata. Do not substitute the list request's own request_id.
const auditPage = z.object({
  items: z.array(
    z.object({
      id: z.string().uuid(),
      event_type: z.string(),
      outcome: z.enum(['succeeded', 'failed', 'denied', 'rate_limited']),
      action: z.string().nullable(),
      resource_type: z.string().nullable(),
      recorded_at_utc: z.string().datetime(),
    }),
  ),
  next_cursor: z.string().nullable(),
});
type AuditEvent = z.infer<typeof auditPage>['items'][number];

export async function readAuditEvents(cursor: string | null, signal: AbortSignal) {
  try {
    const response = await api.api.v1.me['audit-events'].get({
      query: cursor === null ? {} : { before: cursor },
      fetch: { signal },
    });
    const page = auditPage.parse(await readEnvelope(response));
    return { items: page.items, nextCursor: page.next_cursor };
  } catch (cause) {
    // ReadControls renders the error message. Keep request IDs and raw diagnostics out of the log.
    throw new Error('暂时无法读取审计记录，请重试。', { cause });
  }
}

export function matchesAuditFilter(event: AuditEvent, filter: Filter) {
  return filter === '全部' || events[event.event_type]?.[1] === filter;
}

export function describeAuditEvent(event: AuditEvent) {
  return {
    title: events[event.event_type]?.[0] ?? '其他安全事件',
    outcome: outcomes[event.outcome],
    detail: [
      event.action && (actions.get(event.action) ?? event.action),
      event.resource_type && (resources.get(event.resource_type) ?? event.resource_type),
    ]
      .filter(Boolean)
      .join(' · '),
  };
}
