'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { FileText, RefreshCw, Search } from 'lucide-react';
import {
  SEARCH_BUDGET_MAX_SETTING,
  SearchBudgetSettingsSchema,
  SearchBudgetViewSchema,
  type SearchBudgetSettings,
  type SearchBudgetView,
} from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { readEnvelope } from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';

type Setting = keyof SearchBudgetSettings;
type Fields = Record<Setting, string>;

const counts = new Intl.NumberFormat('zh-CN');
const countError = `请输入 0 至 ${counts.format(SEARCH_BUDGET_MAX_SETTING)} 之间的整数。`;

const settings = [
  {
    key: 'personalDailyLimit',
    label: '每人每日上限（次）',
    mode: 'numeric',
    error: countError,
  },
  {
    key: 'freeDailyCalls',
    label: '本安装每日免费额度（次）',
    mode: 'numeric',
    error: countError,
  },
  {
    key: 'paidDailyBudgetFen',
    label: '每日额外付费预算（元）',
    mode: 'decimal',
    error: `请输入 0 至 ${counts.format(SEARCH_BUDGET_MAX_SETTING / 100)} 元，最多两位小数。`,
  },
] as const;

function parseSetting(key: Setting, value: string): number | null {
  const text = value.trim();
  if (key === 'paidDailyBudgetFen') {
    const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
    if (!match) return null;
    const fen = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
    return SearchBudgetSettingsSchema.shape[key].safeParse(fen).success ? fen : null;
  }
  if (!/^\d+$/.test(text)) return null;
  const count = Number(text);
  return SearchBudgetSettingsSchema.shape[key].safeParse(count).success ? count : null;
}

async function readBudget(signal: AbortSignal): Promise<SearchBudgetView | null> {
  const result = await api.api.v1.me['search-budget'].get({ fetch: { signal } });
  if (signal.aborted) return null;
  return SearchBudgetViewSchema.parse(await readEnvelope(result));
}

function Usage({ value }: { value: SearchBudgetView['personal'] }) {
  const metrics = [
    ['今日已用', value.used],
    ['每日上限', value.limit],
    ['今日剩余', value.remaining],
  ] as const;
  return (
    <dl className="grid grid-cols-3 gap-2">
      {metrics.map(([label, amount]) => (
        <div key={label} className="min-w-0">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="font-semibold tabular-nums">{counts.format(amount)} 次</dd>
        </div>
      ))}
    </dl>
  );
}

export function AccountSearchBudget({ csrfToken }: { csrfToken: string }) {
  const [budget, setBudget] = useState<SearchBudgetView | null>(null);
  const [draft, setDraft] = useState<Partial<Fields>>({});
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState<'read' | 'save' | null>('read');
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const active = useRef<AbortController | null>(null);
  const backend = budget?.backend;
  const admin = backend === 'baidu' ? budget?.admin : undefined;
  const saved = admin
    ? {
        personalDailyLimit: String(admin.personalDailyLimit),
        freeDailyCalls: String(admin.freeDailyCalls),
        paidDailyBudgetFen: (admin.paidDailyBudgetFen / 100).toFixed(2),
      }
    : null;
  const changed =
    admin &&
    settings.some(({ key }) => {
      const value = draft[key];
      return value !== undefined && parseSetting(key, value) !== admin[key];
    });

  const reload = useCallback(async () => {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setPending('read');
    setMessage(null);
    try {
      const next = await readBudget(request.signal);
      if (next && !request.signal.aborted) {
        setBudget(next);
        if (!next.admin) {
          setDraft({});
          setSubmitted(false);
        }
      }
    } catch {
      if (!request.signal.aborted) {
        setMessage({ text: '暂时无法读取联网搜索用量，请刷新重试。', error: true });
      }
    } finally {
      if (active.current === request) {
        active.current = null;
        setPending(null);
      }
    }
  }, []);

  useEffect(() => {
    void reload();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [reload]);

  function resetDraft() {
    setDraft({});
    setSubmitted(false);
    setMessage(null);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!saved || !changed || active.current) return;
    setSubmitted(true);
    setMessage(null);
    const personalDailyLimit = parseSetting(
      'personalDailyLimit',
      draft.personalDailyLimit ?? saved.personalDailyLimit,
    );
    const freeDailyCalls = parseSetting(
      'freeDailyCalls',
      draft.freeDailyCalls ?? saved.freeDailyCalls,
    );
    const paidDailyBudgetFen = parseSetting(
      'paidDailyBudgetFen',
      draft.paidDailyBudgetFen ?? saved.paidDailyBudgetFen,
    );
    if (personalDailyLimit === null || freeDailyCalls === null || paidDailyBudgetFen === null) {
      const invalid = settings.find(
        ({ key }) => parseSetting(key, draft[key] ?? saved[key]) === null,
      );
      if (invalid) {
        event.currentTarget
          .querySelector<HTMLInputElement>(`#search-budget-${invalid.key}`)
          ?.focus();
      }
      return;
    }
    const request = new AbortController();
    active.current = request;
    setPending('save');
    try {
      const result = await api.api.v1.admin['search-budget'].put(
        { personalDailyLimit, freeDailyCalls, paidDailyBudgetFen },
        writeOptions(csrfToken, request.signal),
      );
      if (request.signal.aborted) return;
      if (result.response.status === 401 || result.response.status === 403) {
        // Only the protected GET can recover the session or establish current permissions.
        const next = await readBudget(request.signal).catch(() => null);
        if (request.signal.aborted) return;
        setBudget(next);
        resetDraft();
        setMessage({
          text: '本次保存被拒绝。请核对当前额度设置；如仍有管理权限，请重新加载页面后再提交。',
          error: true,
        });
        return;
      }
      if (!result.response.ok) throw new Error();
      const next = SearchBudgetViewSchema.parse(await readEnvelope(result));
      if (
        !next.admin ||
        next.admin.personalDailyLimit !== personalDailyLimit ||
        next.admin.freeDailyCalls !== freeDailyCalls ||
        next.admin.paidDailyBudgetFen !== paidDailyBudgetFen
      )
        throw new Error();
      if (!request.signal.aborted) {
        setBudget(next);
        resetDraft();
        setMessage({ text: '搜索额度已保存。', error: false });
      }
    } catch {
      if (!request.signal.aborted) {
        setMessage({ text: '无法确认保存结果，请先刷新核对设置。', error: true });
      }
    } finally {
      if (active.current === request) {
        active.current = null;
        setPending(null);
      }
    }
  }

  const dailyUsage = budget?.dailyUsage;
  const today = dailyUsage?.[0];

  return (
    <div className="space-y-4">
      <section
        aria-labelledby="search-budget-personal"
        className="space-y-3 rounded-xl border border-separator bg-foreground/5 p-4 text-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="search-budget-personal" className="font-semibold">
            我的用量
          </h2>
          <Button
            type="button"
            variant="clear"
            size="icon"
            className="size-11"
            aria-label="刷新用量"
            title="刷新用量"
            disabled={pending !== null}
            onClick={() => void reload()}
          >
            <RefreshCw
              className={pending === 'read' ? 'along-spinner size-4' : 'size-4'}
              aria-hidden="true"
            />
          </Button>
        </div>
        {today ? (
          <>
            <dl className="grid grid-cols-2 gap-3">
              <div className="rounded-lg border border-separator p-3">
                <dt className="flex items-center gap-2 text-secondary-foreground">
                  <Search className="size-4 text-brand-ink" aria-hidden="true" />
                  今日搜索
                </dt>
                <dd className="mt-2 text-xl font-semibold tabular-nums">
                  {counts.format(today.searches)} 次
                </dd>
              </div>
              <div className="rounded-lg border border-separator p-3">
                <dt className="flex items-center gap-2 text-secondary-foreground">
                  <FileText className="size-4 text-brand-ink" aria-hidden="true" />
                  今日网页读取
                </dt>
                <dd className="mt-2 text-xl font-semibold tabular-nums">
                  {counts.format(today.pages)} 页
                </dd>
              </div>
            </dl>
            <p className="text-muted-foreground">
              按北京时间统计已完成的搜索和成功读取的网页，不代表实际账单。
            </p>
          </>
        ) : pending === 'read' ? (
          <p role="status" className="text-muted-foreground">
            正在读取用量…
          </p>
        ) : null}
      </section>
      {dailyUsage ? (
        <section
          aria-labelledby="search-usage-history"
          className="space-y-3 rounded-xl border border-separator bg-foreground/5 p-4 text-sm"
        >
          <h2 id="search-usage-history" className="font-semibold">
            最近 7 天
          </h2>
          <table aria-labelledby="search-usage-history" className="w-full text-left tabular-nums">
            <thead className="text-secondary-foreground">
              <tr>
                <th scope="col" className="pb-2 font-medium">
                  日期
                </th>
                <th scope="col" className="pb-2 text-right font-medium">
                  搜索（次）
                </th>
                <th scope="col" className="pb-2 text-right font-medium">
                  网页读取（页）
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-separator border-t border-separator">
              {dailyUsage.map((day) => (
                <tr key={day.date}>
                  <th scope="row" className="py-2 font-normal">
                    <time dateTime={day.date}>{day.date}</time>
                  </th>
                  <td className="py-2 text-right">{counts.format(day.searches)}</td>
                  <td className="py-2 text-right">{counts.format(day.pages)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
      {budget?.backend === 'baidu' ? (
        <section
          aria-label="我的每日搜索额度"
          className="space-y-3 rounded-xl border border-separator bg-foreground/5 p-4 text-sm"
        >
          <h2 className="font-semibold">我的每日搜索额度</h2>
          <Usage value={budget.personal} />
          <p className="text-muted-foreground">
            下次重置：
            <time dateTime={budget.resetsAt}>{budget.resetsAtDisplay}</time>
            （北京时间 UTC+8）
          </p>
        </section>
      ) : null}
      {admin && saved ? (
        <section
          aria-labelledby="search-budget-admin"
          className="space-y-4 rounded-xl border border-separator bg-foreground/5 p-4 text-sm"
        >
          <h2 id="search-budget-admin" className="font-semibold">
            安装搜索配额管理
          </h2>
          <Usage value={admin} />
          <p>
            今日预估付费：
            <strong className="tabular-nums">
              ¥{(admin.estimatedPaidMilliYuan / 1_000).toFixed(3)}
            </strong>
          </p>
          <p className="text-muted-foreground">
            按本安装超出所填免费额度的调用量和 0.036 元/次估算，实际费用以服务账单为准。
          </p>
          <form className="space-y-3" onSubmit={save}>
            <p id="search-budget-free-note" className="text-muted-foreground">
              仅填写本安装实际可用的免费次数。共用搜索密钥的其他应用也会消耗免费额度，调高此值可能产生付费调用。
            </p>
            <div className="grid gap-3 sm:grid-cols-3">
              {settings.map(({ key, label, mode, error }) => {
                const id = `search-budget-${key}`;
                const value = draft[key] ?? saved[key];
                const invalid = submitted && parseSetting(key, value) === null;
                const description = [
                  key === 'freeDailyCalls' && 'search-budget-free-note',
                  invalid && `${id}-error`,
                ]
                  .filter(Boolean)
                  .join(' ');
                return (
                  <div key={key} className="min-w-0 space-y-1">
                    <Label htmlFor={id}>{label}</Label>
                    <Input
                      id={id}
                      type="text"
                      inputMode={mode}
                      className="min-h-11 w-full tabular-nums"
                      autoComplete="off"
                      value={value}
                      disabled={pending === 'save'}
                      aria-invalid={invalid || undefined}
                      aria-describedby={description || undefined}
                      onInput={(event) => {
                        const next = event.currentTarget.value;
                        setDraft((current) => ({ ...current, [key]: next }));
                        setMessage(null);
                      }}
                    />
                    {invalid ? <p id={`${id}-error`}>{error}</p> : null}
                  </div>
                );
              })}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                color="primary"
                className="min-h-11"
                disabled={!changed || pending !== null}
              >
                {pending === 'save' ? '正在保存…' : '保存额度设置'}
              </Button>
              <Button
                type="button"
                variant="clear"
                className="min-h-11"
                disabled={Object.keys(draft).length === 0 || pending === 'save'}
                onClick={resetDraft}
              >
                放弃修改
              </Button>
            </div>
          </form>
        </section>
      ) : null}
      {message ? (
        <p role={message.error ? 'alert' : 'status'} className="text-sm">
          {message.text}
        </p>
      ) : null}
    </div>
  );
}
