'use client';

import { PLAN_CATALOG, type UsageSummary } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import {
  ArrowUpRight,
  ChevronDown,
  CreditCard,
  Globe,
  HardDrive,
  Monitor,
  RefreshCw,
} from 'lucide-react';
import { formatLocalTime } from '@/shared/format/local-time';
import { formatBytes, quotaPercent } from '@/shared/format/bytes';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import { groupUsage, planNames, type Entitlements } from '../model/billing';
import { useBilling, useSubscriptionAction, type BillingPlan } from '../viewmodel/use-billing';

const proBenefits = `${formatBytes(PLAN_CATALOG.pro.maxStorageBytes)} 云端存储、${PLAN_CATALOG.pro.maxBrowserSessionsPerMonth} 次/月浏览器与更高助理配额`;

const statuses = {
  none: '未订阅',
  active: '生效中',
  trialing: '试用中',
  past_due: '付款逾期',
  canceled: '已取消',
  expired: '已到期',
};
const sources = {
  standing_task: '常驻任务',
  account_memory: '账户记忆',
  proactive_service: '主动服务',
  bot_opening: '助理开场',
};
const counts = new Intl.NumberFormat('zh-CN');
const warning =
  'rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-5 text-amber-900 dark:text-amber-200';

function SubscriptionActions({
  checkout,
  portal,
  csrf,
}: {
  checkout: boolean;
  portal: boolean;
  csrf: string;
}) {
  const { interval, setInterval, busy, conflict, message, submit } = useSubscriptionAction(csrf);
  return (
    <div className="space-y-2.5" aria-busy={busy}>
      <div className="flex flex-wrap items-center gap-2">
        {checkout && (
          <>
            <div
              role="group"
              aria-label="支付周期"
              className="inline-flex rounded-full border border-separator bg-surface/80 p-0.5"
            >
              {(['monthly', 'yearly'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={value === interval}
                  disabled={busy}
                  onClick={() => setInterval(value)}
                  className="along-control h-7 cursor-pointer rounded-full px-3 text-xs font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring aria-pressed:bg-(--along-selection) aria-pressed:text-brand-ink"
                >
                  {value === 'monthly' ? '月付' : '年付'}
                </button>
              ))}
            </div>
            <Button
              size="sm"
              className="along-brand-action h-8 rounded-full px-3.5 text-xs"
              disabled={busy}
              onClick={() => void submit(interval)}
            >
              升级到 Pro <ArrowUpRight aria-hidden="true" className="size-3.5" />
            </Button>
            {conflict && (
              <Button
                size="sm"
                variant="glass"
                className="h-8 rounded-full px-3 text-xs"
                disabled={busy}
                onClick={() => void submit('cancel')}
              >
                取消待支付结账
              </Button>
            )}
          </>
        )}
        {portal && (
          <Button
            size="sm"
            variant="glass"
            className="h-8 rounded-full px-3.5 text-xs"
            disabled={busy}
            onClick={() => void submit('portal')}
          >
            管理订阅与发票 <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </Button>
        )}
      </div>
      {(busy || message) && (
        <p role="status" className="text-xs text-secondary-foreground">
          {busy ? '正在联系支付服务…' : message}
        </p>
      )}
    </div>
  );
}

function Plan({ billing }: { billing: BillingPlan }) {
  const { identity, actions } = billing;
  const entitlements = billing.entitlements.data;
  const subscription = billing.subscription.data;
  const plan = entitlements?.planCode;
  const status = subscription?.billing_status ?? entitlements?.billingStatus;
  const selfHosted = plan === 'self_hosted_unlimited';

  const summaryText = selfHosted
    ? '当前为自托管部署，不限制套餐额度。模型调用继续使用你自己的密钥。'
    : `Pro 标准套餐包含 ${proBenefits}。模型调用继续使用你自己的密钥，不加价。`;

  return (
    <section
      aria-label="当前套餐"
      className="along-account-hero space-y-4 overflow-hidden rounded-[22px] border border-border/75 p-5"
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3.5">
          <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-brand text-primary-foreground shadow-xs">
            <CreditCard aria-hidden="true" className="size-5" />
          </span>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold tracking-tight text-foreground">
                {plan
                  ? planNames[plan]
                  : !billing.entitlements.failed && billing.entitlements.loading
                    ? '正在读取套餐…'
                    : '套餐暂不可用'}
              </h2>
              {status && !selfHosted && (
                <span className="rounded-full bg-surface/85 px-2.5 py-0.5 text-[11px] font-medium text-brand-ink shadow-2xs">
                  {statuses[status]}
                </span>
              )}
            </div>
            {(subscription?.current_period_end || subscription?.cancel_at_period_end) && (
              <p className="text-xs text-secondary-foreground">
                {subscription.cancel_at_period_end ? '本期结束后取消订阅' : '本期截止'}
                {subscription.current_period_end &&
                  ` · ${formatLocalTime(subscription.current_period_end)}`}
              </p>
            )}
            <p className="max-w-xl text-xs leading-5 text-secondary-foreground">{summaryText}</p>
          </div>
        </div>
      </div>

      {entitlements?.inGracePeriod && (
        <p role="status" className={warning}>
          订阅处于宽限期
          {subscription?.grace_until ? `，截至 ${formatLocalTime(subscription.grace_until)}` : ''}
          。请尽快核对付款方式，到期降级不会删除已有资料。
        </p>
      )}

      {billing.subscription.failed && <ErrorNotice message="暂时无法读取订阅信息，请刷新重试。" />}
      {!selfHosted && identity.failed && (
        <ErrorNotice message="暂时无法读取账户信息，请刷新重试。" />
      )}
      {actions &&
        (actions.checkout || actions.portal) &&
        identity.data &&
        (identity.data.csrf_token ? (
          <SubscriptionActions
            key={String(actions.checkout)}
            {...actions}
            csrf={identity.data.csrf_token}
          />
        ) : (
          <p className="type-body-sm text-muted-foreground">请重新登录后管理订阅。</p>
        ))}
    </section>
  );
}

function Quotas({ usage, limits }: Entitlements) {
  const primaryMeters = [
    ['云端存储', usage.storageBytesUsed, limits.maxStorageBytes, HardDrive, formatBytes],
    [
      '本月浏览器',
      usage.browserSessionsThisMonth,
      limits.maxBrowserSessionsPerMonth,
      Monitor,
      null,
    ],
    ['今日联网搜索', usage.webSearchesToday, limits.dailyWebSearchLimit, Globe, null],
  ] as const;

  const coreCounts = [
    ['个人助理', usage.personalBots, limits.maxPersonalBots],
    ['云工作区', usage.cloudWorkspacesCount, limits.maxCloudWorkspaces],
    ['常驻任务', usage.standingTasks, limits.maxStandingTasks],
    ['个人技能', usage.personalSkills, limits.maxPersonalSkills],
  ] as const;

  const extraCounts = [
    ['飞书学习目录', usage.feishuLearningRoots, limits.maxFeishuLearningRoots],
    ['邮箱连接', usage.emailConnections, limits.maxEmailConnections],
    ['同时运行上限', usage.concurrentRuns, limits.maxConcurrentRuns],
  ] as const;

  return (
    <section aria-labelledby="quota-heading" className="space-y-3">
      <div className="flex items-baseline justify-between gap-2 px-1">
        <h2 id="quota-heading" className="type-title-sm text-foreground">
          当前用量与额度
        </h2>
        <span className="text-xs text-muted-foreground">降级不会删除已有助理或文件</span>
      </div>

      <div className="overflow-hidden rounded-[20px] border border-separator bg-surface">
        {/* Top 3 high-frequency meters in one calm flat card */}
        <div className="grid divide-y divide-separator/70 sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          {primaryMeters.map(([label, used, limit, Icon, format]) => {
            const pct = quotaPercent(used, limit);
            const over = limit !== null && used > limit;
            return (
              <div key={label} className="space-y-2.5 p-4">
                <div className="flex items-center gap-1.5 text-xs font-medium text-secondary-foreground">
                  <Icon className="size-3.5 text-brand-ink" aria-hidden="true" />
                  {label}
                </div>
                <p className="text-xs tabular-nums text-muted-foreground">
                  <strong className="text-base font-semibold text-foreground">
                    {format ? format(used) : counts.format(used)}
                  </strong>
                  {' / '}
                  {format ? format(limit) : limit === null ? '不限' : counts.format(limit)}
                </p>
                <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className={`along-bar-fill h-full rounded-full ${over ? 'bg-amber-500' : 'bg-brand'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>

        {/* Core resource caps on one crisp strip */}
        <div className="grid grid-cols-2 gap-3 border-t border-separator/75 bg-(--along-sidebar)/50 px-4 py-3.5 sm:grid-cols-4">
          {coreCounts.map(([label, used, limit]) => (
            <div key={label} className="space-y-0.5">
              <p className="text-xs text-muted-foreground">{label}</p>
              <p className="text-sm tabular-nums text-foreground">
                <strong>{used}</strong>{' '}
                <span className="text-xs text-muted-foreground">/ {limit ?? '不限'}</span>
              </p>
            </div>
          ))}
        </div>

        {/* Low-frequency technical limits tucked neatly into a disclosure */}
        <details className="along-disclosure group border-t border-separator/75">
          <summary className="flex cursor-pointer items-center justify-between px-4 py-2.5 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            <span>其他配额明细（连接与并发上限）</span>
            <ChevronDown
              className="size-3.5 transition-transform duration-150 group-open:rotate-180"
              aria-hidden="true"
            />
          </summary>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 border-t border-separator/60 px-4 py-3 sm:grid-cols-3">
            {extraCounts.map(([label, used, limit]) => (
              <div key={label} className="space-y-0.5">
                <dt className="text-[11px] text-muted-foreground">{label}</dt>
                <dd className="text-xs tabular-nums text-foreground">
                  <strong>{used}</strong>{' '}
                  <span className="text-muted-foreground">/ {limit ?? '不限'}</span>
                </dd>
              </div>
            ))}
          </dl>
        </details>
      </div>
    </section>
  );
}

function Telemetry({ summary }: { summary: UsageSummary }) {
  const rows = groupUsage(summary.groups);
  return (
    <section aria-labelledby="usage-heading" className="space-y-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-1">
        <h2 id="usage-heading" className="type-title-sm text-foreground">
          后台模型调用
        </h2>
        <span className="text-xs text-muted-foreground">
          仅供参考，不作为计费账单依据（以你的模型供应商账单为准）
        </span>
      </div>

      {rows.size === 0 ? (
        <div className="rounded-[20px] border border-separator bg-surface px-4 py-6 text-center">
          <p className="text-xs text-muted-foreground">
            暂无后台模型调用记录。开启记忆学习、常驻任务或主动服务后，实际调用统计会显示在这里。
          </p>
        </div>
      ) : (
        <ul className="divide-y divide-separator/75 overflow-hidden rounded-[20px] border border-separator bg-surface">
          {Array.from(rows, ([key, row]) => (
            <li key={key} className="space-y-2.5 px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-(--along-selection) px-2.5 py-0.5 text-xs font-medium text-brand-ink">
                    {row.featureSource ? sources[row.featureSource] : '后台任务'}
                  </span>
                  <span className="font-mono text-xs font-medium text-foreground">
                    {row.modelId ?? '未记录模型'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums text-secondary-foreground">
                  <span>调用 {counts.format(row.dispatchedCalls)} 次</span>
                  {row.unknownDispatchCalls > 0 && (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px]">
                      发送状态未知 {counts.format(row.unknownDispatchCalls)} 次
                    </span>
                  )}
                </div>
              </div>
              <dl className="grid grid-cols-3 gap-2 text-xs">
                {(
                  [
                    ['输入 Token', row.reported.promptTokens],
                    ['输出 Token', row.reported.completionTokens],
                    ['合计实报', row.reported.totalTokens],
                  ] as const
                ).map(([label, tokens]) => (
                  <div key={label} className="space-y-0.5">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="font-medium tabular-nums text-foreground">
                      {tokens === null ? '未回报' : counts.format(tokens)}
                    </dd>
                  </div>
                ))}
              </dl>
              {row.estimatedReserveTokens !== null && (
                <p className="rounded-xl bg-(--along-selection)/55 px-3 py-1.5 text-xs tabular-nums text-brand-ink">
                  另有 {counts.format(row.estimatedCalls)} 次未回报总量，估算预留{' '}
                  {counts.format(row.estimatedReserveTokens)} Token
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function BillingScreen() {
  const billing = useBilling();
  const { entitlements, usage, subscription, identity } = billing;
  const refreshing = subscription.loading || identity.loading;

  return (
    <div className="along-stagger w-full min-w-0 max-w-3xl space-y-6 pb-4 wrap-anywhere">
      <PageHeading
        title="套餐与用量"
        description="查看当前套餐额度与后台模型调用情况"
        actions={
          <button
            type="button"
            aria-label="刷新套餐与用量"
            title="刷新"
            disabled={billing.sessionChanged}
            onClick={billing.refresh}
            className="along-control inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-separator bg-surface text-muted-foreground hover:border-brand/40 hover:text-foreground"
          >
            <RefreshCw
              aria-hidden="true"
              className={`size-3.5 ${refreshing ? 'along-spinner' : ''}`}
            />
          </button>
        }
      />
      {billing.sessionChanged ? (
        <ErrorNotice message="登录会话已更改，请刷新页面后查看套餐与用量。" />
      ) : (
        <>
          <Plan billing={billing} />
          {entitlements.data ? (
            <Quotas {...entitlements.data} />
          ) : entitlements.failed ? (
            <ErrorNotice message="暂时无法读取资源额度，请刷新重试。" />
          ) : (
            <p role="status" className="type-body-sm text-muted-foreground">
              正在读取资源额度…
            </p>
          )}
          {usage.data ? (
            <Telemetry summary={usage.data} />
          ) : usage.failed ? (
            <ErrorNotice message="暂时无法读取自带模型用量，请刷新重试。" />
          ) : (
            <p role="status" className="type-body-sm text-muted-foreground">
              正在读取自带模型用量…
            </p>
          )}
        </>
      )}
    </div>
  );
}
