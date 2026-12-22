'use client';

import { useEffect, useState, type ComponentType } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  FolderKanban,
  Globe,
  History,
  KeyRound,
  LoaderCircle,
  LogOut,
  Mail,
  MonitorSmartphone,
  Pencil,
  Search,
  ShieldCheck,
  Terminal,
  UserRound,
  UserX,
  X,
} from 'lucide-react';
import type { AccountView as AccountProfile, WorkspaceSummary } from '@along/contracts';
import { Alert } from '@lorelum/lumen-ui/components/alert';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import WorkspaceLink from '@/shell/view/workspace-link';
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

type SectionMeta = {
  title: string;
  subtitle: string;
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  tone: 'brand' | 'neutral' | 'danger';
  widthClass: string;
};

const SECTION_META: Record<AccountPanelSection, SectionMeta> = {
  profile: {
    title: '个人资料',
    subtitle: '管理头像、显示名称与默认时区',
    icon: UserRound,
    tone: 'brand',
    widthClass: 'max-w-[500px]!',
  },
  workspace: {
    title: '工作区登记',
    subtitle: '查看已授权的受管资料目录与读写范围',
    icon: FolderKanban,
    tone: 'brand',
    widthClass: 'max-w-[560px]!',
  },
  'search-budget': {
    title: '联网搜索',
    subtitle: '查看个人检索用量与每日配额',
    icon: Search,
    tone: 'brand',
    widthClass: 'max-w-[600px]!',
  },
  contact: {
    title: '联系邮箱',
    subtitle: '用于邮箱登录与密码找回验证',
    icon: Mail,
    tone: 'brand',
    widthClass: 'max-w-[500px]!',
  },
  password: {
    title: '修改密码',
    subtitle: '更新登录凭据以保护你的账户',
    icon: KeyRound,
    tone: 'brand',
    widthClass: 'max-w-[480px]!',
  },
  sessions: {
    title: '会话管理',
    subtitle: '撤销其他设备或全部登录会话',
    icon: MonitorSmartphone,
    tone: 'neutral',
    widthClass: 'max-w-[620px]!',
  },
  audit: {
    title: '安全审计记录',
    subtitle: '按时间查看本账户的安全事件',
    icon: History,
    tone: 'neutral',
    widthClass: 'max-w-[660px]!',
  },
  admin: {
    title: '管理员设置',
    subtitle: '发送成员邀请并管理本实例账户',
    icon: ShieldCheck,
    tone: 'brand',
    widthClass: 'max-w-[660px]!',
  },
  deletion: {
    title: '删除申请',
    subtitle: '申请停用当前普通账户并撤销访问权限',
    icon: UserX,
    tone: 'danger',
    widthClass: 'max-w-[500px]!',
  },
  'sign-out': {
    title: '退出当前会话',
    subtitle: '仅退出此浏览器会话，不影响账户数据',
    icon: LogOut,
    tone: 'danger',
    widthClass: 'max-w-[440px]!',
  },
};

function resolveInitialSection(
  requested: string | null,
  signed: boolean,
  isAdmin: boolean,
): AccountPanelSection | null {
  if (!requested) return null;
  if (requested === 'profile' || requested === 'workspace') return requested;
  if (!signed) return null;
  if (
    requested === 'search-budget' ||
    requested === 'contact' ||
    requested === 'password' ||
    requested === 'sessions' ||
    requested === 'audit'
  ) {
    return requested;
  }
  if (requested === 'admin' && isAdmin) return 'admin';
  if (requested === 'deletion' && !isAdmin) return 'deletion';
  return null;
}

function WorkspacePanelContent({ workspaces }: { workspaces: readonly WorkspaceSummary[] | null }) {
  const [copiedCmd, setCopiedCmd] = useState(false);
  const registerCommand =
    'bun --no-env-file run local:account --workspace --config "<安装配置文件>"';

  async function copyCommand() {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(registerCommand);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  }

  return (
    <div id="workspace-registration" className="space-y-4">
      {workspaces === null ? (
        <div className="rounded-2xl border border-separator/80 bg-muted/40 p-5 text-sm text-muted-foreground">
          暂时无法读取工作区登记，请稍后刷新核对。
        </div>
      ) : workspaces.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-separator bg-muted/25 px-5 py-8 text-center">
          <FolderKanban
            className="mx-auto mb-2.5 size-7 text-muted-foreground/70"
            aria-hidden="true"
          />
          <p className="type-title-sm text-foreground">还没有登记工作区</p>
          <p className="mt-1 text-xs text-muted-foreground">
            由本机维护入口登记后，授权目录会在此显示。
          </p>
        </div>
      ) : (
        <ul className="space-y-3">
          {workspaces.map((workspace) => (
            <li
              key={workspace.workspace_id}
              className="space-y-3 rounded-2xl border border-separator/85 bg-muted/35 p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    className="grid size-8 shrink-0 place-items-center rounded-lg bg-(--along-selection) text-brand-ink"
                    aria-hidden="true"
                  >
                    <FolderKanban className="size-4" />
                  </span>
                  <div className="min-w-0">
                    <p className="type-title-sm truncate text-foreground">{workspace.label}</p>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {workspace.workspace_id}
                    </p>
                  </div>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-(--along-selection) px-2.5 py-0.5 text-[11px] font-medium text-brand-ink">
                  <span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
                  已加载
                </span>
              </div>

              <dl className="grid gap-2.5 border-t border-separator/70 pt-3 text-xs">
                <div className="space-y-1.5">
                  <dt className="font-medium text-muted-foreground">可读路径</dt>
                  <dd className="flex flex-wrap gap-1.5">
                    {workspace.readable_paths.length > 0 ? (
                      workspace.readable_paths.map((item) => (
                        <span
                          key={`r-${item}`}
                          className="rounded-md border border-separator/80 bg-surface px-2 py-0.5 font-mono text-[11px] text-secondary-foreground"
                        >
                          {item || '工作区根目录'}
                        </span>
                      ))
                    ) : (
                      <span className="text-muted-foreground">无</span>
                    )}
                  </dd>
                </div>
                <div className="space-y-1.5">
                  <dt className="font-medium text-muted-foreground">可写路径</dt>
                  <dd className="flex flex-wrap gap-1.5">
                    {workspace.writable_paths.length > 0 ? (
                      workspace.writable_paths.map((item) => (
                        <span
                          key={`w-${item}`}
                          className="rounded-md border border-brand/25 bg-(--along-selection)/55 px-2 py-0.5 font-mono text-[11px] text-brand-ink"
                        >
                          {item || '工作区根目录'}
                        </span>
                      ))
                    ) : (
                      <span className="text-muted-foreground">仅只读</span>
                    )}
                  </dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      )}

      <details className="along-disclosure rounded-2xl border border-separator/80 bg-muted/25 px-4 py-3">
        <summary className="flex min-h-8 cursor-pointer items-center gap-2 text-xs font-medium text-secondary-foreground focus-visible:outline-2 focus-visible:outline-ring">
          <Terminal className="size-3.5 text-brand-ink" aria-hidden="true" />
          在本机新增或核对目录登记
        </summary>
        <div className="space-y-2.5 pt-3">
          <p className="text-xs leading-5 text-muted-foreground">
            在 Along 所在主机终端运行以下命令，按提示选择账户与授权目录：
          </p>
          <div className="flex items-center gap-2 rounded-xl border border-separator/70 bg-surface px-3 py-2">
            <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-foreground">
              {registerCommand}
            </code>
            <button
              type="button"
              onClick={() => void copyCommand()}
              aria-label="复制命令"
              className="along-control inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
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
  const disabled = state.busy || state.blocked || state.rereadRequired;

  return (
    <form method="post" onSubmit={state.submit} aria-busy={state.busy} className="space-y-5">
      {state.failure ? (
        <Alert color="danger" role="alert" variant="glass" className="along-feedback rounded-xl">
          <Alert.Content className="space-y-2">
            <Alert.Title>{state.rereadRequired ? '请先核对账户状态' : '退出未完成'}</Alert.Title>
            <Alert.Description className="space-y-2 text-xs leading-5">
              <p>{state.failure.message}</p>
              <AccountDiagnostics failure={state.failure} />
              {state.rereadRequired ? (
                <div className="flex flex-wrap gap-2 pt-1">
                  {/* Use a full-page GET navigation rather than client-side routing so
                      re-reading /account verifies live session state and resets this guard. */}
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

      <div className="rounded-2xl border border-separator/80 bg-muted/40 p-4 text-sm leading-6 text-secondary-foreground">
        将撤销 <strong className="font-semibold text-foreground">{displayName}</strong>{' '}
        的当前浏览器会话，不会影响你的对话记录、提醒任务或其他已登录设备。
      </div>

      <div className="flex items-center justify-end gap-2.5 pt-1">
        <Button
          type="button"
          variant="clear"
          color="default"
          className="rounded-full px-4"
          disabled={state.busy}
          onClick={onCancel}
        >
          取消
        </Button>
        <Button
          type="submit"
          color="danger"
          className="along-account-cta rounded-full px-5"
          disabled={disabled}
        >
          {state.busy ? <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> : null}
          {state.busy ? '正在退出…' : '确认退出'}
        </Button>
      </div>
    </form>
  );
}

function BentoCard({
  icon: Icon,
  title,
  subtitle,
  badge,
  onClick,
}: {
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  title: string;
  subtitle: string;
  badge?: string | null;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="along-account-tile group flex min-w-0 cursor-pointer flex-col justify-between gap-4 rounded-2xl border border-separator/90 bg-surface p-4 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <div className="flex items-start justify-between gap-2">
        <span
          className="grid size-10 shrink-0 place-items-center rounded-xl bg-(--along-selection)/80 text-brand-ink transition-transform duration-200 group-hover:scale-105"
          aria-hidden="true"
        >
          <Icon className="size-[18px]" strokeWidth={1.9} />
        </span>
        <ArrowUpRight
          className="size-4 shrink-0 text-muted-foreground/70 transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-brand-ink"
          aria-hidden="true"
        />
      </div>

      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="type-title-sm text-foreground">{title}</span>
          {badge ? (
            <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
              {badge}
            </span>
          ) : null}
        </div>
        <p className="truncate text-xs leading-5 text-muted-foreground">{subtitle}</p>
      </div>
    </button>
  );
}

function SecurityRow({
  icon: Icon,
  title,
  description,
  statusText,
  statusTone = 'neutral',
  danger = false,
  onClick,
}: {
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  title: string;
  description: string;
  statusText?: string | null;
  statusTone?: 'ok' | 'warn' | 'neutral';
  danger?: boolean;
  onClick: () => void;
}) {
  const dotColor =
    statusTone === 'ok'
      ? 'bg-brand'
      : statusTone === 'warn'
        ? 'bg-amber-500'
        : 'bg-muted-foreground/45';

  return (
    <button
      type="button"
      onClick={onClick}
      className="along-control group flex min-h-16 w-full cursor-pointer items-center justify-between gap-4 px-4 py-3 text-left hover:bg-muted/55 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
    >
      <div className="flex min-w-0 items-center gap-3.5">
        <span
          className={`grid size-9 shrink-0 place-items-center rounded-xl transition-colors ${
            danger
              ? 'bg-destructive/10 text-destructive group-hover:bg-destructive/15'
              : 'bg-muted text-secondary-foreground group-hover:bg-(--along-selection) group-hover:text-brand-ink'
          }`}
          aria-hidden="true"
        >
          <Icon className="size-[17px]" strokeWidth={1.9} />
        </span>
        <div className="min-w-0">
          <p
            className={`type-title-sm truncate ${danger ? 'text-destructive' : 'text-foreground'}`}
          >
            {title}
          </p>
          <p className="truncate text-xs leading-5 text-muted-foreground">{description}</p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        {statusText ? (
          <span className="inline-flex max-w-[11rem] items-center gap-1.5 rounded-full border border-separator/80 bg-muted/45 px-2.5 py-0.5 text-xs text-secondary-foreground">
            <span className={`size-1.5 shrink-0 rounded-full ${dotColor}`} aria-hidden="true" />
            <span className="truncate">{statusText}</span>
          </span>
        ) : null}
        <ChevronRight
          className="size-4 shrink-0 text-muted-foreground/70 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
          aria-hidden="true"
        />
      </div>
    </button>
  );
}

export function AccountOverview(props: {
  actor: Me;
  account: AccountProfile | null;
  workspaces: readonly WorkspaceSummary[] | null;
  canSignOut: boolean;
  initialSection: string | null;
}) {
  // Key by authenticated user ID so switching identity resets all panel & sign-out guards,
  // while opening/closing the sign-out dialog preserves uncertain-result rereadRequired state.
  return <AccountOverviewContent key={props.actor.user.id} {...props} />;
}

function CurrentPlanBadge() {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void readEntitlements(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setName(planNames[data.planCode]);
      },
      () => setName(null),
    );
    return () => controller.abort();
  }, []);
  if (!name) return null;
  return (
    <WorkspaceLink
      href="/billing"
      aria-label={`当前套餐：${name}，查看套餐与用量`}
      className="along-control inline-flex min-h-6 items-center gap-1 rounded-full border border-separator bg-surface/80 px-2.5 text-xs text-secondary-foreground hover:border-brand/50 hover:text-brand-ink focus-visible:outline-2 focus-visible:outline-ring"
    >
      {name}
      <ArrowUpRight aria-hidden="true" className="size-3" />
    </WorkspaceLink>
  );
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
  // Open deep-linked sections after mount so the outer SettingsPanel dialog registers first.
  const [activeSection, setActiveSection] = useState<AccountPanelSection | null>(null);
  const [dashboardBusy, setDashboardBusy] = useState(false);

  // Retain sign-out operation state outside the disposable dialog body so closing and
  // reopening after an uncertain POST never clears the rereadRequired guard.
  const signOutOp = useAccountOperation({
    operation: 'sign-out',
    csrfToken,
    returnTo: '/',
  });
  const dialogBusy = (activeSection === 'sign-out' && signOutOp.busy) || dashboardBusy;

  // Sync if user navigates via an in-app deep link like /account?section=workspace.
  useEffect(() => {
    const resolved = resolveInitialSection(initialSection, signed, isAdmin);
    if (resolved) setActiveSection(resolved);
  }, [initialSection, signed, isAdmin, actor.user.id]);

  function openSection(section: AccountPanelSection) {
    if (dialogBusy) return;
    setActiveSection(section);
  }

  function closeSection() {
    if (dialogBusy) return;
    setDashboardBusy(false);
    setActiveSection(null);
    if (typeof window !== 'undefined' && window.location.search.includes('section=')) {
      const next = new URL(window.location.href);
      next.searchParams.delete('section');
      const cleaned = `${next.pathname}${next.search}${next.hash}`;
      window.history.replaceState(window.history.state, '', cleaned);
    }
  }

  const name = actor.user.display_name;
  const initial = name.slice(0, 1).toUpperCase();
  const timezoneSummary = actor.confirmed_timezone ?? '未设置时区';
  // Older local registrations have no source; cloud workspaces are managed in Materials.
  const localWorkspaces = workspaces?.filter((workspace) => workspace.source !== 'cloud') ?? null;
  const workspaceCount = localWorkspaces?.length ?? null;
  const workspaceBadge =
    workspaceCount === null ? '暂不可用' : workspaceCount > 0 ? `${workspaceCount} 个` : '未登记';
  const workspaceSubtitle =
    workspaceCount === null
      ? '登记状态暂不可用'
      : workspaceCount > 0
        ? `已授权 ${workspaceCount} 个受管目录`
        : '尚未登记本地资料目录';

  const contactStatus = !account
    ? null
    : account.pending_contact
      ? { text: '待验证', tone: 'warn' as const }
      : account.contact.state === 'verified'
        ? { text: account.contact.masked_email, tone: 'ok' as const }
        : { text: '未绑定', tone: 'neutral' as const };

  const activeMeta = activeSection ? SECTION_META[activeSection] : null;
  const ActiveIcon = activeMeta?.icon ?? UserRound;

  return (
    <div className="along-stagger w-full min-w-0 max-w-3xl space-y-6 pb-4 [overflow-wrap:anywhere]">
      <PageHeading title="账户" description="管理个人档案、授权工作区与账户安全" />

      {/* Elevated identity hero card */}
      <section
        aria-label="当前用户"
        className="along-account-hero relative overflow-hidden rounded-[22px] border border-border/75 p-5 sm:p-6"
      >
        <div className="relative z-10 flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-4">
            <button
              type="button"
              onClick={() => openSection('profile')}
              aria-label="编辑个人资料"
              className="group relative shrink-0 cursor-pointer rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {actor.user.avatar ? (
                <UserAvatar
                  avatar={actor.user.avatar}
                  className="size-16 rounded-full! ring-3 ring-surface shadow-sm transition-transform duration-200 group-hover:scale-[1.03]"
                />
              ) : (
                <span
                  className="grid size-16 place-items-center rounded-full bg-brand text-2xl font-semibold text-primary-foreground ring-3 ring-surface shadow-sm transition-transform duration-200 group-hover:scale-[1.03]"
                  aria-hidden="true"
                >
                  {initial}
                </span>
              )}
              <span
                className="absolute -end-0.5 -bottom-0.5 grid size-6 place-items-center rounded-full border border-border/80 bg-surface text-secondary-foreground shadow-xs transition-colors group-hover:border-brand/50 group-hover:text-brand-ink"
                aria-hidden="true"
              >
                <Pencil className="size-3" />
              </span>
            </button>

            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <p className="truncate text-lg font-semibold tracking-tight text-foreground">
                  {name}
                </p>
                {isAdmin ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-(--along-selection) px-2.5 py-0.5 text-[11px] font-medium text-brand-ink">
                    <ShieldCheck className="size-3" aria-hidden="true" />
                    管理员
                  </span>
                ) : !canSignOut ? (
                  <span className="inline-flex items-center rounded-full border border-separator bg-surface/80 px-2.5 py-0.5 text-[11px] font-medium text-secondary-foreground">
                    临时身份
                  </span>
                ) : null}
                <CurrentPlanBadge />
              </div>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-secondary-foreground">
                <span className="inline-flex items-center gap-1">
                  <Globe className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  {timezoneSummary}
                </span>
                {contactStatus ? (
                  <span className="inline-flex items-center gap-1">
                    <Mail className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    {contactStatus.text}
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => openSection('profile')}
              className="along-control inline-flex h-9 cursor-pointer items-center rounded-full border border-border/80 bg-surface/95 px-4 text-sm font-medium text-foreground shadow-xs hover:border-brand/45 hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              编辑资料
            </button>
            {canSignOut && csrfToken ? (
              <button
                type="button"
                onClick={() => openSection('sign-out')}
                className="along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-3.5 text-sm font-medium text-secondary-foreground hover:bg-destructive/8 hover:text-destructive focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <LogOut className="size-3.5" aria-hidden="true" />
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
        </div>
      </section>

      {/* Bento tiles: Profile, Workspaces, Search Budget */}
      <section aria-label="常规与资源" className="space-y-3">
        <h2 className="type-label-sm px-1 tracking-wide text-muted-foreground">偏好与资源</h2>
        <div
          className={`along-stagger grid gap-3 ${signed ? 'grid-cols-1 sm:grid-cols-3' : 'grid-cols-1 sm:grid-cols-2'}`}
        >
          <BentoCard
            icon={UserRound}
            title="个人资料"
            subtitle={timezoneSummary}
            onClick={() => openSection('profile')}
          />
          <BentoCard
            icon={FolderKanban}
            title="工作区登记"
            badge={workspaceBadge}
            subtitle={workspaceSubtitle}
            onClick={() => openSection('workspace')}
          />
          {signed ? (
            <BentoCard
              icon={Search}
              title="联网搜索"
              subtitle="查看今日用量与额度"
              onClick={() => openSection('search-budget')}
            />
          ) : null}
        </div>
      </section>

      {/* Account security group */}
      {signed ? (
        <section aria-labelledby="account-security-heading" className="space-y-3">
          <h2
            id="account-security-heading"
            className="type-label-sm px-1 tracking-wide text-muted-foreground"
          >
            账户安全
          </h2>
          <div className="overflow-hidden rounded-2xl border border-separator/90 bg-surface divide-y divide-separator/75">
            <SecurityRow
              icon={Mail}
              title="联系邮箱"
              description="用于邮箱登录与密码找回"
              statusText={contactStatus?.text}
              statusTone={contactStatus?.tone}
              onClick={() => openSection('contact')}
            />
            <SecurityRow
              icon={KeyRound}
              title="修改密码"
              description="更新登录密码，修改后需重新登录"
              onClick={() => openSection('password')}
            />
            <SecurityRow
              icon={MonitorSmartphone}
              title="会话管理"
              description="查看并撤销其他设备或全部登录会话"
              onClick={() => openSection('sessions')}
            />
            <SecurityRow
              icon={History}
              title="安全审计记录"
              description="查看登录、凭据与订阅变更记录"
              onClick={() => openSection('audit')}
            />
          </div>
        </section>
      ) : null}

      {/* Admin or deletion group */}
      {signed && isAdmin ? (
        <section aria-labelledby="account-admin-heading" className="space-y-3">
          <h2
            id="account-admin-heading"
            className="type-label-sm px-1 tracking-wide text-muted-foreground"
          >
            实例管理
          </h2>
          <div className="overflow-hidden rounded-2xl border border-separator/90 bg-surface">
            <SecurityRow
              icon={ShieldCheck}
              title="管理员设置"
              description="邀请普通成员、查看邀请记录与成员列表"
              statusText="邀请与账户"
              statusTone="ok"
              onClick={() => openSection('admin')}
            />
          </div>
        </section>
      ) : null}

      {signed && !isAdmin ? (
        <section aria-labelledby="account-danger-heading" className="space-y-3">
          <h2
            id="account-danger-heading"
            className="type-label-sm px-1 tracking-wide text-muted-foreground"
          >
            账户状态
          </h2>
          <div className="overflow-hidden rounded-2xl border border-destructive/25 bg-surface">
            <SecurityRow
              icon={UserX}
              title="删除申请"
              description="申请停用当前账户并立即撤销访问权限"
              danger
              onClick={() => openSection('deletion')}
            />
          </div>
        </section>
      ) : null}

      {!signed ? <AccountMaintenance /> : null}

      {/* Nested floating Panel Dialog for every account subsection */}
      <Dialog
        open={activeSection !== null}
        onOpenChange={(open) => {
          if (!open) {
            if (dialogBusy) return;
            closeSection();
          }
        }}
      >
        <Dialog.Content
          material="panel"
          data-testid="account-section-dialog"
          initialFocus={false}
          showCloseButton={false}
          className={`max-h-[86dvh] w-[calc(100vw-2rem)] ${activeMeta?.widthClass ?? 'max-w-[520px]!'} flex-col gap-0 overflow-hidden! rounded-[24px] border border-border/85 p-0 shadow-2xl outline-none focus-visible:outline-none`}
        >
          {activeMeta && activeSection ? (
            <>
              <header className="flex shrink-0 items-center justify-between gap-4 border-b border-separator/80 bg-(--along-sidebar)/60 px-6 py-4.5">
                <div className="flex min-w-0 items-center gap-3.5">
                  <span
                    className={`grid size-10 shrink-0 place-items-center rounded-xl ${
                      activeMeta.tone === 'danger'
                        ? 'bg-destructive/12 text-destructive'
                        : activeMeta.tone === 'neutral'
                          ? 'bg-muted text-secondary-foreground'
                          : 'bg-(--along-selection) text-brand-ink'
                    }`}
                    aria-hidden="true"
                  >
                    <ActiveIcon className="size-5" strokeWidth={1.9} />
                  </span>
                  <div className="min-w-0">
                    <Dialog.Title className="type-title-md truncate text-foreground">
                      {activeMeta.title}
                    </Dialog.Title>
                    <Dialog.Description className="mt-0.5 truncate text-xs text-muted-foreground">
                      {activeMeta.subtitle}
                    </Dialog.Description>
                  </div>
                </div>
                <Dialog.Close
                  render={
                    <button
                      type="button"
                      disabled={dialogBusy}
                      aria-label={`关闭${activeMeta.title}`}
                      className="along-control inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-40"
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
                      <div className="flex items-center justify-between gap-4 py-3">
                        <dt className="text-muted-foreground">显示名称</dt>
                        <dd className="font-medium text-foreground">{name}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-4 py-3">
                        <dt className="text-muted-foreground">默认时区</dt>
                        <dd className="text-foreground">{actor.confirmed_timezone ?? '未设置'}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-4 py-3">
                        <dt className="text-muted-foreground">账户编号</dt>
                        <dd className="font-mono text-xs text-secondary-foreground select-text">
                          {actor.user.id}
                        </dd>
                      </div>
                    </dl>
                  )
                ) : null}

                {activeSection === 'workspace' ? (
                  <WorkspacePanelContent workspaces={localWorkspaces} />
                ) : null}

                {activeSection === 'audit' && signed ? <AccountAuditLog /> : null}

                {activeSection === 'search-budget' && signed ? (
                  <AccountSearchBudget key={actor.user.id} csrfToken={csrfToken} />
                ) : null}

                {signed &&
                (activeSection === 'contact' ||
                  activeSection === 'password' ||
                  activeSection === 'sessions' ||
                  activeSection === 'admin' ||
                  activeSection === 'deletion') ? (
                  <AccountDashboard
                    key={`${actor.user.id}:${activeSection}`}
                    account={account}
                    csrfToken={csrfToken}
                    section={activeSection}
                    onBusyChange={setDashboardBusy}
                    onSwitchSection={(target) => openSection(target)}
                  />
                ) : null}

                {activeSection === 'sign-out' && canSignOut && csrfToken ? (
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
