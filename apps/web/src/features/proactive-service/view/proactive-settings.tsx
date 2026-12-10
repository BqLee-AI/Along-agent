'use client';

import { useEffect, useState, type FormEvent } from 'react';
import {
  proactiveApi,
  type ProactivePolicy,
  type ProactiveSettingsView,
} from '../model/proactive-service';

const statuses = {
  off: '未启用',
  waiting: '等待首次核对',
  ready: '已完成至少一轮核对',
  reapprove: '模型已变更，需要重新确认',
  retrying: '暂未完成最近的核对；保留既有进展',
} satisfies Record<ProactiveSettingsView['status'], string>;
const scopes = [
  {
    key: 'document',
    title: '本人已授权的飞书文档',
    note: '比较所选知识空间或云盘目录内的现行材料。',
  },
  {
    key: 'calendar',
    title: '本人独立授权的飞书日历',
    note: '在真实日期临近时重新判断；不修改日程。',
  },
  {
    key: 'memory',
    title: '账号共享记忆',
    note: '使用所选模型可见的职责和偏好，包括由已授权资料支持的共享认识。',
  },
  {
    key: 'draft',
    title: '允许生成 Along 私人草稿',
    note: '只为本人保存可下载的 Markdown 文件，不编辑原件、不替本人对外发送。',
  },
] as const;

export function ProactiveSettings() {
  const [summary, setSummary] = useState<ProactiveSettingsView | null>(null);
  const [policy, setPolicy] = useState<ProactivePolicy | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    proactiveApi
      .settings(abort.signal)
      .then((value) => {
        if (abort.signal.aborted) return;
        setSummary(value);
        setPolicy(value.policy);
      })
      .catch((problem: Error) => {
        if (!abort.signal.aborted) setError(problem.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [attempt]);

  function set<K extends keyof ProactivePolicy>(key: K, value: ProactivePolicy[K]) {
    setSaved(false);
    setPolicy((current) => current && { ...current, [key]: value });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!policy || !summary || saving) return;
    setSaving(true);
    setError('');
    setSaved(false);
    try {
      const value = await proactiveApi.save(
        policy,
        policy.enabled ? summary.availableDestination : null,
      );
      setSummary(value);
      setPolicy(value.policy);
      setSaved(true);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : '暂时无法保存设置。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      aria-labelledby="proactive-settings-title"
      className="along-workspace-card min-w-0 space-y-4 p-4 [overflow-wrap:anywhere]"
    >
      <header>
        <h2 id="proactive-settings-title" className="text-lg font-semibold">
          主动服务
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          关闭页面后，沿用本人授权核对资料变化、临近日期和未结事项。
        </p>
      </header>
      {loading && (
        <p role="status" className="text-sm text-muted-foreground">
          正在读取主动服务设置…
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!loading && !policy && (
        <button
          type="button"
          className="along-control min-h-11 text-sm underline"
          onClick={() => {
            setError('');
            setLoading(true);
            setAttempt((value) => value + 1);
          }}
        >
          重新读取
        </button>
      )}
      {summary && policy && (
        <form onSubmit={submit} className="space-y-4">
          <p role="status" className="text-sm text-muted-foreground">
            {saved ? '已保存。' : ''}
            {statuses[summary.status]}
          </p>
          <fieldset disabled={saving} className="space-y-4">
            <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-medium">
              <input
                type="checkbox"
                checked={policy.enabled}
                onChange={(event) => set('enabled', event.currentTarget.checked)}
              />{' '}
              启用后台主动服务
            </label>
            <div className="space-y-1 rounded-control border border-border px-3 py-2">
              <h3 className="text-sm font-medium">授权范围</h3>
              {scopes.map(({ key, title, note }) => (
                <label
                  key={key}
                  className="flex min-h-11 cursor-pointer items-center gap-3 py-1.5 text-sm"
                >
                  <input
                    type="checkbox"
                    checked={policy[key]}
                    onChange={(event) => set(key, event.currentTarget.checked)}
                  />
                  <span className="min-w-0">
                    <span className="block">{title}</span>
                    <span className="block text-xs text-muted-foreground">{note}</span>
                  </span>
                </label>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">
              {summary.availableDestination ? (
                <>
                  保存并启用即授权以上资料和此类事项的本人回复发送给模型{' '}
                  <strong className="font-medium text-foreground">
                    {summary.availableDestination.model_id}
                  </strong>
                  。供应商 {summary.availableDestination.provider_id}，版本{' '}
                  {summary.availableDestination.version_id}。
                </>
              ) : (
                '请先在账号共享记忆设置中批准准确的模型目的地。未批准时不会调用模型。'
              )}
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-sm">
                普通事项
                <select
                  className="block min-h-11 w-full rounded-control border border-border bg-background px-3"
                  value={policy.ordinary}
                  onChange={(event) =>
                    set('ordinary', event.currentTarget.value as ProactivePolicy['ordinary'])
                  }
                >
                  <option value="timely">仅有实际帮助时及时提示</option>
                  <option value="morning">放入早报（本人时区 08:00）</option>
                  <option value="evening">放入晚报（本人时区 18:00）</option>
                  <option value="silent">不提醒普通事项</option>
                </select>
              </label>
              <label className="space-y-1 text-sm">
                及时提醒
                <select
                  className="block min-h-11 w-full rounded-control border border-border bg-background px-3"
                  value={policy.channel}
                  onChange={(event) =>
                    set('channel', event.currentTarget.value as ProactivePolicy['channel'])
                  }
                >
                  <option value="along">Along 会话</option>
                  <option
                    value="wechat"
                    disabled={!summary.wechatAvailable && policy.channel !== 'wechat'}
                  >
                    Along 会话及本人微信
                  </option>
                </select>
              </label>
            </div>
            <label className="block space-y-1 text-sm">
              仅在这些情况下及时提醒（可选）
              <input
                className="block min-h-11 w-full rounded-control border border-border bg-background px-3"
                maxLength={240}
                value={policy.interruptWhen ?? ''}
                onChange={(event) => set('interruptWhen', event.currentTarget.value)}
              />
            </label>
            <p className="text-xs text-muted-foreground">
              微信只发送会话入口。未设条件时，确有日期风险的事项仍可及时提示。
            </p>
            <button
              type="submit"
              disabled={
                saving ||
                (policy.enabled &&
                  (!summary.availableDestination ||
                    (policy.channel === 'wechat' && !summary.wechatAvailable)))
              }
              className="along-control min-h-11 rounded-control border border-border px-4 text-sm font-medium disabled:opacity-50"
            >
              {saving ? '正在保存…' : '保存授权与偏好'}
            </button>
          </fieldset>
        </form>
      )}
    </section>
  );
}
