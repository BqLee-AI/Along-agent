'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Select } from '@lorelum/lumen-ui/components/select';
import {
  proactiveApi,
  type ProactivePolicy,
  type ProactiveSettingsView,
} from '../model/proactive-service';

const statuses = {
  off: '已关闭',
  waiting: '已开启，正在查看资料',
  ready: '已开启',
  reapprove: '使用的模型已更换，请查看后重新保存',
  retrying: '暂时无法检查变化，稍后会重试',
} satisfies Record<ProactiveSettingsView['status'], string>;
const ordinaryOptions = [
  { value: 'timely', label: '仅有实际帮助时及时提示' },
  { value: 'morning', label: '放入早报（本人时区 08:00）' },
  { value: 'evening', label: '放入晚报（本人时区 18:00）' },
  { value: 'silent', label: '不提醒普通事项' },
] as const;

const scopes = [
  {
    key: 'document',
    title: '飞书文档',
    note: '只查看你选过的文件夹和知识空间。',
  },
  {
    key: 'calendar',
    title: '飞书日历',
    note: '查看近期日程，提前提醒你做准备。',
  },
  {
    key: 'memory',
    title: '我的记忆',
    note: '参考你已分享的分工和偏好。',
  },
  {
    key: 'draft',
    title: '为我准备私人草稿',
    note: '草稿只有你能查看，原文件保持原样。',
  },
] as const;

export function ProactiveSettings({
  authorizationRevision = 0,
}: {
  authorizationRevision?: number;
}) {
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
        // Memory authorization can change while the owner is editing reminder preferences.
        setPolicy((current) => current ?? value.policy);
        setError('');
      })
      .catch((problem: Error) => {
        if (!abort.signal.aborted) setError(problem.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [attempt, authorizationRevision]);

  const dirty =
    summary !== null &&
    policy !== null &&
    (Object.keys(summary.policy) as Array<keyof ProactivePolicy>)
      .concat('interruptWhen')
      .some((key) => (summary.policy[key] ?? '') !== (policy[key] ?? ''));

  function set<K extends keyof ProactivePolicy>(key: K, value: ProactivePolicy[K]) {
    setSaved(false);
    setPolicy((current) => current && { ...current, [key]: value });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!policy || !summary || saving || (!dirty && summary.status !== 'reapprove')) return;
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
          主动提醒
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          日程或资料有变化时，Along 会帮你留意需要跟进的事。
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
            {dirty ? '等待保存' : statuses[summary.status]}
          </p>
          <fieldset disabled={saving} className="space-y-4">
            <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-medium">
              <Checkbox
                checked={policy.enabled}
                onCheckedChange={(checked) => set('enabled', checked === true)}
              />
              开启主动提醒
            </label>
            {policy.enabled && (
              <>
                <div className="space-y-1 rounded-control border border-border px-3 py-2">
                  <h3 className="text-sm font-medium">允许 Along 使用</h3>
                  {scopes.map(({ key, title, note }) => (
                    <label
                      key={key}
                      className="flex min-h-11 cursor-pointer items-center gap-3 py-1.5 text-sm"
                    >
                      <Checkbox
                        checked={policy[key]}
                        onCheckedChange={(checked) => set(key, checked === true)}
                      />
                      <span className="min-w-0">
                        <span className="block">{title}</span>
                        <span className="block text-xs text-muted-foreground">{note}</span>
                      </span>
                    </label>
                  ))}
                </div>
                <div className="text-sm text-muted-foreground">
                  {summary.availableDestination ? (
                    <>
                      开启后，选中的资料和你对提醒的回复会发送给{' '}
                      <strong className="font-medium text-foreground">
                        {summary.availableDestination.model_id}
                      </strong>{' '}
                      处理。
                      <span className="block text-xs">你可以随时关闭提醒。</span>
                    </>
                  ) : (
                    '请先在记忆设置中选择并授权一个模型。'
                  )}
                  {summary.availableDestination && (
                    <details>
                      <summary className="cursor-pointer py-2 text-sm">模型授权详情</summary>
                      <p className="text-xs">
                        供应商 {summary.availableDestination.provider_id} · 版本{' '}
                        {summary.availableDestination.version_id}
                      </p>
                    </details>
                  )}
                </div>
                <details className="rounded-control border border-border px-3">
                  <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">
                    提醒时间与渠道
                  </summary>
                  <div className="space-y-3 pb-3">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1 text-sm">
                        <label htmlFor="proactive-ordinary">普通事项</label>
                        <Select
                          items={[...ordinaryOptions]}
                          value={policy.ordinary}
                          onValueChange={(value) => value && set('ordinary', value)}
                        >
                          <Select.Trigger id="proactive-ordinary" className="min-h-11 w-full">
                            <Select.Value />
                          </Select.Trigger>
                          <Select.Content>
                            {ordinaryOptions.map(({ value, label }) => (
                              <Select.Item key={value} value={value}>
                                {label}
                              </Select.Item>
                            ))}
                          </Select.Content>
                        </Select>
                      </div>
                      <div className="space-y-1 text-sm">
                        <label htmlFor="proactive-channel">及时提醒</label>
                        <Select
                          items={[
                            { value: 'along', label: 'Along 会话' },
                            { value: 'wechat', label: 'Along 会话及本人微信' },
                          ]}
                          value={policy.channel}
                          onValueChange={(value) => value && set('channel', value)}
                        >
                          <Select.Trigger id="proactive-channel" className="min-h-11 w-full">
                            <Select.Value />
                          </Select.Trigger>
                          <Select.Content>
                            <Select.Item value="along">Along 会话</Select.Item>
                            <Select.Item
                              value="wechat"
                              disabled={!summary.wechatAvailable && policy.channel !== 'wechat'}
                            >
                              Along 会话及本人微信
                            </Select.Item>
                          </Select.Content>
                        </Select>
                      </div>
                    </div>
                    <label className="block space-y-1 text-sm">
                      仅在这些情况下及时提醒（可选）
                      <Input
                        className="block min-h-11 w-full"
                        maxLength={240}
                        value={policy.interruptWhen ?? ''}
                        onChange={(event) => set('interruptWhen', event.currentTarget.value)}
                      />
                    </label>
                    <p className="text-xs text-muted-foreground">
                      微信只发送会话入口。未设条件时，确有日期风险的事项仍可及时提示。
                    </p>
                  </div>
                </details>
              </>
            )}
            {policy.enabled && policy.channel === 'wechat' && !summary.wechatAvailable && (
              <p role="alert" className="text-sm text-destructive">
                微信未连接，请在「提醒时间与渠道」选择 Along 会话。
              </p>
            )}
            {(policy.enabled || summary.policy.enabled) && (
              <Button
                type="submit"
                disabled={
                  saving ||
                  (!dirty && summary.status !== 'reapprove') ||
                  (policy.enabled &&
                    (!summary.availableDestination ||
                      (policy.channel === 'wechat' && !summary.wechatAvailable)))
                }
              >
                {saving ? '正在保存…' : policy.enabled ? '保存提醒设置' : '关闭提醒'}
              </Button>
            )}
          </fieldset>
        </form>
      )}
    </section>
  );
}
