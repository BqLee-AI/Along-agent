'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import {
  ArrowUpRight,
  ChevronRight,
  Clock,
  FileText,
  Mail,
  Newspaper,
  Plus,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import {
  readFeishuBotStatus,
  type FeishuBotStatus,
} from '@/features/capabilities/model/feishu-connection';
import {
  tencentDocs,
  type TencentDocsConnection,
} from '@/features/capabilities/model/tencent-docs';
import { useEmailConnector } from '@/features/capabilities/viewmodel/use-email-connector';
import { botHref } from '@/features/conversations/model/personal-bot';
import { readEditions } from '@/features/news/model/news-api';
import { useOfficeLearningStatus } from '@/features/office-learning/viewmodel/use-office-learning-status';
import {
  matterStatusLabel,
  proactiveApi,
  type ProactiveBriefEntry,
} from '@/features/proactive-service/model/proactive-service';
import {
  getStandingBrief,
  standingError,
  standingHref,
} from '@/features/standing-tasks/model/standing-task';
import { useStandingResource } from '@/features/standing-tasks/viewmodel/use-standing-task';
import { formatLocalTime } from '@/shared/format/local-time';
import { ErrorNotice } from '@/shared/ui/page';
import Link from '@/shell/view/workspace-link';

type NewsEditionSummary = Awaited<ReturnType<typeof readEditions>>['items'][number];

export function OfficeDailyDigest() {
  const { status: officeStatus } = useOfficeLearningStatus();
  const emailVm = useEmailConnector();
  const standing = useStandingResource(getStandingBrief);
  const [feishuBot, setFeishuBot] = useState<FeishuBotStatus | null>(null);
  const [tencent, setTencent] = useState<TencentDocsConnection | null>(null);
  const [matters, setMatters] = useState<ProactiveBriefEntry[]>([]);
  const [editions, setEditions] = useState<NewsEditionSummary[]>([]);
  const [proactiveError, setProactiveError] = useState('');
  const [reading, setReading] = useState(false);
  const requestRef = useRef<AbortController | null>(null);

  const refreshDigest = useCallback(async () => {
    if (requestRef.current) return;
    const abort = new AbortController();
    requestRef.current = abort;
    setReading(true);
    // Fire optional connector/edition refreshes with independent bounded timeouts so a slow
    // or hung connector endpoint can never block or delay the primary live brief.
    const optionalSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)]);
    void readFeishuBotStatus(optionalSignal)
      .then((data) => {
        if (!abort.signal.aborted) setFeishuBot(data);
      })
      .catch(() => {});
    void tencentDocs
      .status(optionalSignal)
      .then((data) => {
        if (!abort.signal.aborted) setTencent(data.connection);
      })
      .catch(() => {});
    void readEditions(optionalSignal)
      .then((data) => {
        if (!abort.signal.aborted) setEditions(data.items.slice(0, 3));
      })
      .catch(() => {});
    try {
      const entries = await proactiveApi.brief(abort.signal, { live: true });
      if (abort.signal.aborted) return;
      setMatters(entries);
      setProactiveError('');
    } catch (reason) {
      if (abort.signal.aborted) return;
      setProactiveError(reason instanceof Error ? reason.message : '暂时无法读取今日办公简报。');
    } finally {
      if (!abort.signal.aborted) {
        requestRef.current = null;
        setReading(false);
      }
    }
  }, []);

  useEffect(() => {
    function onVisible() {
      if (document.visibilityState === 'visible') void refreshDigest();
    }
    void refreshDigest();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshDigest();
    }, 30_000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      window.clearInterval(timer);
      requestRef.current?.abort();
      requestRef.current = null;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [refreshDigest]);

  const feishuPersonalConnected = Boolean(
    officeStatus?.configured &&
    (officeStatus.connections.documents.state === 'connected' ||
      officeStatus.connections.calendar.state === 'connected'),
  );
  const feishuConnected = feishuPersonalConnected || feishuBot?.state === 'connected';
  const emailCount = emailVm.items?.length ?? 0;
  const emailConnected = emailCount > 0;
  const tencentConnected = Boolean(tencent?.connected);

  const sources = [
    {
      id: 'feishu',
      label: '飞书',
      connected: feishuConnected,
      detail:
        feishuBot?.state === 'connected'
          ? feishuBot.name
          : feishuPersonalConnected
            ? '文档与日程'
            : '未接入',
      href: feishuConnected ? '/connectors?app=feishu' : '/connectors',
      icon: (
        <Image
          src="/feishu.png"
          alt=""
          width={14}
          height={14}
          unoptimized
          className="size-3.5 shrink-0 rounded-xs"
        />
      ),
    },
    {
      id: 'email',
      label: '个人邮箱',
      connected: emailConnected,
      detail: emailConnected ? `${emailCount} 个邮箱` : '未接入',
      href: emailConnected ? '/connectors?app=email' : '/connectors',
      icon: <Mail className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />,
    },
    {
      id: 'tencent',
      label: '腾讯文档',
      connected: tencentConnected,
      detail: tencent?.connected ? tencent.space.title : '未接入',
      href: tencentConnected ? '/connectors?app=tencent-docs' : '/connectors',
      icon: (
        <Image
          src="/tencent-docs.ico"
          alt=""
          width={14}
          height={14}
          unoptimized
          className="size-3.5 shrink-0 rounded-xs"
        />
      ),
    },
  ];

  const connectedCount = sources.filter((source) => source.connected).length;
  const standingItems = standing.value ?? [];
  const hasAnyDigest = matters.length > 0 || standingItems.length > 0 || editions.length > 0;

  return (
    <section aria-labelledby="office-daily-digest-title" className="min-w-0 space-y-3">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-2">
          <h2
            id="office-daily-digest-title"
            className="type-label-sm tracking-wide text-muted-foreground"
          >
            每日办公简报
          </h2>
          {connectedCount > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-(--along-selection) px-2 py-0.5 text-[10px] font-medium text-brand-ink">
              <span className="size-1.5 rounded-full bg-(--brand)" aria-hidden="true" />
              {connectedCount} 个来源在线
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <Link
            href="/connectors"
            className="along-control inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-[11px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            管理来源
            <ChevronRight className="size-3" aria-hidden="true" />
          </Link>
          <button
            type="button"
            aria-label="刷新每日简报"
            title="刷新每日简报"
            disabled={reading}
            onClick={() => {
              void refreshDigest();
              standing.reload();
            }}
            className="along-control inline-flex size-7 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw
              className={`size-3.5 ${reading ? 'along-spinner' : ''}`}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {/* Connected office source strip */}
      <div className="along-stagger flex flex-wrap items-center gap-2" aria-label="已接入办公来源">
        {sources.map((source) => (
          <Link
            key={source.id}
            href={source.href}
            className={`along-control inline-flex h-8 max-w-full items-center gap-1.5 rounded-full border px-3 text-xs transition-colors ${
              source.connected
                ? 'border-brand/30 bg-(--along-selection)/55 font-medium text-foreground hover:bg-(--along-selection)'
                : 'border-dashed border-border/80 bg-surface/70 text-muted-foreground hover:border-brand/40 hover:text-foreground'
            }`}
          >
            {source.icon}
            <span className="truncate">{source.label}</span>
            {source.connected ? (
              <span className="max-w-[7rem] truncate text-[11px] text-brand-ink">
                · {source.detail}
              </span>
            ) : (
              <Plus className="size-3 text-muted-foreground/75" aria-hidden="true" />
            )}
          </Link>
        ))}
      </div>

      {proactiveError && (
        <ErrorNotice message={proactiveError}>
          <Button type="button" variant="glass" size="sm" onClick={() => void refreshDigest()}>
            重新读取简报
          </Button>
        </ErrorNotice>
      )}
      {standing.error ? (
        <ErrorNotice message={standingError(standing.error)}>
          <Button type="button" variant="glass" size="sm" onClick={standing.reload}>
            重新读取常事晚报
          </Button>
        </ErrorNotice>
      ) : null}

      {hasAnyDigest ? (
        <div className="along-stagger space-y-3">
          {/* Proactive office matters */}
          {matters.length > 0 && (
            <ul className="along-stagger overflow-hidden rounded-[20px] border border-separator/90 bg-surface shadow-2xs divide-y divide-separator/70">
              {matters.map((item) => {
                const availableAt = formatLocalTime(item.availableAt);
                return (
                  <li
                    key={item.id}
                    className="group px-4 py-3.5 transition-colors hover:bg-muted/25"
                  >
                    <div className="flex items-start justify-between gap-2.5">
                      <div className="flex min-w-0 items-start gap-2.5">
                        <span
                          className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-(--along-selection) text-brand-ink"
                          aria-hidden="true"
                        >
                          <Sparkles className="size-3.5" />
                        </span>
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Link
                              href={botHref(item.botId, item.conversationId)}
                              className="type-title-sm text-foreground hover:text-brand-ink hover:underline"
                            >
                              {item.title}
                            </Link>
                            <span className="rounded-full bg-(--along-selection)/75 px-2 py-0.5 text-[10px] font-medium text-brand-ink">
                              {matterStatusLabel[item.status]}
                            </span>
                          </div>
                          <p className="line-clamp-3 text-xs leading-5 whitespace-pre-wrap text-secondary-foreground">
                            {item.summary}
                          </p>
                          {item.waitingFor && (
                            <p className="text-[11px] text-muted-foreground">
                              等待：{item.waitingFor}
                            </p>
                          )}
                        </div>
                      </div>
                      {availableAt && (
                        <time
                          dateTime={item.availableAt}
                          className="shrink-0 text-[11px] tabular-nums text-muted-foreground"
                        >
                          {availableAt}
                        </time>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {/* Standing task evening brief drafts */}
          {standingItems.length > 0 && (
            <ul className="overflow-hidden rounded-[20px] border border-separator/90 bg-surface shadow-2xs divide-y divide-separator/70">
              {standingItems.map((item) => {
                const availableAt = formatLocalTime(item.availableAt);
                return (
                  <li
                    key={item.runId}
                    className="flex min-w-0 items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-muted/25"
                  >
                    <Link
                      href={standingHref(item.taskId, item.runId)}
                      className="flex min-w-0 items-center gap-2.5 text-foreground hover:text-brand-ink"
                    >
                      <span
                        className="grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-brand-ink"
                        aria-hidden="true"
                      >
                        <FileText className="size-3.5" />
                      </span>
                      <span className="truncate text-xs font-medium">{item.title}</span>
                      <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                        常事草稿
                      </span>
                    </Link>
                    {availableAt && (
                      <time
                        dateTime={item.availableAt}
                        className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums text-muted-foreground"
                      >
                        <Clock className="size-3" aria-hidden="true" />
                        {availableAt}
                      </time>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {/* Published daily news editions (inline quick access without requiring WeChat) */}
          {editions.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-separator/80 bg-muted/25 px-3.5 py-2.5">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-secondary-foreground">
                <Newspaper className="size-3.5 text-brand-ink" aria-hidden="true" />
                近期期次
              </span>
              <div className="flex flex-wrap gap-1.5">
                {editions.map((edition) => (
                  <Link
                    key={edition.id}
                    href={`/news/editions/${encodeURIComponent(edition.id)}`}
                    className="along-control inline-flex items-center gap-1 rounded-full border border-separator bg-surface px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-foreground hover:border-brand/40 hover:text-brand-ink"
                  >
                    {edition.local_date}
                    <ArrowUpRight className="size-3 opacity-70" aria-hidden="true" />
                  </Link>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : !proactiveError && !standing.error ? (
        /* Visual calm empty card */
        <div className="along-panel-switch rounded-[20px] border border-separator/85 bg-surface p-5 shadow-2xs">
          <div className="flex items-start gap-3.5">
            <span
              className="grid size-10 shrink-0 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink"
              aria-hidden="true"
            >
              <Sparkles className="size-5" strokeWidth={1.9} />
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <p className="type-title-sm text-foreground">
                {connectedCount > 0 ? '今日简报持续整理中' : '接入办公软件，自动生成今日简报'}
              </p>
              <p className="text-xs leading-5 text-muted-foreground">
                {connectedCount > 0
                  ? '飞书、邮箱与文档的新动态会自动汇总到这里。'
                  : '接入飞书、邮箱或腾讯文档后，这里会自动汇总每日动态与关键事项。'}
              </p>
              {connectedCount === 0 && (
                <div className="pt-1">
                  <Link
                    href="/connectors"
                    className="along-control inline-flex h-8 items-center gap-1.5 rounded-full bg-(--along-selection) px-3.5 text-xs font-medium text-brand-ink hover:bg-(--brand) hover:text-(--primary-foreground)"
                  >
                    接入飞书 / 邮箱 / 文档
                    <ArrowUpRight className="size-3.5" aria-hidden="true" />
                  </Link>
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
