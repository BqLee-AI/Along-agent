'use client';

import { useEffect, useState } from 'react';
import { ArrowUpRight, Check, ChevronRight, Copy, LoaderCircle, X } from 'lucide-react';
import type { AccountView as AccountProfile, WorkspaceSummary } from '@along/contracts';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import WorkspaceLink from '@/shell/view/workspace-link';
import { queryKeys, useAppQuery } from '@/shared/http/query-client';
import { loginHref } from '@/shared/session/navigation';
import type { Me } from '@/shared/session/identity';
import { PageHeading } from '@/shared/ui/page';
import { UserAvatar } from '@/shared/ui/workspace-icons';
import { useAccountOperation } from '../viewmodel/use-account-operation';
import { planNames, readEntitlements } from '@/features/billing/model/billing';
import { AccountAuditLog } from './account-audit-log';
import AccountDashboard from './account-dashboard';
import { AccountProfileForm } from './account-profile-form';
import { AccountSearchBudget } from './account-search-budget';
import { AccountDiagnostics, AccountMaintenance } from './account-support';

export type AccountPanelSection =
  | 'profile'
  | 'workspace'
  | 'search-budget'
  | 'contact'
  | 'password'
  | 'sessions'
  | 'audit'
  | 'admin'
  | 'deletion'
  | 'sign-out';

const SECTION_META: Record<
  AccountPanelSection,
  { title: string; subtitle: string; width: string }
> = {
  profile: { title: '个人资料', subtitle: '管理头像、显示名称与默认时区', width: 'max-w-[500px]!' },
  workspace: {
    title: '工作区登记',
    subtitle: '查看已授权的受管资料目录与读写范围',
    width: 'max-w-[560px]!',
  },
  'search-budget': {
    title: '联网搜索',
    subtitle: '查看个人检索用量与每日配额',
    width: 'max-w-[600px]!',
  },
  contact: { title: '联系邮箱', subtitle: '用于邮箱登录与密码找回验证', width: 'max-w-[500px]!' },
  password: { title: '修改密码', subtitle: '更新登录凭据以保护你的账户', width: 'max-w-[480px]!' },
  sessions: { title: '会话管理', subtitle: '撤销其他设备或全部登录会话', width: 'max-w-[620px]!' },
  audit: { title: '安全审计记录', subtitle: '按时间查看本账户的安全事件', width: 'max-w-[660px]!' },
  admin: { title: '管理员设置', subtitle: '发送成员邀请并管理本实例账户', width: 'max-w-[660px]!' },
  deletion: {
    title: '删除申请',
    subtitle: '申请停用当前普通账户并撤销访问权限',
    width: 'max-w-[500px]!',
  },
  'sign-out': {
    title: '退出当前会话',
    subtitle: '仅退出此浏览器会话，不影响账户数据',
    width: 'max-w-[440px]!',
  },
};

const SIGNED_SECTIONS = new Set<string>([
  'search-budget',
  'contact',
  'password',
  'sessions',
  'audit',
]);
const DASHBOARD_SECTIONS = new Set<AccountPanelSection>([
  'contact',
  'password',
  'sessions',
  'admin',
  'deletion',
]);
const REGISTER_CMD = 'bun --no-env-file run local:account --workspace --config "<安装配置文件>"';

function resolveInitialSection(
  requested: string | null,
  signed: boolean,
  isAdmin: boolean,
): AccountPanelSection | null {
  if (!requested) return null;
  if (requested === 'profile' || requested === 'workspace') return requested;
  if (!signed) return null;
  if (SIGNED_SECTIONS.has(requested)) return requested as AccountPanelSection;
  if (requested === 'admin' && isAdmin) return 'admin';
  if (requested === 'deletion' && !isAdmin) return 'deletion';
  return null;
}

function WorkspacePanelContent({ workspaces }: { workspaces: readonly WorkspaceSummary[] | null }) {
  const [copiedCmd, setCopiedCmd] = useState(false);

  async function copyCommand() {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(REGISTER_CMD);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  }

  return (
    <div id="workspace-registration" className="space-y-4">
      {workspaces === null ? (
        <p className="rounded-2xl border border-separator/80 bg-muted/40 p-4 text-sm text-muted-foreground">
          暂时无法读取工作区登记，请稍后刷新核对。
        </p>
      ) : workspaces.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-separator p-6 text-center">
          <p className="type-title-sm text-foreground">还没有登记工作区</p>
          <p className="mt-1 text-xs text-muted-foreground">
            由本机维护入口登记后，授权目录会在此显示。
          </p>
        </div>
      ) : (
        <ul className="space-y-3">
          {workspaces.map((ws) => (
            <li
              key={ws.workspace_id}
              className="space-y-2.5 rounded-2xl border border-separator/85 bg-muted/35 p-4 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="type-title-sm truncate text-foreground">{ws.label}</p>
                  <p className="truncate font-mono text-[11px] text-muted-foreground">
                    {ws.workspace_id}
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-(--along-selection) px-2.5 py-0.5 text-[11px] font-medium text-brand-ink">
                  已加载
                </span>
              </div>
              <dl className="grid gap-2 border-t border-separator/70 pt-2.5">
                {[
                  { label: '可读路径', paths: ws.readable_paths, empty: '无' },
                  { label: '可写路径', paths: ws.writable_paths, empty: '仅只读' },
                ].map(({ label, paths, empty }) => (
                  <div key={label} className="space-y-1">
                    <dt className="font-medium text-muted-foreground">{label}</dt>
                    <dd className="flex flex-wrap gap-1.5">
                      {paths.length > 0 ? (
                        paths.map((item) => (
                          <span
                            key={item}
                            className="rounded-md border border-separator/80 bg-surface px-2 py-0.5 font-mono text-[11px]"
                          >
                            {item || '工作区根目录'}
                          </span>
                        ))
                      ) : (
                        <span className="text-muted-foreground">{empty}</span>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ul>
      )}

      <details className="rounded-2xl border border-separator/80 bg-muted/25 px-4 py-3 text-xs">
        <summary className="cursor-pointer font-medium text-secondary-foreground">
          在本机新增或核对目录登记
        </summary>
        <div className="space-y-2 pt-2.5">
          <p className="text-muted-foreground">
            在 Along 所在主机终端运行以下命令，按提示选择账户与授权目录：
          </p>
          <div className="flex items-center gap-2 rounded-xl border border-separator/70 bg-surface px-3 py-2">
            <code className="min-w-0 flex-1 truncate font-mono text-[11px]">{REGISTER_CMD}</code>
            <button
              type="button"
              onClick={() => void copyCommand()}
              aria-label="复制命令"
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
            >
              {copiedCmd ? (
                <Check className="size-3.5 text-brand-ink" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </details>
    </div>
  );
}

function SignOutPanelContent({
  displayName,
  state,
  onCancel,
}: {
  displayName: string;
  state: ReturnType<typeof useAccountOperation>;
  onCancel: () => void;
}) {
  return (
    <form method="post" onSubmit={state.submit} aria-busy={state.busy} className="space-y-4">
      {state.failure ? (
        <Alert color="danger" role="alert" variant="glass" className="along-feedback rounded-xl">
          <Alert.Content className="space-y-2">
            <Alert.Title>{state.rereadRequired ? '请先核对账户状态' : '退出未完成'}</Alert.Title>
            <Alert.Description className="space-y-2 text-xs leading-5">
              <p>{state.failure.message}</p>
              <AccountDiagnostics failure={state.failure} />
              {state.rereadRequired ? (
                <div className="flex flex-wrap gap-2">
                  {/* Full-page GET verifies live session state and resets this guard. */}
                  <Button
                    variant="glass"
                    color="default"
                    size="sm"
                    role="link"
                    nativeButton={false}
                    render={<a href="/account" />}
                  >
                    只读核对账户状态
                  </Button>
                  {state.failure.status === 401 ? (
                    <Button
                      variant="clear"
                      color="default"
                      size="sm"
                      role="link"
                      nativeButton={false}
                      render={<a href={loginHref('/account')} />}
                    >
                      前往正式登录
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}

      <p className="rounded-2xl border border-separator/80 bg-muted/40 p-4 text-sm leading-6 text-secondary-foreground">
        将撤销 <strong className="font-semibold text-foreground">{displayName}</strong>{' '}
        的当前浏览器会话，不会影响你的对话记录、提醒任务或其他已登录设备。
      </p>

      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="clear"
          color="default"
          className="rounded-full"
          disabled={state.busy}
          onClick={onCancel}
        >
          取消
        </Button>
        <Button
          type="submit"
          color="danger"
          className="along-account-cta rounded-full px-5"
          disabled={state.busy || state.blocked || state.rereadRequired}
        >
          {state.busy ? <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> : null}
          {state.busy ? '正在退出…' : '确认退出'}
        </Button>
      </div>
    </form>
  );
}

function ActionRow({
  title,
  description,
  badge,
  danger = false,
  onClick,
}: {
  title: string;
  description: string;
  badge?: string | null;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="along-control flex min-h-14 w-full cursor-pointer items-center justify-between gap-4 px-4 py-3 text-left hover:bg-muted/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <div className="min-w-0">
        <p className={`type-title-sm truncate ${danger ? 'text-destructive' : 'text-foreground'}`}>
          {title}
        </p>
        <p className="truncate text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {badge ? (
          <span className="max-w-[11rem] truncate rounded-full border border-separator/80 bg-muted/45 px-2.5 py-0.5 text-xs text-secondary-foreground">
            {badge}
          </span>
        ) : null}
        <ChevronRight className="size-4 text-muted-foreground/70" aria-hidden="true" />
      </div>
    </button>
  );
}

function CurrentPlanBadge() {
  const { data } = useAppQuery({
    queryKey: queryKeys.entitlements,
    queryFn: ({ signal }) => readEntitlements(signal),
    staleTime: 60_000,
  });
  const name = data ? planNames[data.planCode] : null;
  if (!name) return null;
  return (
    <WorkspaceLink
      href="/billing"
      aria-label={`当前套餐：${name}，查看套餐与用量`}
      className="inline-flex min-h-6 items-center gap-1 rounded-full border border-separator bg-surface/80 px-2.5 text-xs text-secondary-foreground hover:text-brand-ink"
    >
      {name}
      <ArrowUpRight aria-hidden="true" className="size-3" />
    </WorkspaceLink>
  );
}

export function AccountOverview(props: {
  actor: Me;
  account: AccountProfile | null;
  workspaces: readonly WorkspaceSummary[] | null;
  canSignOut: boolean;
  initialSection: string | null;
}) {
  return <AccountOverviewContent key={props.actor.user.id} {...props} />;
}

function AccountOverviewContent({
  actor,
  account,
  workspaces,
  canSignOut,
  initialSection,
}: {
  actor: Me;
  account: AccountProfile | null;
  workspaces: readonly WorkspaceSummary[] | null;
  canSignOut: boolean;
  initialSection: string | null;
}) {
  const csrfToken = actor.csrf_token;
  const signed = account !== null && csrfToken !== null;
  const isAdmin = Boolean(account?.installation_admin);
  const [activeSection, setActiveSection] = useState<AccountPanelSection | null>(null);
  const [dashboardBusy, setDashboardBusy] = useState(false);

  const signOutOp = useAccountOperation({ operation: 'sign-out', csrfToken, returnTo: '/' });
  const dialogBusy = (activeSection === 'sign-out' && signOutOp.busy) || dashboardBusy;

  useEffect(() => {
    const resolved = resolveInitialSection(initialSection, signed, isAdmin);
    if (resolved) setActiveSection(resolved);
  }, [initialSection, signed, isAdmin, actor.user.id]);

  function openSection(section: AccountPanelSection) {
    if (!dialogBusy) setActiveSection(section);
  }

  function closeSection() {
    if (dialogBusy) return;
    setDashboardBusy(false);
    setActiveSection(null);
    if (typeof window !== 'undefined' && window.location.search.includes('section=')) {
      const next = new URL(window.location.href);
      next.searchParams.delete('section');
      window.history.replaceState(
        window.history.state,
        '',
        `${next.pathname}${next.search}${next.hash}`,
      );
    }
  }

  const name = actor.user.display_name;
  const timezoneSummary = actor.confirmed_timezone ?? '未设置时区';
  // Older local registrations have no source; cloud workspaces are managed in Materials.
  const localWorkspaces = workspaces?.filter((ws) => ws.source !== 'cloud') ?? null;
  const wsCount = localWorkspaces?.length ?? null;
  const workspaceBadge = wsCount === null ? '暂不可用' : wsCount > 0 ? `${wsCount} 个` : '未登记';
  const workspaceSubtitle =
    wsCount === null
      ? '登记状态暂不可用'
      : wsCount > 0
        ? `已授权 ${wsCount} 个受管目录`
        : '尚未登记本地资料目录';
  const contactText = !account
    ? null
    : account.pending_contact
      ? '待验证'
      : account.contact.state === 'verified'
        ? account.contact.masked_email
        : '未绑定';
  const activeMeta = activeSection ? SECTION_META[activeSection] : null;

  return (
    <div className="w-full min-w-0 max-w-3xl space-y-6 pb-4 [overflow-wrap:anywhere]">
      <PageHeading title="账户" description="管理个人档案、授权工作区与账户安全" />

      <section
        aria-label="当前用户"
        className="along-account-hero flex flex-col gap-4 rounded-[22px] border border-border/75 p-5 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="flex min-w-0 items-center gap-4">
          <button
            type="button"
            onClick={() => openSection('profile')}
            aria-label="编辑个人资料"
            className="shrink-0 cursor-pointer rounded-full"
          >
            {actor.user.avatar ? (
              <UserAvatar avatar={actor.user.avatar} className="size-14 rounded-full!" />
            ) : (
              <span
                className="grid size-14 place-items-center rounded-full bg-brand text-xl font-semibold text-primary-foreground"
                aria-hidden="true"
              >
                {name.slice(0, 1).toUpperCase()}
              </span>
            )}
          </button>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="truncate text-lg font-semibold text-foreground">{name}</p>
              {isAdmin ? (
                <span className="rounded-full bg-(--along-selection) px-2.5 py-0.5 text-[11px] font-medium text-brand-ink">
                  管理员
                </span>
              ) : !canSignOut ? (
                <span className="rounded-full border border-separator bg-surface/80 px-2.5 py-0.5 text-[11px]">
                  临时身份
                </span>
              ) : null}
              <CurrentPlanBadge />
            </div>
            <p className="text-xs text-secondary-foreground">
              {timezoneSummary}
              {contactText ? ` · ${contactText}` : ''}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => openSection('profile')}
            className="h-9 cursor-pointer rounded-full border border-border/80 bg-surface px-4 text-sm font-medium"
          >
            编辑资料
          </button>
          {canSignOut && csrfToken ? (
            <button
              type="button"
              onClick={() => openSection('sign-out')}
              className="h-9 cursor-pointer rounded-full px-3.5 text-sm font-medium text-secondary-foreground hover:text-destructive"
            >
              退出登录
            </button>
          ) : (
            <Button
              variant="solid"
              color="primary"
              className="rounded-full px-4"
              role="link"
              nativeButton={false}
              render={<WorkspaceLink href={loginHref('/account')} />}
            >
              改用正式登录
            </Button>
          )}
        </div>
      </section>

      <section aria-label="常规与资源" className="space-y-2.5">
        <h2 className="type-label-sm px-1 text-muted-foreground">偏好与资源</h2>
        <div className="divide-y divide-separator/75 overflow-hidden rounded-2xl border border-separator/90 bg-surface">
          <ActionRow
            title="个人资料"
            description={timezoneSummary}
            onClick={() => openSection('profile')}
          />
          <ActionRow
            title="工作区登记"
            description={workspaceSubtitle}
            badge={workspaceBadge}
            onClick={() => openSection('workspace')}
          />
          {signed ? (
            <ActionRow
              title="联网搜索"
              description="查看今日用量与额度"
              onClick={() => openSection('search-budget')}
            />
          ) : null}
        </div>
      </section>

      {signed ? (
        <>
          <section aria-labelledby="account-security-heading" className="space-y-2.5">
            <h2 id="account-security-heading" className="type-label-sm px-1 text-muted-foreground">
              账户安全
            </h2>
            <div className="divide-y divide-separator/75 overflow-hidden rounded-2xl border border-separator/90 bg-surface">
              <ActionRow
                title="联系邮箱"
                description="用于邮箱登录与密码找回"
                badge={contactText}
                onClick={() => openSection('contact')}
              />
              <ActionRow
                title="修改密码"
                description="更新登录密码，修改后需重新登录"
                onClick={() => openSection('password')}
              />
              <ActionRow
                title="会话管理"
                description="查看并撤销其他设备或全部登录会话"
                onClick={() => openSection('sessions')}
              />
              <ActionRow
                title="安全审计记录"
                description="查看登录、凭据与订阅变更记录"
                onClick={() => openSection('audit')}
              />
            </div>
          </section>

          {isAdmin ? (
            <section aria-labelledby="account-admin-heading" className="space-y-2.5">
              <h2 id="account-admin-heading" className="type-label-sm px-1 text-muted-foreground">
                实例管理
              </h2>
              <div className="overflow-hidden rounded-2xl border border-separator/90 bg-surface">
                <ActionRow
                  title="管理员设置"
                  description="邀请普通成员、查看邀请记录与成员列表"
                  badge="邀请与账户"
                  onClick={() => openSection('admin')}
                />
              </div>
            </section>
          ) : (
            <section aria-labelledby="account-danger-heading" className="space-y-2.5">
              <h2 id="account-danger-heading" className="type-label-sm px-1 text-muted-foreground">
                账户状态
              </h2>
              <div className="overflow-hidden rounded-2xl border border-destructive/25 bg-surface">
                <ActionRow
                  title="删除申请"
                  description="申请停用当前账户并立即撤销访问权限"
                  danger
                  onClick={() => openSection('deletion')}
                />
              </div>
            </section>
          )}
        </>
      ) : (
        <AccountMaintenance />
      )}

      <Dialog
        open={activeSection !== null}
        onOpenChange={(open) => {
          if (!open && !dialogBusy) closeSection();
        }}
      >
        <Dialog.Content
          material="panel"
          data-testid="account-section-dialog"
          initialFocus={false}
          showCloseButton={false}
          className={`along-dialog-surface along-dialog-form max-h-[86dvh] w-[calc(100vw-2rem)] ${activeMeta?.width ?? 'max-w-[520px]!'} flex-col gap-0 overflow-hidden! rounded-[24px] border border-border/85 p-0 shadow-2xl outline-none`}
        >
          {activeMeta && activeSection ? (
            <>
              <header className="flex shrink-0 items-center justify-between gap-4 border-b border-separator/80 px-6 py-4">
                <div className="min-w-0">
                  <Dialog.Title className="type-title-md truncate text-foreground">
                    {activeMeta.title}
                  </Dialog.Title>
                  <Dialog.Description className="mt-0.5 truncate text-xs text-muted-foreground">
                    {activeMeta.subtitle}
                  </Dialog.Description>
                </div>
                <Dialog.Close
                  render={
                    <button
                      type="button"
                      disabled={dialogBusy}
                      aria-label={`关闭${activeMeta.title}`}
                      className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted disabled:opacity-40"
                    />
                  }
                >
                  <X className="size-4" aria-hidden="true" />
                </Dialog.Close>
              </header>

              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
                {activeSection === 'profile' ? (
                  signed ? (
                    <AccountProfileForm
                      key={actor.user.id}
                      displayName={name}
                      avatar={actor.user.avatar ?? null}
                      timezone={actor.confirmed_timezone}
                      csrfToken={csrfToken}
                      userId={actor.user.id}
                    />
                  ) : (
                    <dl className="divide-y divide-separator rounded-2xl border border-separator/80 bg-muted/35 px-4 text-sm">
                      {[
                        ['显示名称', name],
                        ['默认时区', actor.confirmed_timezone ?? '未设置'],
                        ['账户编号', actor.user.id],
                      ].map(([dt, dd]) => (
                        <div key={dt} className="flex items-center justify-between gap-4 py-3">
                          <dt className="text-muted-foreground">{dt}</dt>
                          <dd className="text-foreground">{dd}</dd>
                        </div>
                      ))}
                    </dl>
                  )
                ) : activeSection === 'workspace' ? (
                  <WorkspacePanelContent workspaces={localWorkspaces} />
                ) : activeSection === 'audit' && signed ? (
                  <AccountAuditLog />
                ) : activeSection === 'search-budget' && signed ? (
                  <AccountSearchBudget key={actor.user.id} csrfToken={csrfToken} />
                ) : signed && DASHBOARD_SECTIONS.has(activeSection) ? (
                  <AccountDashboard
                    key={`${actor.user.id}:${activeSection}`}
                    account={account}
                    csrfToken={csrfToken}
                    section={
                      activeSection as 'contact' | 'password' | 'sessions' | 'admin' | 'deletion'
                    }
                    onBusyChange={setDashboardBusy}
                    onSwitchSection={(target) => openSection(target)}
                  />
                ) : activeSection === 'sign-out' && canSignOut && csrfToken ? (
                  <SignOutPanelContent
                    displayName={name}
                    state={signOutOp}
                    onCancel={closeSection}
                  />
                ) : null}
              </div>
            </>
          ) : null}
        </Dialog.Content>
      </Dialog>
    </div>
  );
}
