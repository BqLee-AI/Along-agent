'use client';

import type { ReactNode } from 'react';
import * as auth from '@along/contracts';
import { LoaderCircle } from 'lucide-react';
import type { z } from 'zod';
import { Button } from '@lorelum/lumen-ui/components/button';
import { useAccountCollection } from '../viewmodel/use-account-collection';
import type { AccountCollection } from '../model/account-actions';
import AccountActionForm from './AccountActionForm';

const currentPassword = {
  name: 'current_password',
  label: '当前密码',
  type: 'password' as const,
  autoComplete: 'current-password',
};
const confirmed = { name: 'confirmed', label: '我确认此操作', type: 'checkbox' as const };

const deliveryLabels: Record<auth.DeliveryView['status'], string> = {
  queued: '排队中',
  submitting: '提交中',
  submitted: '邮件供应商已接受（不代表送达）',
  failed: '提交失败',
  unknown: '提交结果未知',
  suppressed: '已抑制',
};
const invitationLabels: Record<auth.InvitationView['state'], string> = {
  pending: '待接受',
  accepted: '已接受',
  revoked: '已撤销',
  expired: '已过期',
};
const userStatusLabels: Record<auth.ManagedAccountView['status'], string> = {
  active: '使用中',
  disabled: '已停用',
  deleted_requested: '已申请删除',
};

function Delivery({ delivery }: { delivery: auth.DeliveryView }) {
  return (
    <p className="text-[13px] leading-5 text-muted-foreground">
      邮件状态：{deliveryLabels[delivery.status]} ·{' '}
      <time dateTime={delivery.updated_at}>{delivery.updated_at}</time>
    </p>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 space-y-4 border-t border-border/60 pt-6">
      <h2 className="text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Collection<T extends { id: string }>({
  path,
  schema,
  title,
  render,
}: {
  path: AccountCollection;
  schema: z.ZodType<{ items: T[]; next_cursor: string | null }>;
  title: string;
  render: (item: T) => ReactNode;
}) {
  const { items, cursor, busy, error, load } = useAccountCollection(path, schema);
  return (
    <section className="min-w-0 space-y-4 border-t border-border/60 pt-6" aria-busy={busy}>
      <h2 className="text-base font-semibold">{title}</h2>
      {error ? (
        <p role="alert" className="along-feedback text-sm leading-6 text-destructive">
          {error}
        </p>
      ) : null}
      {items.map((item) => (
        <article
          key={item.id}
          className="min-w-0 space-y-4 rounded-xl bg-foreground/5 p-4 text-sm leading-6"
        >
          {render(item)}
        </article>
      ))}
      {!busy && !error && items.length === 0 ? (
        <p className="text-sm text-muted-foreground">暂无记录。</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="glass" color="default" disabled={busy} onClick={() => void load()}>
          重新读取
        </Button>
        {cursor ? (
          <Button variant="glass" color="default" disabled={busy} onClick={() => void load(cursor)}>
            读取下一页
          </Button>
        ) : null}
        <span role="status" className="inline-flex size-4 shrink-0">
          {busy ? (
            <>
              <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
              <span className="sr-only">正在读取…</span>
            </>
          ) : null}
        </span>
      </div>
    </section>
  );
}

/** Renders only the selected self-service or installation-admin setting. */
export default function AccountDashboard({
  account,
  csrfToken,
  section,
}: {
  account: auth.AccountView;
  csrfToken: string;
  section: 'contact' | 'password' | 'sessions' | 'admin' | 'deletion';
}) {
  if (section === 'contact')
    return (
      <div className="space-y-5">
        <p className="rounded-xl border border-separator bg-foreground/5 px-4 py-3 text-sm leading-6">
          {account.contact.state === 'verified'
            ? `已验证：${account.contact.masked_email}`
            : '尚未绑定已验证邮箱'}
        </p>
        {account.contact.verified_at ? (
          <p className="text-[13px] leading-5 text-muted-foreground">
            验证时间：
            <time dateTime={account.contact.verified_at}>{account.contact.verified_at}</time>
          </p>
        ) : null}
        {account.pending_contact ? (
          <div className="space-y-2 rounded-xl bg-foreground/5 p-4 text-sm leading-6">
            <p>待验证：{account.pending_contact.masked_email}</p>
            <p>有效期至 {account.pending_contact.expires_at}</p>
            <Delivery delivery={account.pending_contact.delivery} />
            <p className="text-[13px] leading-5 text-muted-foreground">
              新请求会使上一封验证链接失效；原已验证邮箱在验证成功前保留。
            </p>
          </div>
        ) : null}
        <AccountActionForm
          path="contact/request"
          title={account.pending_contact ? '重发验证邮件' : '发送验证邮件'}
          fields={[
            { name: 'email', label: '联系邮箱', type: 'email', autoComplete: 'email' },
            currentPassword,
          ]}
          inputSchema={auth.authContactRequestSchema}
          resultSchema={auth.authContactRequestedSchema}
          csrfToken={csrfToken}
          success="验证请求已接受。请检查邮件；目前无法确认是否送达。"
        />
      </div>
    );

  if (section === 'password')
    return (
      <AccountActionForm
        path="password/change"
        title="保存新密码"
        description="密码更新后，所有会话将退出。"
        fields={[
          currentPassword,
          {
            name: 'new_password',
            label: '新密码（8–128 位）',
            type: 'password',
            autoComplete: 'new-password',
          },
        ]}
        inputSchema={auth.authPasswordChangeSchema}
        resultSchema={auth.authPasswordChangedSchema}
        csrfToken={csrfToken}
        success="密码已更新，所有会话已撤销。请重新登录。"
      />
    );

  if (section === 'sessions')
    return (
      <div className="grid gap-4 @2xl/workspace:grid-cols-2">
        {(['others', 'all'] as const).map((scope) => (
          <div key={scope} className="rounded-xl border border-separator p-4">
            <AccountActionForm
              danger={scope === 'all'}
              path="sessions/revoke"
              title={scope === 'others' ? '撤销其他全部会话' : '撤销全部会话'}
              description={scope === 'others' ? '保留当前会话。' : '此设备也会退出，需要重新登录。'}
              values={{ scope }}
              fields={[currentPassword]}
              inputSchema={auth.authSessionsRevokeSchema}
              resultSchema={auth.authSessionRevokedSchema}
              csrfToken={csrfToken}
              success={
                scope === 'all' ? '全部会话已撤销，请重新登录。' : '其他会话已撤销，当前会话保留。'
              }
            />
          </div>
        ))}
      </div>
    );

  if (section === 'admin')
    return account.installation_admin ? (
      <div className="min-w-0 space-y-7">
        <Section title="邀请普通账户">
          <p className="text-sm leading-6 text-muted-foreground">
            邀请不会授予跨用户资料访问权。接受者必须独立设置密码并正式登录。
          </p>
          {account.contact.state === 'verified' ? (
            <AccountActionForm
              path="invitations"
              title="创建邀请"
              values={{ idempotency_key: null }}
              fields={[
                { name: 'email', label: '受邀邮箱', type: 'email', autoComplete: 'email' },
                currentPassword,
              ]}
              inputSchema={auth.authInvitationCreateSchema}
              resultSchema={auth.authInvitationCreatedSchema}
              csrfToken={csrfToken}
              success="邀请已创建。请读取列表查看邮件状态，不代表已送达。"
            />
          ) : (
            <p className="text-sm leading-6">请先验证本人的联系邮箱，再创建邀请。</p>
          )}
        </Section>
        <Collection
          path="invitations"
          schema={auth.authInvitationsSchema}
          title="邀请记录"
          render={(invitation) => (
            <>
              <h3 className="font-semibold">{invitation.masked_email}</h3>
              <p>
                状态：{invitationLabels[invitation.state]} · 第 {invitation.generation} 代
              </p>
              <p>到期：{invitation.expires_at}</p>
              <Delivery delivery={invitation.delivery} />
              {invitation.state === 'pending' || invitation.state === 'expired' ? (
                <>
                  <AccountActionForm
                    path={{ kind: 'invitation-resend', id: invitation.id }}
                    title="发送新一代邀请"
                    values={{ idempotency_key: null }}
                    fields={[currentPassword]}
                    inputSchema={auth.authInvitationResendSchema}
                    resultSchema={auth.authInvitationCreatedSchema}
                    csrfToken={csrfToken}
                    success="新一代邀请已接受，旧链接失效。请只读核对邮件状态。"
                  />
                  <AccountActionForm
                    path={{ kind: 'invitation-revoke', id: invitation.id }}
                    title="撤销邀请"
                    danger
                    fields={[currentPassword]}
                    inputSchema={auth.authInvitationRevokeSchema}
                    resultSchema={auth.authInvitationRevokedSchema}
                    csrfToken={csrfToken}
                    success="邀请已撤销。"
                  />
                </>
              ) : null}
            </>
          )}
        />
        <Collection
          path="users"
          schema={auth.authUsersSchema}
          title="账户管理"
          render={(user) => (
            <>
              <h3 className="font-semibold">{user.display_name}</h3>
              <p>
                {userStatusLabels[user.status]} · {user.masked_email ?? '无已验证邮箱'} ·{' '}
                {user.admitted ? '已准入' : '未准入'}
              </p>
              {user.installation_admin ? (
                <p>唯一管理员受保护，不可在线停用或申请删除。</p>
              ) : user.status === 'active' ? (
                <AccountActionForm
                  path={{ kind: 'user-disable', id: user.id }}
                  title="停用此普通账户"
                  danger
                  fields={[currentPassword, confirmed]}
                  inputSchema={auth.authDisableUserSchema}
                  resultSchema={auth.authUserDisabledSchema}
                  csrfToken={csrfToken}
                  success="账户已停用，其访问资格已撤销。"
                />
              ) : null}
            </>
          )}
        />
      </div>
    ) : null;

  return (
    <div className="space-y-4">
      {account.installation_admin ? (
        <p className="text-sm leading-6">
          唯一管理员受保护，不能在线申请删除。请联系部署者使用正式本机维护流程。
        </p>
      ) : (
        <>
          <p className="text-sm leading-6 text-muted-foreground">
            申请后账户立即失去访问资格；这不表示历史数据已物理删除。
          </p>
          <AccountActionForm
            path="deletion-request"
            title="提交删除申请并退出"
            danger
            fields={[currentPassword, confirmed]}
            inputSchema={auth.authDeletionRequestSchema}
            resultSchema={auth.authDeletionRequestedSchema}
            csrfToken={csrfToken}
            success="删除申请已记录，所有会话已撤销。此回执不是物理删除完成证明。"
          />
        </>
      )}
    </div>
  );
}
