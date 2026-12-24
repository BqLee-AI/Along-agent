'use client';

import { useCallback, useEffect, useState } from 'react';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { ErrorNotice } from '@/shared/ui/page';
import {
  proactiveApi,
  type ProactiveSettingsView,
} from '@/features/proactive-service/model/proactive-service';

/**
 * Independent default-closed toggle for enabling read-only email as a proactive-service source.
 * Preserves all existing proactive policy fields when saving so unrelated settings are never lost.
 */
export function ProactiveEmailToggle() {
  const [settings, setSettings] = useState<ProactiveSettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const next = await proactiveApi.settings(signal);
      if (signal?.aborted) return;
      setSettings(next);
      setError('');
    } catch (problem) {
      if (!signal?.aborted) {
        setError(problem instanceof Error ? problem.message : '暂时无法读取主动服务设置。');
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    void load(abort.signal);
    return () => abort.abort();
  }, [load]);

  async function toggle(nextEmail: boolean) {
    if (!settings || busy) return;
    setBusy(true);
    setError('');
    try {
      const saved = await proactiveApi.save(
        { ...settings.policy, email: nextEmail },
        settings.destination ?? settings.availableDestination,
      );
      setSettings(saved);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : '保存主动邮箱来源设置失败。');
    } finally {
      setBusy(false);
    }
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
          disabled={loading || busy || !settings}
          onCheckedChange={(checked) => void toggle(Boolean(checked))}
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
