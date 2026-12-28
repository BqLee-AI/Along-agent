'use client';

import { useState, type FormEvent } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import { useAppQuery } from '@/shared/http/query-client';
import { useCsrfMutation } from '@/shared/http/use-action';
import { EmptyState, ErrorNotice, PageHeading } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import {
  readEditions,
  readSubscription,
  readWechat,
  writeSubscription,
  type Subscription,
} from '../model/news-api';
import { EditionStatuses } from './edition-statuses';

const topicChoices = [
  '时事',
  '财经',
  '科技',
  '人工智能',
  '商业',
  '教育',
  '健康',
  '文化',
  '体育',
  '娱乐',
  '环境',
  '国际',
];
const maxTopics = 12;
const popularCities = ['北京', '上海', '广州', '深圳', '杭州', '成都'];
const cities = [
  ...popularCities,
  '天津',
  '重庆',
  '南京',
  '苏州',
  '宁波',
  '无锡',
  '合肥',
  '福州',
  '厦门',
  '南昌',
  '济南',
  '青岛',
  '郑州',
  '武汉',
  '长沙',
  '西安',
  '太原',
  '石家庄',
  '昆明',
  '贵阳',
  '南宁',
  '海口',
  '珠海',
  '东莞',
  '佛山',
  '沈阳',
  '大连',
  '长春',
  '哈尔滨',
  '呼和浩特',
  '兰州',
  '西宁',
  '银川',
  '乌鲁木齐',
  '拉萨',
  '香港',
  '澳门',
  '台北',
];
const linkClass =
  'inline-flex min-h-11 items-center text-brand-ink underline focus-visible:outline-2 focus-visible:outline-ring';

const errMsg = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

export function NewsScreen() {
  const settingsQuery = useAppQuery({
    queryKey: ['news', 'settings'],
    queryFn: async ({ signal }) => {
      const [subscription, binding] = await Promise.all([
        readSubscription(signal),
        readWechat(signal),
      ]);
      return { subscription, bindingId: binding.binding_id };
    },
  });
  const editionsQuery = useAppQuery({
    queryKey: ['news', 'editions'],
    queryFn: ({ signal }) => readEditions(signal).then(({ items }) => items),
  });

  const settings = settingsQuery.data;
  const settingsError = settingsQuery.isError
    ? errMsg(settingsQuery.error, '无法读取订阅设置。')
    : '';
  const editions = editionsQuery.data;
  const editionsError = editionsQuery.isError
    ? errMsg(editionsQuery.error, '无法读取历史简报。')
    : '';

  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl space-y-6 [overflow-wrap:anywhere]">
      <PageHeading
        title="每日简报"
        description="按关注主题和地区生成新闻简报，推送到绑定的微信。"
      />
      <section
        aria-labelledby="news-preferences"
        className="space-y-4 rounded-lg border border-separator p-4 sm:p-5"
      >
        <h2 id="news-preferences" className="text-base font-semibold">
          订阅设置
        </h2>
        {settings ? (
          <SubscriptionForm initial={settings.subscription} currentBinding={settings.bindingId} />
        ) : null}
        {settingsError ? (
          <ErrorNotice message={settingsError}>
            <Button
              type="button"
              variant="glass"
              color="default"
              onClick={() => void settingsQuery.refetch()}
            >
              重新读取设置
            </Button>
          </ErrorNotice>
        ) : null}
        {!settings && !settingsError ? (
          <p role="status" className="text-sm text-muted-foreground">
            正在读取订阅设置…
          </p>
        ) : null}
      </section>
      <section aria-labelledby="news-history" className="space-y-3">
        <h2 id="news-history" className="text-base font-semibold">
          历史简报
        </h2>
        {editionsError ? (
          <ErrorNotice message={editionsError}>
            <Button
              type="button"
              variant="glass"
              color="default"
              onClick={() => void editionsQuery.refetch()}
            >
              重新读取历史
            </Button>
          </ErrorNotice>
        ) : null}
        {!editions && !editionsError ? (
          <p role="status" className="text-sm text-muted-foreground">
            正在读取历史简报…
          </p>
        ) : null}
        {editions?.length === 0 ? (
          <EmptyState title="还没有简报" description="生成后的简报会在这里按日期列出。" />
        ) : null}
        {editions?.length ? (
          <ul className="divide-y divide-separator rounded-lg border border-separator px-4">
            {editions.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-x-4 py-1"
              >
                <WorkspaceLink href={`/news/editions/${item.id}`} className={linkClass}>
                  <time dateTime={item.local_date}>{item.local_date}</time>
                  <span className="sr-only">新闻简报</span>
                </WorkspaceLink>
                <EditionStatuses edition={item} />
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  );
}

function SubscriptionForm({
  initial,
  currentBinding,
}: {
  initial: Subscription;
  currentBinding: string | null;
}) {
  const [topics, setTopics] = useState(initial.topics);
  const [region, setRegion] = useState(initial.region);
  const [draftTopic, setDraftTopic] = useState('');
  const [enabled, setEnabled] = useState(initial.enabled);
  const [timezone, setTimezone] = useState(initial.timezone_id);
  const [saved, setSaved] = useState(false);

  const mutation = useCsrfMutation({
    missingSessionMessage: '请重新登录 Along。',
    formatError: (err, fallback) => errMsg(err, fallback ?? '无法保存订阅设置。'),
  });

  const topic = draftTopic.trim();
  const availableTopics = [...new Set([...topicChoices, ...initial.topics, ...topics])];
  const selectedTopics = topic && !topics.includes(topic) ? [...topics, topic] : topics;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.busy) return;
    mutation.setError(null);
    setSaved(false);
    if (enabled && !currentBinding) return mutation.setError('请先绑定微信。');
    if (enabled && !timezone) return mutation.setError('请先设置账户时区。');
    const selectedRegion = region?.trim() || null;
    if (selectedTopics.length > maxTopics)
      return mutation.setError(`最多可选择 ${maxTopics} 个主题。`);
    if (enabled && !selectedTopics.length && !selectedRegion)
      return mutation.setError('请至少选择一个关注主题或地区。');

    void mutation.mutate(
      async (csrf, signal) => {
        const result = await writeSubscription(
          { topics: selectedTopics, region: selectedRegion, enabled, binding_id: currentBinding },
          csrf,
          signal,
        );
        if (signal.aborted) return;
        setTopics(result.topics);
        setDraftTopic('');
        setRegion(result.region);
        setEnabled(result.enabled);
        setTimezone(result.timezone_id);
        setSaved(true);
      },
      { fallbackError: '无法保存订阅设置。' },
    );
  }

  return (
    <form onSubmit={submit}>
      <fieldset disabled={mutation.busy} className="space-y-5">
        <fieldset className="min-w-0">
          <legend className="text-sm font-medium">
            关注主题{' '}
            <span className="ml-1 font-normal text-muted-foreground">
              {topics.length}/{maxTopics}
            </span>
          </legend>
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {availableTopics.map((item, index) => {
              const checked = topics.includes(item);
              const id = `news-topic-${index}`;
              return (
                <label
                  key={item}
                  htmlFor={id}
                  className={`flex min-h-11 min-w-0 items-center gap-2 rounded-control border px-3 text-sm ${
                    checked
                      ? 'border-brand/30 bg-(--along-selection)'
                      : 'border-separator hover:bg-muted'
                  }`}
                >
                  <Checkbox
                    id={id}
                    checked={checked}
                    disabled={mutation.busy || (!checked && topics.length >= maxTopics)}
                    onCheckedChange={(next) => {
                      setTopics((prev) =>
                        next ? [...prev, item] : prev.filter((x) => x !== item),
                      );
                      setSaved(false);
                    }}
                  />
                  <span className="min-w-0 wrap-anywhere">{item}</span>
                </label>
              );
            })}
          </div>
          <label htmlFor="news-custom-topic" className="mt-3 block text-sm font-medium">
            自定义主题
          </label>
          <div className="mt-1 flex gap-2">
            <input
              id="news-custom-topic"
              className="min-w-0 flex-1 rounded-control border border-separator px-3"
              maxLength={80}
              value={draftTopic}
              onChange={(event) => {
                setDraftTopic(event.target.value);
                setSaved(false);
              }}
            />
            <Button
              type="button"
              variant="glass"
              disabled={!topic || selectedTopics.length > maxTopics}
              onClick={() => {
                setTopics(selectedTopics);
                setDraftTopic('');
              }}
            >
              添加主题
            </Button>
          </div>
        </fieldset>
        <RegionPicker
          region={region}
          disabled={mutation.busy}
          onChange={(value) => {
            setRegion(value);
            setSaved(false);
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-x-4 rounded-control border border-separator px-3 py-1 text-sm">
          <p className="flex flex-wrap items-center gap-x-2">
            <span className="font-medium">微信推送</span>
            <span className="text-muted-foreground">{currentBinding ? '已绑定' : '未绑定'}</span>
          </p>
          <WorkspaceLink href="/channels" className={`${linkClass} text-sm`}>
            {currentBinding ? '管理绑定' : '绑定微信'}
          </WorkspaceLink>
        </div>
        <dl className="space-y-2 text-sm">
          <div className="flex flex-wrap gap-x-2">
            <dt className="font-medium">每日触发</dt>
            <dd>08:00（账户当地时间）</dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="font-medium">账户时区</dt>
            <dd>{timezone ?? '未设置'}</dd>
          </div>
        </dl>
        {!timezone ? (
          <WorkspaceLink href="/account" className={`${linkClass} text-sm`}>
            设置账户时区
          </WorkspaceLink>
        ) : null}
        <label
          htmlFor="news-enabled"
          className="flex min-h-11 items-center justify-between gap-4 border-t border-separator pt-2 text-sm font-medium"
        >
          每日订阅
          <Switch
            id="news-enabled"
            color="success"
            checked={enabled}
            disabled={mutation.busy}
            onCheckedChange={(value) => {
              setEnabled(value);
              setSaved(false);
            }}
          />
        </label>
        {mutation.error ? <ErrorNotice message={mutation.error} /> : null}
        <Button type="submit" color="primary" disabled={mutation.busy}>
          {mutation.busy ? '正在保存…' : '保存订阅'}
        </Button>
        <p role="status" className="text-sm text-secondary-foreground" hidden={!saved}>
          {saved ? '订阅设置已保存。' : ''}
        </p>
      </fieldset>
    </form>
  );
}

function RegionPicker({
  region,
  disabled,
  onChange,
}: {
  region: string | null;
  disabled: boolean;
  onChange: (region: string | null) => void;
}) {
  return (
    <div className="grid gap-2">
      <label htmlFor="news-region" className="text-sm font-medium">
        新闻地区 <span className="font-normal text-muted-foreground">（可选）</span>
      </label>
      <input
        id="news-region"
        list="news-city-options"
        className="min-h-11 rounded-control border border-separator px-3"
        placeholder="输入或选择地区"
        maxLength={80}
        disabled={disabled}
        value={region ?? ''}
        onChange={(event) => onChange(event.target.value || null)}
      />
      <datalist id="news-city-options">
        {cities.map((city) => (
          <option key={city} value={city} />
        ))}
      </datalist>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="热门城市">
        <span className="text-sm text-muted-foreground">热门城市</span>
        {popularCities.map((city) => (
          <Button
            key={city}
            type="button"
            variant="glass"
            color={region === city ? 'primary' : 'default'}
            aria-pressed={region === city}
            disabled={disabled}
            className="min-h-11"
            onClick={() => onChange(city)}
          >
            {city}
          </Button>
        ))}
      </div>
    </div>
  );
}
