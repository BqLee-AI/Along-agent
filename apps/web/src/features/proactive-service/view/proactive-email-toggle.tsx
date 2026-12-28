'use client';

import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { useAppQuery, useAppQueryClient } from '@/shared/http/query-client';
import { useAsyncAction } from '@/shared/http/use-action';
import { ErrorNotice } from '@/shared/ui/page';
import { proactiveApi } from '@/features/proactive-service/model/proactive-service';

const queryKey = ['proactive-service', 'settings'] as const;

/**
 * Independent default-closed toggle for enabling read-only email as a proactive-service source.
 * Preserves all existing proactive policy fields when saving so unrelated settings are never lost.
 */
export function ProactiveEmailToggle() {
  const queryClient = useAppQueryClient();
  const query = useAppQuery(
    { queryKey, queryFn: ({ signal }) => proactiveApi.settings(signal) },
    queryClient,
  );
  const saveAction = useAsyncAction();
  const settings = query.data ?? null;
  const error =
    saveAction.error ??
    (query.isError
      ? query.error instanceof Error
        ? query.error.message
        : '暂时无法读取主动服务设置。'
      : null);

  function toggle(nextEmail: boolean) {
    if (!settings) return;
    void saveAction.run(
      async () => {
        const saved = await proactiveApi.save(
          { ...settings.policy, email: nextEmail },
          settings.destination ?? settings.availableDestination,
        );
        queryClient.setQueryData(queryKey, saved);
      },
      { fallbackError: '保存主动邮箱来源设置失败。' },
    );
  }

  return (
    <section
      aria-label="主动服务只读邮箱来源"
      className="space-y-2 rounded-2xl border border-separator bg-muted/30 px-4 py-3.5"
    >
      <div className="flex items-start gap-3">
        <Checkbox
          id="proactive-email-source-toggle"
          checked={Boolean(settings?.policy.email)}
          disabled={query.isPending || saveAction.busy || !settings}
          onCheckedChange={(checked) => toggle(Boolean(checked))}
        />
        <label htmlFor="proactive-email-source-toggle" className="min-w-0 space-y-1 text-sm">
          <span className="block font-medium text-foreground">
            允许主动服务只读检查已授权邮箱（默认关闭）
          </span>
          <span className="block text-xs text-muted-foreground">
            仅作只读发现新邮件与生成私人待处理事项，绝不启用 SMTP 发信，也不会修改未读或星标状态。
          </span>
        </label>
      </div>
      {error ? <ErrorNotice message={error} /> : null}
    </section>
  );
}
