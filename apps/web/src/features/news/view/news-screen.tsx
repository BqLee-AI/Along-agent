'use client';

import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import WorkspaceLink from '@/shell/view/workspace-link';
import { EmptyState, ErrorNotice, PageHeading } from '@/shared/ui/page';
import {
  readEditions,
  readNewsCsrf,
  readSubscription,
  readWechat,
  writeSubscription,
  type Edition,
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

export function NewsScreen() {
  const [settings, setSettings] = useState<{
    subscription: Subscription;
    bindingId: string | null;
  }>();
  const [settingsError, setSettingsError] = useState('');
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [editions, setEditions] = useState<Edition[]>();
  const [editionsError, setEditionsError] = useState('');
  const [editionsRevision, setEditionsRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([readSubscription(controller.signal), readWechat(controller.signal)]).then(
      ([subscription, binding]) => {
        if (!controller.signal.aborted)
          setSettings({ subscription, bindingId: binding.binding_id });
      },
      (failure) => {
        if (!controller.signal.aborted)
          setSettingsError(failure instanceof Error ? failure.message : '无法读取订阅设置。');
      },
    );
    return () => controller.abort();
  }, [settingsRevision]);

  useEffect(() => {
    const controller = new AbortController();
    void readEditions(controller.signal).then(
      ({ items }) => {
        if (!controller.signal.aborted) setEditions(items);
      },
      (failure) => {
        if (!controller.signal.aborted)
          setEditionsError(failure instanceof Error ? failure.message : '无法读取历史简报。');
      },
    );
    return () => controller.abort();
  }, [editionsRevision]);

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
              onClick={() => {
                setSettingsError('');
                setSettingsRevision((value) => value + 1);
              }}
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
              onClick={() => {
                setEditionsError('');
                setEditionsRevision((value) => value + 1);
              }}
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
  const topic = draftTopic.trim();
  const availableTopics = [...new Set([...topicChoices, ...initial.topics, ...topics])];
  const selectedTopics = topic && !topics.includes(topic) ? [...topics, topic] : topics;
  const [enabled, setEnabled] = useState(initial.enabled);
  const [timezone, setTimezone] = useState(initial.timezone_id);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    setError('');
    setSaved(false);
    if (enabled && !currentBinding) {
      setError('请先绑定微信。');
      return;
    }
    if (enabled && !timezone) {
      setError('请先设置账户时区。');
      return;
    }
    const selectedRegion = region?.trim() || null;
    if (selectedTopics.length > maxTopics) {
      setError(`最多可选择 ${maxTopics} 个主题。`);
      return;
    }
    if (enabled && !selectedTopics.length && !selectedRegion) {
      setError('请至少选择一个关注主题或地区。');
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setSaving(true);
    try {
      const csrf = await readNewsCsrf(signal);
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
    } catch (failure) {
      if (!signal.aborted)
        setError(failure instanceof Error ? failure.message : '无法保存订阅设置。');
    } finally {
      request.current = null;
      if (!signal.aborted) setSaving(false);
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <fieldset disabled={saving} className="space-y-5">
        <fieldset className="min-w-0">
          <legend className="text-sm font-medium">
            关注主题{' '}
            <span className="ml-1 font-normal text-muted-foreground">
              {topics.length}/{maxTopics}
            </span>
          </legend>
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {availableTopics.map((topic, index) => {
              const checked = topics.includes(topic);
              const id = `news-topic-${index}`;
              return (
                <label
                  key={topic}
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
                    disabled={saving || (!checked && topics.length >= maxTopics)}
                    onCheckedChange={(next) => {
                      setTopics((previous) =>
                        next ? [...previous, topic] : previous.filter((item) => item !== topic),
                      );
                      setSaved(false);
                    }}
                  />
                  <span className="min-w-0 wrap-anywhere">{topic}</span>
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
          disabled={saving}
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
            disabled={saving}
            onCheckedChange={(value) => {
              setEnabled(value);
              setSaved(false);
            }}
          />
        </label>
        {error ? <ErrorNotice message={error} /> : null}
        <Button type="submit" color="primary" disabled={saving}>
          {saving ? '正在保存…' : '保存订阅'}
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
