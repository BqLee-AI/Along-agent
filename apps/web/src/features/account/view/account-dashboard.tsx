'use client';

import { useCallback, useRef, useState, type ReactNode } from 'react';
import * as auth from '@along/contracts';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  LoaderCircle,
  LogOut,
  Mail,
  MonitorSmartphone,
  RefreshCw,
  ShieldAlert,
  UserPlus,
  Users,
} from 'lucide-react';
import { motion } from 'motion/react';
import type { z } from 'zod';
import { Button } from '@lorelum/lumen-ui/components/button';
import { instant, useReducedContentMotion } from '@/shared/ui/content-motion';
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
      <div className="flex items-center justify-between gap-2 px-0.5">
        <span className="text-xs text-muted-foreground">
          {busy ? '正在同步列表…' : `共 ${items.length} 条记录`}
        </span>
        <button
          type="button"
          disabled={busy || actionBusy}
          onClick={() => {
            if (!actionBusy) void load();
          }}
          className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium text-secondary-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw className={busy ? 'along-spinner size-3.5' : 'size-3.5'} aria-hidden="true" />
          刷新
        </button>
      </div>

      {error ? (
        <p
          role="alert"
          className="along-feedback rounded-xl border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs leading-5 text-destructive"
        >
          {error}
        </p>
      ) : null}

      {items.length > 0 ? (
        <div className="space-y-2.5">
          {items.map((item) => (
            <article
              key={item.id}
              className="min-w-0 space-y-3 rounded-2xl border border-separator/80 bg-muted/25 p-4 text-sm leading-6"
            >
              {render(item)}
            </article>
          ))}
        </div>
      ) : !busy && !error ? (
        <div className="rounded-2xl border border-dashed border-separator py-8 text-center text-sm text-muted-foreground">
          {emptyText}
        </div>
      ) : busy ? (
        <div className="flex items-center justify-center gap-2 rounded-2xl border border-separator/60 py-8 text-sm text-muted-foreground">
          <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
          正在读取…
        </div>
      ) : null}

      {cursor ? (
        <div className="flex justify-center pt-1">
          <Button
            variant="clear"
            color="default"
            disabled={busy || actionBusy}
            onClick={() => {
              if (!actionBusy) void load(cursor);
            }}
            className="rounded-full"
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

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="truncate font-semibold text-foreground">{invitation.masked_email}</h3>
          <p className="text-xs text-muted-foreground">到期：{invitation.expires_at}</p>
        </div>
        <span className="inline-flex items-center rounded-full border border-separator bg-surface px-2.5 py-0.5 text-xs font-medium text-secondary-foreground">
          {invitationLabels[invitation.state]} · 第 {invitation.generation} 代
        </span>
      </div>
      <Delivery delivery={invitation.delivery} />
      {canManage ? (
        <div className="space-y-3 border-t border-separator/70 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!busy) setAction((cur) => (cur === 'resend' ? null : 'resend'));
              }}
              className={`along-control inline-flex h-8 cursor-pointer items-center rounded-full border px-3 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
                action === 'resend'
                  ? 'border-brand/40 bg-(--along-selection) text-brand-ink'
                  : 'border-separator bg-surface text-foreground hover:border-brand/35'
              }`}
            >
              重发新一代邀请
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!busy) setAction((cur) => (cur === 'revoke' ? null : 'revoke'));
              }}
              className={`along-control inline-flex h-8 cursor-pointer items-center rounded-full px-3 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 ${
                action === 'revoke'
                  ? 'bg-destructive/12 text-destructive'
                  : 'text-muted-foreground hover:bg-destructive/8 hover:text-destructive'
              }`}
            >
              撤销邀请
            </button>
          </div>
          {action === 'resend' ? (
            <div className="rounded-xl border border-separator/70 bg-surface p-3.5">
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
            </div>
          ) : null}
          {action === 'revoke' ? (
            <div className="rounded-xl border border-destructive/25 bg-surface p-3.5">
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
          <span
            className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
              user.installation_admin
                ? 'bg-(--along-selection) text-brand-ink'
                : 'border border-separator bg-surface text-secondary-foreground'
            }`}
          >
            {user.installation_admin ? '管理员' : userStatusLabels[user.status]}
          </span>
          {!user.installation_admin && user.status === 'active' ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!busy) setConfirmDisable((open) => !open);
              }}
              className="along-control inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-xs font-medium text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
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

type AdminTab = 'invite' | 'invitations' | 'users';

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
  const reduced = useReducedContentMotion();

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

  const tabs: ReadonlyArray<{ id: AdminTab; label: string; icon: typeof UserPlus }> = [
    { id: 'invite', label: '邀请成员', icon: UserPlus },
    { id: 'invitations', label: '邀请记录', icon: Mail },
    { id: 'users', label: '账户列表', icon: Users },
  ];

  return (
    <div className="space-y-5">
      <div
        role="tablist"
        aria-label="管理员分区"
        className="grid grid-cols-3 gap-1 rounded-full border border-separator bg-muted/65 p-1"
      >
        {tabs.map((item) => {
          const active = tab === item.id;
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              disabled={busy}
              onClick={() => {
                if (!busy) setTab(item.id);
              }}
              className={`relative flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm ${
                active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {active ? (
                <motion.span
                  layoutId="along-admin-tab-pill"
                  transition={reduced ? instant : { type: 'spring', stiffness: 460, damping: 34 }}
                  className="absolute inset-0 rounded-full border border-border/70 bg-surface shadow-xs"
                  aria-hidden="true"
                />
              ) : null}
              <Icon className="relative z-10 size-3.5 shrink-0" aria-hidden="true" />
              <span className="relative z-10">{item.label}</span>
            </button>
          );
        })}
      </div>

      {tab === 'invite' ? (
        account.contact.state === 'verified' ? (
          <div className="rounded-2xl border border-separator/80 bg-muted/20 p-5">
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
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3.5 rounded-2xl border border-separator/80 bg-muted/25 px-6 py-8 text-center">
            <span
              className="grid size-12 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink"
              aria-hidden="true"
            >
              <Mail className="size-5" />
            </span>
            <div className="max-w-sm space-y-1">
              <p className="type-title-sm text-foreground">需要先验证管理员联系邮箱</p>
              <p className="text-xs leading-5 text-muted-foreground">
                完成本人邮箱验证后，即可向受邀成员发送账户激活邮件。
              </p>
            </div>
            {onGoToContact ? (
              <Button
                type="button"
                color="primary"
                className="along-account-cta group mt-1 rounded-full"
                onClick={onGoToContact}
              >
                <span>前往绑定联系邮箱</span>
                <ArrowRight
                  className="size-4 transition-transform duration-150 group-hover:translate-x-0.5"
                  aria-hidden="true"
                />
              </Button>
            ) : null}
          </div>
        )
      ) : null}

      {tab === 'invitations' ? (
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
      ) : null}

      {tab === 'users' ? (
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
      ) : null}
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
    <div className="space-y-5">
      {/* Interactive scope cards replace duplicated side-by-side password forms */}
      <div role="radiogroup" aria-label="撤销范围" className="grid gap-3 sm:grid-cols-2">
        <button
          type="button"
          role="radio"
          aria-checked={!isAll}
          disabled={revoking}
          onClick={() => {
            if (!revoking) setScope('others');
          }}
          className={`along-control flex cursor-pointer items-start gap-3 rounded-2xl border p-4 text-left focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-55 ${
            !isAll
              ? 'border-brand/50 bg-(--along-selection)/45 shadow-xs'
              : 'border-separator/80 bg-muted/25 hover:border-border'
          }`}
        >
          <span
            className={`mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl transition-colors ${
              !isAll ? 'bg-brand text-primary-foreground' : 'bg-muted text-secondary-foreground'
            }`}
            aria-hidden="true"
          >
            <MonitorSmartphone className="size-4" />
          </span>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="type-title-sm text-foreground">仅退出其他设备</span>
              <span
                className={`grid size-4 shrink-0 place-items-center rounded-full border ${
                  !isAll
                    ? 'border-brand bg-brand text-primary-foreground'
                    : 'border-border bg-surface'
                }`}
                aria-hidden="true"
              >
                {!isAll ? <Check className="size-2.5" strokeWidth={3} /> : null}
              </span>
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              保留当前浏览器，安全登出其他已登录设备。
            </p>
          </div>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={isAll}
          disabled={revoking}
          onClick={() => {
            if (!revoking) setScope('all');
          }}
          className={`along-control flex cursor-pointer items-start gap-3 rounded-2xl border p-4 text-left focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-55 ${
            isAll
              ? 'border-destructive/50 bg-destructive/6 shadow-xs'
              : 'border-separator/80 bg-muted/25 hover:border-border'
          }`}
        >
          <span
            className={`mt-0.5 grid size-9 shrink-0 place-items-center rounded-xl transition-colors ${
              isAll ? 'bg-destructive text-white' : 'bg-muted text-secondary-foreground'
            }`}
            aria-hidden="true"
          >
            <LogOut className="size-4" />
          </span>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="type-title-sm text-foreground">退出全部设备</span>
              <span
                className={`grid size-4 shrink-0 place-items-center rounded-full border ${
                  isAll
                    ? 'border-destructive bg-destructive text-white'
                    : 'border-border bg-surface'
                }`}
                aria-hidden="true"
              >
                {isAll ? <Check className="size-2.5" strokeWidth={3} /> : null}
              </span>
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
              包括当前设备在内全部下线，需要重新登录。
            </p>
          </div>
        </button>
      </div>

      {/* Single focused verification card */}
      <div
        className={`rounded-2xl border p-5 transition-colors ${
          isAll ? 'border-destructive/25 bg-destructive/3' : 'border-separator/80 bg-muted/20'
        }`}
      >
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
      <div className="space-y-5">
        <div
          className={`flex items-center justify-between gap-3 rounded-2xl border p-4 ${
            verified
              ? 'border-brand/25 bg-(--along-selection)/40'
              : 'border-separator/80 bg-muted/35'
          }`}
        >
          <div className="flex min-w-0 items-center gap-3.5">
            <span
              className={`grid size-10 shrink-0 place-items-center rounded-xl ${
                verified
                  ? 'bg-brand text-primary-foreground'
                  : 'bg-surface text-muted-foreground shadow-xs'
              }`}
              aria-hidden="true"
            >
              {verified ? <CheckCircle2 className="size-4.5" /> : <Mail className="size-4.5" />}
            </span>
            <div className="min-w-0 space-y-0.5">
              <p className="type-title-sm truncate text-foreground">
                {verified ? account.contact.masked_email : '尚未绑定已验证邮箱'}
              </p>
              {account.contact.verified_at ? (
                <p className="text-xs text-muted-foreground">
                  验证于{' '}
                  <time dateTime={account.contact.verified_at}>{account.contact.verified_at}</time>
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">绑定后支持邮箱登录与密码找回</p>
              )}
            </div>
          </div>
          <span
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              verified
                ? 'bg-surface/90 text-brand-ink'
                : 'border border-separator/80 bg-surface text-muted-foreground'
            }`}
          >
            <span
              className={`size-1.5 rounded-full ${verified ? 'bg-brand' : 'bg-muted-foreground/45'}`}
              aria-hidden="true"
            />
            {verified ? '已验证' : '未绑定'}
          </span>
        </div>

        {account.pending_contact ? (
          <div className="space-y-1.5 rounded-2xl border border-amber-500/30 bg-amber-500/8 p-4 text-xs leading-5">
            <p className="flex items-center gap-1.5 font-medium text-foreground">
              <Clock className="size-3.5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              待验证：{account.pending_contact.masked_email}
            </p>
            <p className="text-muted-foreground">有效期至 {account.pending_contact.expires_at}</p>
            <Delivery delivery={account.pending_contact.delivery} />
            <p className="text-muted-foreground">
              新请求会使上一封链接失效；原已验证邮箱在验证成功前继续保留。
            </p>
          </div>
        ) : null}

        <div className="rounded-2xl border border-separator/80 bg-muted/20 p-5">
          <div className="mb-4">
            <h3 className="type-title-sm text-foreground">
              {verified ? '更换联系邮箱' : '绑定联系邮箱'}
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              我们会向该地址发送一封验证邮件，验证完成后生效。
            </p>
          </div>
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
            onBusyChange={onBusyChange}
            success="验证请求已接受。请检查邮件；目前无法确认是否送达。"
          />
        </div>
      </div>
    );
  }

  if (section === 'password') {
    return (
      <div className="space-y-5">
        <div className="flex items-start gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/7 px-4 py-3.5 text-xs leading-5 text-secondary-foreground">
          <ShieldAlert
            className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden="true"
          />
          <p>保存新密码后，所有设备的登录会话都将退出，需要使用新密码重新登录。</p>
        </div>

        <div className="rounded-2xl border border-separator/80 bg-muted/20 p-5">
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

  return (
    <div className="space-y-5">
      {account.installation_admin ? (
        <div className="flex items-start gap-3 rounded-2xl border border-separator/80 bg-muted/35 p-4 text-sm leading-6">
          <ShieldAlert
            className="mt-0.5 size-5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <p>唯一管理员受保护，不能在线申请删除。请联系部署者使用正式本机维护流程。</p>
        </div>
      ) : (
        <>
          <div className="flex items-start gap-3 rounded-2xl border border-destructive/25 bg-destructive/5 px-4 py-3.5 text-xs leading-5 text-secondary-foreground">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
            <p>
              提交申请后，账户会立即失去访问资格并退出所有会话；历史数据的物理清理由部署者另外处理。
            </p>
          </div>
          <div className="rounded-2xl border border-destructive/20 bg-muted/20 p-5">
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
        </>
      )}
    </div>
  );
}
