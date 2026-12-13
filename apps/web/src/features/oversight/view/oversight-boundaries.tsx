import type { BackgroundUsage, Oversight } from '@along/contracts';
import Link from '@/shell/view/workspace-link';
import { ErrorNotice } from '@/shared/ui/page';
import { safeReturnTo } from '@/shared/session/navigation';

const numbers = new Intl.NumberFormat('zh-CN');

function TodayUsage({ usage }: { usage: BackgroundUsage | null }) {
  const estimate = usage?.estimatedTokens;
  const knownEstimate = usage && estimate != null && usage.measurement !== 'unknown';
  return (
    <section aria-labelledby="background-usage-title" className="space-y-3">
      <h2 id="background-usage-title" className="type-title-md">
        今日后台用量
      </h2>
      {usage ? (
        <div className="along-workspace-card space-y-3 px-4 py-3">
          <dl className="grid gap-3 @sm/workspace:grid-cols-2">
            <div>
              <dt className="type-label-sm text-muted-foreground">后台实际调用</dt>
              <dd className="type-title-sm tabular-nums">
                {usage.callsComplete ? '' : '已确认 '}
                {numbers.format(usage.calls)} 次
              </dd>
              <dd className="type-body-sm text-muted-foreground">
                每日上限 {numbers.format(usage.callLimit)} 次
                {usage.callsComplete ? '' : '；次数统计不完整'}
              </dd>
            </div>
            <div>
              <dt className="type-label-sm text-muted-foreground">估算消耗</dt>
              <dd className="type-title-sm tabular-nums">
                {knownEstimate
                  ? `${usage.measurement === 'partial' ? '已计量部分约 ' : '约 '}${numbers.format(estimate)} tokens`
                  : '暂未知'}
              </dd>
              <dd className="type-body-sm text-muted-foreground">
                每日额度 {numbers.format(usage.tokenLimit)} tokens
                {usage.measurement === 'partial' ? '；消耗计量不完整' : ''}
              </dd>
            </div>
          </dl>
          <p className="type-body-sm border-t border-separator pt-3 text-muted-foreground">
            统计时区：{usage.timezone}。仅计后台调用，不含前台对话；估算消耗不是账单。
          </p>
        </div>
      ) : (
        <ErrorNotice message="后台用量暂不可读取。" />
      )}
    </section>
  );
}

export function OversightBoundaries({ boundaries }: { boundaries: Oversight['boundaries'] }) {
  const unavailable = boundaries.unavailable.filter((source) => source !== '后台用量');
  return (
    <>
      <section aria-labelledby="activity-boundaries-title" className="space-y-3">
        <header>
          <h2 id="activity-boundaries-title" className="type-title-md">
            授权边界
          </h2>
          <p className="type-body-sm mt-1 text-muted-foreground">
            连接、学习和模型出站是不同的权限。去对应设置收窄范围或撤销授权。
          </p>
        </header>
        {unavailable.length > 0 && (
          <ErrorNotice message={`以下边界暂不可读取：${unavailable.join('、')}。`} />
        )}
        {boundaries.items.length > 0 ? (
          <ul className="along-workspace-card divide-y divide-separator">
            {boundaries.items.map(({ id, label, state, href }) => {
              const destination = safeReturnTo(href);
              return (
                <li key={id} className="flex items-center gap-4 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <h3 className="type-title-sm">{label}</h3>
                    <p className="type-body-sm text-muted-foreground">{state}</p>
                  </div>
                  {destination !== '/' && (
                    <Link
                      href={destination}
                      prefetch={false}
                      aria-label={`管理${label}`}
                      className="type-label-sm along-control inline-flex min-h-8 shrink-0 items-center rounded-control text-brand hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-lg:min-h-11"
                    >
                      管理
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          unavailable.length === 0 && (
            <p className="along-workspace-card type-body-sm px-4 py-3 text-muted-foreground">
              暂无已登记的边界状态。
            </p>
          )
        )}
      </section>
      <TodayUsage usage={boundaries.usage} />
    </>
  );
}
