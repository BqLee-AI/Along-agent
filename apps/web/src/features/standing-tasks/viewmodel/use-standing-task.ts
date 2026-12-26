import { useEffect, useReducer, useRef, useState } from 'react';
import type {
  StandingDefinition,
  StandingOptions,
  StandingPrefill,
  StandingTask,
} from '../model/standing-task';

type Resource<T> = { value: T | null; loading: boolean; error: unknown };

/** Keep the last successful read usable while refreshing; a failed read isn't an empty list. */
export function useStandingResource<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [revision, reload] = useReducer((value: number) => value + 1, 0);
  const [resource, setResource] = useState<Resource<T>>({
    value: null,
    loading: true,
    error: null,
  });
  useEffect(() => {
    const request = new AbortController();
    setResource((state) => ({ ...state, loading: true, error: null }));
    load(request.signal).then(
      (value) => {
        if (!request.signal.aborted) setResource({ value, loading: false, error: null });
      },
      (error: unknown) => {
        if (!request.signal.aborted) setResource((state) => ({ ...state, loading: false, error }));
      },
    );
    return () => request.abort();
  }, [load, revision]);
  return { ...resource, reload };
}

/** The request id belongs to the unchanged user intent, not to a transport attempt. */
export function useStandingWrite() {
  const ids = useRef(new Map<string, string>());
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  function reset() {
    ids.current.clear();
    setError(null);
  }
  async function submit<T>(intent: string, send: (requestId: string) => Promise<T>) {
    if (inFlight.current) return { ok: false } as const;
    const requestId = ids.current.get(intent) ?? crypto.randomUUID();
    ids.current.set(intent, requestId);
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const value = await send(requestId);
      ids.current.delete(intent);
      return { ok: true, value } as const;
    } catch (error) {
      setError(error);
      return { ok: false } as const;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  return { busy, error, clearError: () => setError(null), reset, submit };
}

export type StandingDraft = Omit<StandingDefinition, 'destination'>;

export function initialDraft(
  options: StandingOptions,
  task?: StandingTask,
  prefill?: StandingPrefill,
): StandingDraft {
  if (task) {
    const {
      title,
      botId,
      scope,
      output,
      sources,
      cadence,
      timezone,
      fold,
      delivery,
      deliverOnlyOnChange,
      actionProposalPolicy,
    } = task;
    return {
      title,
      botId,
      scope,
      output,
      sources,
      cadence,
      timezone,
      fold,
      delivery,
      deliverOnlyOnChange,
      ...(actionProposalPolicy ? { actionProposalPolicy } : {}),
    };
  }
  const defaultSources =
    prefill?.sources ??
    (options.sources.length === 1
      ? [{ kind: options.sources[0]!.kind, id: options.sources[0]!.id }]
      : []);
  return {
    title: '',
    botId: prefill?.botId ?? options.bots[0]?.id ?? '',
    scope: prefill?.scope ?? '',
    output: prefill?.output ?? '',
    sources: defaultSources,
    cadence: { frequency: 'daily', time: '09:00' },
    timezone: options.timezone ?? options.timezones[0] ?? '',
    fold: 'none',
    delivery: 'conversation',
    deliverOnlyOnChange: true,
  };
}

export function sourceKey(source: StandingDefinition['sources'][number]) {
  return `${source.kind}:${source.id}`;
}

export function createDefinition(
  draft: StandingDraft,
  options: StandingOptions,
): StandingDefinition | string {
  const { title, scope, output } = draft;
  const effectiveScope =
    scope.trim() ||
    options.sources
      .filter((s) => draft.sources.some((sel) => sourceKey(sel) === sourceKey(s)))
      .map((s) => s.label)
      .join('、') ||
    title.trim();
  if (!title.trim() || !output.trim()) return '请填写常事名称和期望产出。';
  if (!options.bots.some((bot) => bot.id === draft.botId)) return '请选择当前可用的负责 Bot。';
  if (draft.sources.length < 1 || draft.sources.length > 12) return '请选择 1–12 项可用来源。';
  const allowed = new Set(options.sources.map(sourceKey));
  if (draft.sources.some((source) => !allowed.has(sourceKey(source))))
    return '请移除不再可用的来源，并重新确认范围。';
  if (!options.timezones.length) return '时区规则库暂不可用，现在无法排期。';
  if (!draft.timezone || !options.timezones.includes(draft.timezone))
    return '请选择规则库支持的时区；不会使用设备时区代替。';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.cadence.time))
    return '请指定明确的 24 小时时刻（HH:mm）。';
  if (!options.destination) return '没有可用的模型目的地，请先设定当前模型。';
  if (draft.delivery === 'wechat' && !options.wechatAvailable)
    return '仅可投递到本人当前符合资格的微信绑定。';
  const policy = draft.actionProposalPolicy;
  if (policy?.enabled) {
    if (!policy.allowedActions.length) return '开启外部行动提案后，请至少选择一种允许提议的动作。';
    if (
      policy.allowedActions.includes('email_send') &&
      (!policy.emailWriteConnectionId || !policy.emailWriteGrantRevision)
    ) {
      return '请先绑定可用的 SMTP 发信授权，再允许常事起草邮件提案。';
    }
    if (
      policy.allowedActions.includes('feishu_calendar_upsert') &&
      (!policy.calendarWriteConnectionId || !policy.calendarWriteGrantRevision)
    ) {
      return '请先绑定可用的飞书日历写授权，再允许常事起草日程新建提案。';
    }
  }
  // The provider name belongs to the options display, not the confirmed authorization.
  const { provider_id, model_id, version_id } = options.destination;
  return {
    ...draft,
    title: title.trim(),
    scope: effectiveScope,
    output: output.trim(),
    destination: { provider_id, model_id, version_id },
  };
}
