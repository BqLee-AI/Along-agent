'use client';

import { useCallback, useRef, useState, type ReactNode } from 'react';
import * as auth from '@along/contracts';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import type { z } from 'zod';
import { Button } from '@lorelum/lumen-ui/components/button';
import { useAccountCollection } from '../viewmodel/use-account-collection';
import type { AccountCollection } from '../model/account-actions';
import AccountActionForm from './account-action-form';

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

const ADMIN_TABS = [
  { id: 'invite', label: '邀请成员' },
  { id: 'invitations', label: '邀请记录' },
  { id: 'users', label: '账户列表' },
] as const;

const SESSION_SCOPES = [
  {
    id: 'others',
    title: '仅退出其他设备',
    desc: '保留当前浏览器，安全登出其他已登录设备。',
    danger: false,
  },
  {
    id: 'all',
    title: '退出全部设备',
    desc: '包括当前设备在内全部下线，需要重新登录。',
    danger: true,
  },
] as const;

function Delivery({ delivery }: { delivery: auth.DeliveryView }) {
  return (
    <p className="text-xs leading-5 text-muted-foreground">
      邮件状态：{deliveryLabels[delivery.status]} ·{' '}
      <time dateTime={delivery.updated_at}>{delivery.updated_at}</time>
    </p>
  );
}

function Collection<T extends { id: string }>({
  path,
  schema,
  emptyText,
  actionBusy = false,
  render,
}: {
  path: AccountCollection;
  schema: z.ZodType<{ items: T[]; next_cursor: string | null }>;
  emptyText: string;
  actionBusy?: boolean;
  render: (item: T) => ReactNode;
}) {
  const { items, cursor, busy, error, load } = useAccountCollection(path, schema);
  return (
    <div className="space-y-3" aria-busy={busy}>
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{busy ? '正在同步列表…' : `共 ${items.length} 条记录`}</span>
        <button
          type="button"
          disabled={busy || actionBusy}
          onClick={() => {
            if (!actionBusy) void load();
          }}
          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 font-medium text-secondary-foreground hover:bg-muted disabled:opacity-50"
        >
          <RefreshCw className={busy ? 'along-spinner size-3.5' : 'size-3.5'} aria-hidden="true" />
          刷新
        </button>
      </div>

      {error ? (
        <p
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      ) : null}

      {items.length > 0 ? (
        <div className="space-y-2.5">
          {items.map((item) => (
            <article
              key={item.id}
              className="min-w-0 space-y-2.5 rounded-2xl border border-separator/80 bg-muted/25 p-4 text-sm"
            >
              {render(item)}
            </article>
          ))}
        </div>
      ) : busy ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-separator/60 py-8 text-sm text-muted-foreground">
          <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> 正在读取…
        </div>
      ) : !error ? (
        <div className="rounded-2xl border border-dashed border-separator py-8 text-center text-sm text-muted-foreground">
          {emptyText}
        </div>
      ) : null}

      {cursor ? (
        <div className="flex justify-center">
          <Button
            variant="clear"
            color="default"
            disabled={busy || actionBusy}
            onClick={() => {
              if (!actionBusy) void load(cursor);
            }}
          >
            加载更多
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function InvitationCard({
  invitation,
  csrfToken,
  onBusyChange,
}: {
  invitation: auth.InvitationView;
  csrfToken: string;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [action, setAction] = useState<'resend' | 'revoke' | null>(null);
  const [busy, setBusy] = useState(false);
  const handleBusy = useCallback(
    (next: boolean) => {
      setBusy(next);
      onBusyChange?.(next);
    },
    [onBusyChange],
  );
  const canManage = invitation.state === 'pending' || invitation.state === 'expired';
  const toggle = (next: 'resend' | 'revoke') => {
    if (!busy) setAction((cur) => (cur === next ? null : next));
  };

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="truncate font-semibold text-foreground">{invitation.masked_email}</h3>
          <p className="text-xs text-muted-foreground">到期：{invitation.expires_at}</p>
        </div>
        <span className="rounded-full border border-separator bg-surface px-2.5 py-0.5 text-xs text-secondary-foreground">
          {invitationLabels[invitation.state]} · 第 {invitation.generation} 代
        </span>
      </div>
      <Delivery delivery={invitation.delivery} />
      {canManage ? (
        <div className="space-y-3 border-t border-separator/70 pt-3">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => toggle('resend')}
              className={`h-8 cursor-pointer rounded-full border px-3 text-xs font-medium disabled:opacity-50 ${
                action === 'resend'
                  ? 'border-brand/40 bg-(--along-selection) text-brand-ink'
                  : 'border-separator bg-surface'
              }`}
            >
              重发新一代邀请
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => toggle('revoke')}
              className={`h-8 cursor-pointer rounded-full px-3 text-xs font-medium disabled:opacity-50 ${
                action === 'revoke'
                  ? 'bg-destructive/12 text-destructive'
                  : 'text-muted-foreground hover:text-destructive'
              }`}
            >
              撤销邀请
            </button>
          </div>
          {action ? (
            <div className="rounded-xl border border-separator/70 bg-surface p-3.5">
              {action === 'resend' ? (
                <AccountActionForm
                  path={{ kind: 'invitation-resend', id: invitation.id }}
                  title="确认重发邀请"
                  values={{ idempotency_key: null }}
                  fields={[currentPassword]}
                  inputSchema={auth.authInvitationResendSchema}
                  resultSchema={auth.authInvitationCreatedSchema}
                  csrfToken={csrfToken}
                  onBusyChange={handleBusy}
                  onCancel={() => {
                    if (!busy) setAction(null);
                  }}
                  success="新一代邀请已接受，旧链接失效。请刷新核对邮件状态。"
                />
              ) : (
                <AccountActionForm
                  path={{ kind: 'invitation-revoke', id: invitation.id }}
                  title="确认撤销邀请"
                  danger
                  fields={[currentPassword]}
                  inputSchema={auth.authInvitationRevokeSchema}
                  resultSchema={auth.authInvitationRevokedSchema}
                  csrfToken={csrfToken}
                  onBusyChange={handleBusy}
                  onCancel={() => {
                    if (!busy) setAction(null);
                  }}
                  success="邀请已撤销。"
                />
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function ManagedUserCard({
  user,
  csrfToken,
  onBusyChange,
}: {
  user: auth.ManagedAccountView;
  csrfToken: string;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [busy, setBusy] = useState(false);
  const handleBusy = useCallback(
    (next: boolean) => {
      setBusy(next);
      onBusyChange?.(next);
    },
    [onBusyChange],
  );

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="truncate font-semibold text-foreground">{user.display_name}</h3>
          <p className="text-xs text-muted-foreground">
            {user.masked_email ?? '未绑定邮箱'} · {user.admitted ? '已准入' : '未准入'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-full border border-separator bg-surface px-2.5 py-0.5 text-xs text-secondary-foreground">
            {user.installation_admin ? '管理员' : userStatusLabels[user.status]}
          </span>
          {!user.installation_admin && user.status === 'active' ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!busy) setConfirmDisable((o) => !o);
              }}
              className="h-7 cursor-pointer rounded-full px-2.5 text-xs text-muted-foreground hover:text-destructive disabled:opacity-50"
            >
              {confirmDisable ? '收起' : '停用'}
            </button>
          ) : null}
        </div>
      </div>
      {user.installation_admin ? (
        <p className="text-xs text-muted-foreground">唯一管理员受保护，不可在线停用或申请删除。</p>
      ) : confirmDisable && user.status === 'active' ? (
        <div className="rounded-xl border border-destructive/25 bg-surface p-3.5">
          <AccountActionForm
            path={{ kind: 'user-disable', id: user.id }}
            title="停用此账户"
            danger
            fields={[currentPassword, confirmed]}
            inputSchema={auth.authDisableUserSchema}
            resultSchema={auth.authUserDisabledSchema}
            csrfToken={csrfToken}
            onBusyChange={handleBusy}
            onCancel={() => {
              if (!busy) setConfirmDisable(false);
            }}
            success="账户已停用，其访问资格已撤销。"
          />
        </div>
      ) : null}
    </>
  );
}

type AdminTab = (typeof ADMIN_TABS)[number]['id'];

function AdminTabs({
  account,
  csrfToken,
  onGoToContact,
  onBusyChange,
}: {
  account: auth.AccountView;
  csrfToken: string;
  onGoToContact?: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [tab, setTab] = useState<AdminTab>('invite');
  const [busy, setBusy] = useState(false);
  const busyKeys = useRef(new Set<string>());

  const setKeyBusy = useCallback(
    (key: string, next: boolean) => {
      if (next) busyKeys.current.add(key);
      else busyKeys.current.delete(key);
      const anyBusy = busyKeys.current.size > 0;
      setBusy(anyBusy);
      onBusyChange?.(anyBusy);
    },
    [onBusyChange],
  );

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label="管理员分区"
        className="grid grid-cols-3 gap-1 rounded-full border border-separator bg-muted/65 p-1"
      >
        {ADMIN_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            disabled={busy}
            onClick={() => {
              if (!busy) setTab(item.id);
            }}
            className={`min-h-9 cursor-pointer rounded-full px-3 text-xs font-medium disabled:opacity-50 sm:text-sm ${
              tab === item.id
                ? 'bg-surface text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'invite' ? (
        account.contact.state === 'verified' ? (
          <AccountActionForm
            path="invitations"
            title="发送邀请"
            description="受邀者将独立设置密码并登录，不会获得你的个人资料访问权限。"
            values={{ idempotency_key: null }}
            fields={[
              { name: 'email', label: '受邀邮箱', type: 'email', autoComplete: 'email' },
              currentPassword,
            ]}
            inputSchema={auth.authInvitationCreateSchema}
            resultSchema={auth.authInvitationCreatedSchema}
            csrfToken={csrfToken}
            onBusyChange={(next) => setKeyBusy('invite', next)}
            success="邀请已创建。请切换到「邀请记录」查看邮件状态，不代表已送达。"
          />
        ) : (
          <div className="space-y-3 rounded-2xl border border-separator/80 bg-muted/25 p-6 text-center">
            <p className="type-title-sm text-foreground">需要先验证管理员联系邮箱</p>
            <p className="text-xs text-muted-foreground">
              完成本人邮箱验证后，即可向受邀成员发送账户激活邮件。
            </p>
            {onGoToContact ? (
              <Button
                type="button"
                color="primary"
                className="rounded-full"
                onClick={onGoToContact}
              >
                前往绑定联系邮箱
              </Button>
            ) : null}
          </div>
        )
      ) : tab === 'invitations' ? (
        <Collection
          path="invitations"
          schema={auth.authInvitationsSchema}
          emptyText="暂无邀请记录"
          actionBusy={busy}
          render={(invitation) => (
            <InvitationCard
              invitation={invitation}
              csrfToken={csrfToken}
              onBusyChange={(next) => setKeyBusy(`inv:${invitation.id}`, next)}
            />
          )}
        />
      ) : (
        <Collection
          path="users"
          schema={auth.authUsersSchema}
          emptyText="暂无账户记录"
          actionBusy={busy}
          render={(user) => (
            <ManagedUserCard
              user={user}
              csrfToken={csrfToken}
              onBusyChange={(next) => setKeyBusy(`user:${user.id}`, next)}
            />
          )}
        />
      )}
    </div>
  );
}

function SessionsPanel({
  csrfToken,
  onBusyChange,
}: {
  csrfToken: string;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [scope, setScope] = useState<'others' | 'all'>('others');
  const [revoking, setRevoking] = useState(false);
  const handleRevoking = useCallback(
    (next: boolean) => {
      setRevoking(next);
      onBusyChange?.(next);
    },
    [onBusyChange],
  );
  const isAll = scope === 'all';

  return (
    <div className="space-y-4">
      <div role="radiogroup" aria-label="撤销范围" className="grid gap-3 sm:grid-cols-2">
        {SESSION_SCOPES.map((item) => {
          const checked = scope === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={checked}
              disabled={revoking}
              onClick={() => {
                if (!revoking) setScope(item.id);
              }}
              className={`cursor-pointer space-y-1 rounded-2xl border p-4 text-left disabled:opacity-55 ${
                checked
                  ? item.danger
                    ? 'border-destructive/50 bg-destructive/6'
                    : 'border-brand/50 bg-(--along-selection)/45'
                  : 'border-separator/80 bg-muted/25'
              }`}
            >
              <p className="type-title-sm text-foreground">{item.title}</p>
              <p className="text-xs leading-5 text-muted-foreground">{item.desc}</p>
            </button>
          );
        })}
      </div>

      <AccountActionForm
        key={scope}
        danger={isAll}
        path="sessions/revoke"
        title={isAll ? '撤销全部会话' : '撤销其他会话'}
        values={{ scope }}
        fields={[currentPassword]}
        inputSchema={auth.authSessionsRevokeSchema}
        resultSchema={auth.authSessionRevokedSchema}
        csrfToken={csrfToken}
        onBusyChange={handleRevoking}
        footerNote={isAll ? '提交后当前页面将立即失效。' : '当前浏览器会话将继续保持登录。'}
        success={isAll ? '全部会话已撤销，请重新登录。' : '其他会话已撤销，当前会话保留。'}
      />
    </div>
  );
}

/** Renders only the selected self-service or installation-admin setting inside its dialog panel. */
export default function AccountDashboard({
  account,
  csrfToken,
  section,
  onSwitchSection,
  onBusyChange,
}: {
  account: auth.AccountView;
  csrfToken: string;
  section: 'contact' | 'password' | 'sessions' | 'admin' | 'deletion';
  onSwitchSection?: (target: 'contact') => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  if (section === 'contact') {
    const verified = account.contact.state === 'verified';
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-separator/80 bg-muted/35 p-4">
          <div className="min-w-0 space-y-0.5">
            <p className="type-title-sm truncate text-foreground">
              {verified ? account.contact.masked_email : '尚未绑定已验证邮箱'}
            </p>
            <p className="text-xs text-muted-foreground">
              {account.contact.verified_at ? (
                <>
                  验证于{' '}
                  <time dateTime={account.contact.verified_at}>{account.contact.verified_at}</time>
                </>
              ) : (
                '绑定后支持邮箱登录与密码找回'
              )}
            </p>
          </div>
          <span className="shrink-0 rounded-full border border-separator bg-surface px-2.5 py-0.5 text-xs">
            {verified ? '已验证' : '未绑定'}
          </span>
        </div>

        {account.pending_contact ? (
          <div className="space-y-1 rounded-2xl border border-amber-500/30 bg-amber-500/8 p-4 text-xs leading-5">
            <p className="font-medium text-foreground">
              待验证：{account.pending_contact.masked_email}
            </p>
            <p className="text-muted-foreground">有效期至 {account.pending_contact.expires_at}</p>
            <Delivery delivery={account.pending_contact.delivery} />
            <p className="text-muted-foreground">
              新请求会使上一封链接失效；原已验证邮箱在验证成功前继续保留。
            </p>
          </div>
        ) : null}

        <AccountActionForm
          path="contact/request"
          title={account.pending_contact ? '重发验证邮件' : '发送验证邮件'}
          description="我们会向该地址发送一封验证邮件，验证完成后生效。"
          fields={[
            { name: 'email', label: '联系邮箱', type: 'email', autoComplete: 'email' },
            currentPassword,
          ]}
          inputSchema={auth.authContactRequestSchema}
          resultSchema={auth.authContactRequestedSchema}
          csrfToken={csrfToken}
          onBusyChange={onBusyChange}
          success="验证请求已接受。请检查邮件；目前无法确认是否送达。"
        />
      </div>
    );
  }

  if (section === 'password') {
    return (
      <div className="space-y-4">
        <p className="rounded-2xl border border-amber-500/25 bg-amber-500/7 px-4 py-3 text-xs leading-5 text-secondary-foreground">
          保存新密码后，所有设备的登录会话都将退出，需要使用新密码重新登录。
        </p>
        <AccountActionForm
          path="password/change"
          title="更新密码"
          fields={[
            currentPassword,
            {
              name: 'new_password',
              label: '新密码',
              type: 'password',
              autoComplete: 'new-password',
            },
          ]}
          inputSchema={auth.authPasswordChangeSchema}
          resultSchema={auth.authPasswordChangedSchema}
          csrfToken={csrfToken}
          onBusyChange={onBusyChange}
          success="密码已更新，所有会话已撤销。请重新登录。"
        />
      </div>
    );
  }

  if (section === 'sessions') {
    return <SessionsPanel csrfToken={csrfToken} onBusyChange={onBusyChange} />;
  }

  if (section === 'admin') {
    return account.installation_admin ? (
      <AdminTabs
        account={account}
        csrfToken={csrfToken}
        onBusyChange={onBusyChange}
        onGoToContact={onSwitchSection ? () => onSwitchSection('contact') : undefined}
      />
    ) : null;
  }

  return account.installation_admin ? (
    <p className="rounded-2xl border border-separator/80 bg-muted/35 p-4 text-sm leading-6">
      唯一管理员受保护，不能在线申请删除。请联系部署者使用正式本机维护流程。
    </p>
  ) : (
    <div className="space-y-4">
      <p className="rounded-2xl border border-destructive/25 bg-destructive/5 px-4 py-3 text-xs leading-5 text-secondary-foreground">
        提交申请后，账户会立即失去访问资格并退出所有会话；历史数据的物理清理由部署者另外处理。
      </p>
      <AccountActionForm
        path="deletion-request"
        title="提交删除申请并退出"
        danger
        fields={[currentPassword, confirmed]}
        inputSchema={auth.authDeletionRequestSchema}
        resultSchema={auth.authDeletionRequestedSchema}
        csrfToken={csrfToken}
        onBusyChange={onBusyChange}
        success="删除申请已记录，所有会话已撤销。此回执不是物理删除完成证明。"
      />
    </div>
  );
}
