'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Boxes,
  CheckCircle2,
  ChevronDown,
  Eye,
  EyeOff,
  FlaskConical,
  Globe,
  KeyRound,
  Link2,
  LoaderCircle,
  MoreHorizontal,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { motion } from 'motion/react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dropdown } from '@lorelum/lumen-ui/components/dropdown';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Toast, useToastManager } from '@lorelum/lumen-ui/components/toast';
import { instant, useReducedContentMotion } from '@/shared/ui/content-motion';
import { ErrorNotice } from '@/shared/ui/page';
import {
  canSetDefault,
  describeModelTest,
  groupModels,
  isConfigured,
  modelLabel,
  type Provider,
} from '../model/model-config';
import type { useModelSettings } from '../viewmodel/use-model-settings';
import { ModelPanel } from './model-panel';

type Vm = ReturnType<typeof useModelSettings>;
type ProviderTab = 'connection' | 'models';

function FieldError({ id, message }: { id: string; message?: string }) {
  return message ? (
    <p id={id} className="text-xs leading-5 font-medium text-destructive">
      {message}
    </p>
  ) : null;
}

function ModelListSection({ provider, vm }: { provider: Provider; vm: Vm }) {
  const [panel, setPanel] = useState<{ modelId: string | null } | null>(null);
  const modelId = panel?.modelId ?? null;
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const groups = groupModels(provider);
  const configured = isConfigured(provider);
  const defaultOptions = provider.models.map((model) => ({ value: model, label: model }));

  return (
    <div className="space-y-4">
      {/* Default model & quick actions bar */}
      <div className="space-y-3 rounded-2xl border border-separator/80 bg-muted/25 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label
            className="type-label-md flex items-center gap-1.5 text-foreground"
            htmlFor="default-model"
          >
            <Sparkles className="size-3.5 text-brand-ink" aria-hidden="true" />
            默认模型
          </Label>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={vm.working || !configured}
              onClick={() => void vm.syncModels()}
              className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3 text-xs font-medium text-foreground shadow-2xs hover:border-brand/40 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw
                className={`size-3.5 ${vm.busy === 'syncing' ? 'along-spinner' : ''}`}
                aria-hidden="true"
              />
              同步模型
            </button>
            <button
              type="button"
              aria-haspopup="dialog"
              disabled={vm.working}
              onClick={() => setPanel({ modelId: null })}
              className="along-control inline-flex h-8 cursor-pointer items-center gap-1 rounded-full px-3 text-xs font-medium text-brand-ink hover:bg-(--along-selection)/75 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              手动添加
            </button>
          </div>
        </div>

        <Select
          items={[{ value: '', label: '未设置默认模型' }, ...defaultOptions]}
          value={provider.defaultModelId ?? ''}
          disabled={vm.working || !canSetDefault(provider, null)}
          onValueChange={(value) => void vm.setDefault(value || null)}
        >
          <Select.Trigger id="default-model" className="w-full max-w-full" variant="flat">
            <Select.Value />
          </Select.Trigger>
          <Select.Content className="!bg-popover">
            <Select.Item value="">未设置默认模型</Select.Item>
            {defaultOptions.map((option) => (
              <Select.Item key={option.value} value={option.value}>
                {option.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select>
      </div>

      {/* Model groups or focused empty state */}
      {groups.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-separator bg-muted/20 px-6 py-8 text-center">
          <span
            className="grid size-11 place-items-center rounded-2xl bg-(--along-selection)/70 text-brand-ink"
            aria-hidden="true"
          >
            <Boxes className="size-5" />
          </span>
          <div className="max-w-xs space-y-1">
            <p className="type-title-sm text-foreground">还没有可用模型</p>
            <p className="text-xs leading-5 text-muted-foreground">
              {configured
                ? '可从服务商自动同步模型列表，或手动添加指定模型 ID。'
                : '请先在「连接配置」中保存服务地址，再同步或添加模型。'}
            </p>
          </div>
          {configured ? (
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <Button
                type="button"
                color="primary"
                className="along-account-cta rounded-full"
                disabled={vm.working}
                onClick={() => void vm.syncModels()}
              >
                <RefreshCw
                  className={`size-4 ${vm.busy === 'syncing' ? 'along-spinner' : ''}`}
                  aria-hidden="true"
                />
                同步模型
              </Button>
              <button
                type="button"
                disabled={vm.working}
                onClick={() => setPanel({ modelId: null })}
                className="along-control inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-4 text-sm font-medium text-foreground hover:border-brand/40 disabled:opacity-50"
              >
                <Plus className="size-4" aria-hidden="true" />
                手动添加
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="divide-y divide-separator/75 overflow-hidden rounded-2xl border border-separator/85 bg-surface">
          {groups.map(({ group, models }) => {
            const folded = closed[group] === true;
            return (
              <div key={group}>
                <button
                  type="button"
                  aria-expanded={!folded}
                  className="along-control flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 bg-muted/35 px-4 text-left text-xs font-medium text-secondary-foreground hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  onClick={() => setClosed((all) => ({ ...all, [group]: !folded }))}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ChevronDown
                      className={`size-3.5 shrink-0 transition-transform duration-150 ${folded ? '-rotate-90' : ''}`}
                      aria-hidden="true"
                    />
                    <span className="truncate">{group}</span>
                  </span>
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                    {models.length}
                  </span>
                </button>
                {folded ? null : (
                  <ul className="divide-y divide-separator/60">
                    {models.map((id) => (
                      <li
                        key={id}
                        className="flex min-h-12 min-w-0 items-center justify-between gap-2 px-4 py-1.5 hover:bg-muted/25"
                      >
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                          <span
                            className="type-label-md min-w-0 wrap-anywhere text-foreground"
                            title={id}
                          >
                            {modelLabel(id)}
                          </span>
                          {id === provider.defaultModelId ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                              <span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
                              默认
                            </span>
                          ) : null}
                        </div>
                        <Dropdown>
                          <Dropdown.Trigger
                            render={
                              <button
                                type="button"
                                className="along-control inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                              />
                            }
                            disabled={vm.working}
                            aria-label={`模型操作：${id}`}
                          >
                            {vm.modelTests[id]?.kind === 'testing' ? (
                              <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                            ) : (
                              <MoreHorizontal className="size-4" aria-hidden="true" />
                            )}
                          </Dropdown.Trigger>
                          <Dropdown.Content
                            align="end"
                            material="panel"
                            aria-label={`模型操作：${id}`}
                          >
                            <Dropdown.Item
                              className="max-lg:min-h-11"
                              onClick={() => setPanel({ modelId: id })}
                            >
                              <Settings2 className="size-4" aria-hidden="true" />
                              模型设置
                            </Dropdown.Item>
                            <Dropdown.Item
                              className="max-lg:min-h-11"
                              onClick={() => void vm.runModelTest(id)}
                            >
                              <FlaskConical className="size-4" aria-hidden="true" />
                              检测模型
                            </Dropdown.Item>
                            <Dropdown.Separator />
                            <Dropdown.Item
                              color="danger"
                              className="max-lg:min-h-11"
                              onClick={() => {
                                if (window.confirm(`移除模型 ${id}？`)) void vm.removeModel(id);
                              }}
                            >
                              <Trash2 className="size-4" aria-hidden="true" />
                              移除模型
                            </Dropdown.Item>
                          </Dropdown.Content>
                        </Dropdown>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}

      {panel ? (
        <ModelPanel
          key={modelId ?? 'new'}
          provider={provider}
          modelId={modelId}
          working={vm.working}
          error={vm.notice?.kind === 'failed' ? vm.notice.message : null}
          tests={
            modelId === null
              ? null
              : {
                  model: vm.modelTests[modelId],
                  runModel: () => void vm.runModelTest(modelId),
                }
          }
          onSave={modelId === null ? vm.addModel : vm.updateModel}
          onClose={() => setPanel(null)}
        />
      ) : null}
    </div>
  );
}

export function ProviderDetail(props: { provider: Provider; vm: Vm }) {
  return (
    <Toast.Provider placement="top-end" timeout={10000} variant="solid">
      <ProviderDetailContent {...props} />
    </Toast.Provider>
  );
}

function ProviderDetailContent({ provider, vm }: { provider: Provider; vm: Vm }) {
  const [tab, setTab] = useState<ProviderTab>('connection');
  const [showKey, setShowKey] = useState(false);
  const reduced = useReducedContentMotion();
  const configured = isConfigured(provider);
  const toast = useToastManager();
  const previous = useRef({
    connection: vm.connectionTest,
    realtime: vm.realtimeTest,
    models: vm.modelTests,
  });

  useEffect(() => {
    const before = previous.current;
    if (before.connection !== vm.connectionTest) {
      const test = vm.connectionTest;
      if (test.kind === 'ok') {
        toast.add({
          type: 'success',
          title: '服务商接口已响应',
          description: `${test.result.latency_ms} ms · 不代表模型可用`,
        });
      } else if (test.kind === 'failed') {
        toast.add({
          type: 'error',
          title: '服务商检测失败',
          description: test.message,
          timeout: 10000,
        });
      }
    }
    if (before.realtime !== vm.realtimeTest) {
      const test = vm.realtimeTest;
      if (test.kind === 'ok') {
        const protocolLabel =
          test.result.protocol === 'gemini_live_ws' ? 'Gemini Live WS' : 'OpenAI Realtime WS';
        toast.add({
          type: 'success',
          title: '实时连接握手通过',
          description: `${protocolLabel} · ${test.result.latency_ms} ms`,
        });
      } else if (test.kind === 'failed') {
        toast.add({
          type: 'error',
          title: '实时连接检测失败',
          description: test.message,
          timeout: 10000,
        });
      }
    }
    for (const [id, test] of Object.entries(vm.modelTests)) {
      if (before.models[id] === test) continue;
      if (test.kind === 'ok') {
        const complete =
          test.result.text_stream.status === 'passed' &&
          test.result.tool_round_trip.status === 'passed' &&
          test.result.usage.status === 'passed';
        toast.add({
          type: complete ? 'success' : 'warning',
          title: `${id} 检测${complete ? '通过' : '未全部通过'}`,
          description: describeModelTest(test.result).join(' · '),
        });
      } else if (test.kind === 'failed') {
        toast.add({
          type: 'error',
          title: `${id} 检测失败`,
          description: test.message,
          timeout: 10000,
        });
      }
    }
    previous.current = {
      connection: vm.connectionTest,
      realtime: vm.realtimeTest,
      models: vm.modelTests,
    };
  }, [toast, vm.connectionTest, vm.realtimeTest, vm.modelTests]);

  const tabs: ReadonlyArray<{ id: ProviderTab; label: string; icon: typeof Link2 }> = [
    { id: 'connection', label: '连接配置', icon: Link2 },
    { id: 'models', label: `模型管理（${provider.models.length}）`, icon: Boxes },
  ];

  return (
    <div className="min-w-0 space-y-5" aria-busy={vm.working}>
      {/* Segmented tabs cleanly separate connection settings from model catalog */}
      <div
        role="tablist"
        aria-label="服务商设置分区"
        className="grid grid-cols-2 gap-1 rounded-full border border-separator bg-muted/65 p-1"
      >
        {tabs.map((item) => {
          const active = tab === item.id;
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(item.id)}
              className={`relative flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-full px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring ${
                active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {active ? (
                <motion.span
                  layoutId="along-provider-tab-pill"
                  transition={reduced ? instant : { type: 'spring', stiffness: 460, damping: 34 }}
                  className="absolute inset-0 rounded-full border border-border/70 bg-surface shadow-xs"
                  aria-hidden="true"
                />
              ) : null}
              <Icon className="relative z-10 size-4 shrink-0" aria-hidden="true" />
              <span className="relative z-10">{item.label}</span>
            </button>
          );
        })}
      </div>

      {tab === 'connection' ? (
        <div key="connection" className="along-panel-switch space-y-4">
          <form
            className="space-y-4 rounded-2xl border border-separator/80 bg-muted/20 p-5"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void vm.save();
            }}
          >
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label className="type-label-md text-foreground" htmlFor="provider-api-key">
                  API 密钥
                </Label>
                {provider.hasApiKey ? (
                  <button
                    type="button"
                    disabled={vm.working}
                    onClick={() => {
                      if (
                        window.confirm('清除密钥会使使用旧密钥的运行无法继续调用模型。确定清除？')
                      )
                        void vm.clearKey();
                    }}
                    className="along-control inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                  >
                    {vm.busy === 'clearing' ? (
                      <LoaderCircle className="along-spinner size-3" aria-hidden="true" />
                    ) : null}
                    清除已存密钥
                  </button>
                ) : null}
              </div>
              <div className="relative isolate">
                <span
                  className="pointer-events-none absolute start-3.5 top-1/2 z-10 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                >
                  <KeyRound className="size-4" />
                </span>
                <Input
                  id="provider-api-key"
                  className="ps-10 pe-11"
                  type={showKey ? 'text' : 'password'}
                  name="model-service-key"
                  autoComplete="off"
                  data-1p-ignore
                  data-lpignore="true"
                  data-form-type="other"
                  spellCheck={false}
                  value={vm.draft.apiKey}
                  readOnly={vm.working}
                  placeholder={provider.hasApiKey ? '已保存密钥（留空沿用当前密钥）' : 'sk-…'}
                  aria-invalid={Boolean(vm.errors.apiKey)}
                  aria-describedby={vm.errors.apiKey ? 'provider-api-key-error' : undefined}
                  variant="flat"
                  onChange={(event) => vm.edit('apiKey', event.target.value)}
                />
                <button
                  type="button"
                  aria-label={showKey ? '隐藏 API 密钥' : '显示 API 密钥'}
                  aria-pressed={showKey}
                  onClick={() => setShowKey((visible) => !visible)}
                  className="along-control absolute end-1.5 top-1/2 z-10 inline-flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {showKey ? (
                    <EyeOff className="size-4" aria-hidden="true" />
                  ) : (
                    <Eye className="size-4" aria-hidden="true" />
                  )}
                </button>
              </div>
              <FieldError id="provider-api-key-error" message={vm.errors.apiKey} />
            </div>

            <div className="space-y-1.5">
              <Label className="type-label-md text-foreground" htmlFor="provider-api-host">
                服务地址（baseURL）
              </Label>
              <div className="relative isolate">
                <span
                  className="pointer-events-none absolute start-3.5 top-1/2 z-10 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                >
                  <Globe className="size-4" />
                </span>
                <Input
                  id="provider-api-host"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={vm.draft.apiHost}
                  readOnly={vm.working}
                  placeholder="https://api.example.com/v1"
                  aria-invalid={Boolean(vm.errors.apiHost)}
                  aria-describedby={
                    [
                      !configured && 'provider-api-host-help',
                      vm.errors.apiHost && 'provider-api-host-error',
                    ]
                      .filter(Boolean)
                      .join(' ') || undefined
                  }
                  variant="flat"
                  className="ps-10"
                  onChange={(event) => vm.edit('apiHost', event.target.value)}
                />
              </div>
              <FieldError id="provider-api-host-error" message={vm.errors.apiHost} />
              {!configured ? (
                <p id="provider-api-host-help" className="text-xs leading-5 text-muted-foreground">
                  保存服务地址后可同步模型；无需密钥的本地或兼容端点可将密钥留空。
                </p>
              ) : null}
            </div>

            <div className="space-y-3 border-t border-separator/75 pt-4">
              <div className="space-y-1">
                <Label
                  className="type-label-md flex items-center gap-1.5 text-foreground"
                  htmlFor="provider-realtime-protocol"
                >
                  <Radio className="size-3.5 text-brand-ink" aria-hidden="true" />
                  实时语音与看屏协议（Skydive）
                </Label>
                <p className="text-xs leading-5 text-muted-foreground">
                  供桌面伴侣实时指导（skydive_guide）复用当前加密密钥连接上游实时流，密钥仅在服务端使用。
                </p>
              </div>
              <Select
                items={[
                  { value: 'none', label: '不启用实时协议' },
                  { value: 'openai_realtime_ws', label: 'OpenAI Realtime WS' },
                  { value: 'gemini_live_ws', label: 'Gemini Live WS' },
                ]}
                value={vm.draft.realtimeProtocol}
                disabled={vm.working}
                onValueChange={(value) => {
                  if (
                    value === 'none' ||
                    value === 'openai_realtime_ws' ||
                    value === 'gemini_live_ws'
                  )
                    vm.edit('realtimeProtocol', value);
                }}
              >
                <Select.Trigger
                  id="provider-realtime-protocol"
                  className="w-full max-w-full"
                  variant="flat"
                >
                  <Select.Value />
                </Select.Trigger>
                <Select.Content className="!bg-popover">
                  <Select.Item value="none">不启用实时协议</Select.Item>
                  <Select.Item value="openai_realtime_ws">OpenAI Realtime WS</Select.Item>
                  <Select.Item value="gemini_live_ws">Gemini Live WS</Select.Item>
                </Select.Content>
              </Select>

              {vm.draft.realtimeProtocol !== 'none' ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label
                      className="type-label-md text-foreground"
                      htmlFor="provider-realtime-model"
                    >
                      实时模型 ID
                    </Label>
                    <Input
                      id="provider-realtime-model"
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      value={vm.draft.realtimeModel}
                      readOnly={vm.working}
                      placeholder={
                        vm.draft.realtimeProtocol === 'gemini_live_ws'
                          ? 'gemini-2.5-flash-native-audio-preview'
                          : 'gpt-realtime-mini'
                      }
                      variant="flat"
                      onChange={(event) => vm.edit('realtimeModel', event.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label
                      className="type-label-md text-foreground"
                      htmlFor="provider-realtime-ws-url"
                    >
                      独立实时 WS 地址（可选）
                    </Label>
                    <Input
                      id="provider-realtime-ws-url"
                      type="url"
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      value={vm.draft.realtimeWsUrl}
                      readOnly={vm.working}
                      placeholder="留空则由 baseURL 自动推导 wss:// 端点"
                      aria-invalid={Boolean(vm.errors.realtimeWsUrl)}
                      aria-describedby={
                        vm.errors.realtimeWsUrl ? 'provider-realtime-ws-url-error' : undefined
                      }
                      variant="flat"
                      onChange={(event) => vm.edit('realtimeWsUrl', event.target.value)}
                    />
                    <FieldError
                      id="provider-realtime-ws-url-error"
                      message={vm.errors.realtimeWsUrl}
                    />
                  </div>
                </div>
              ) : null}
            </div>

            {vm.notice ? (
              <div aria-live="polite">
                {vm.notice.kind === 'failed' ? (
                  <ErrorNotice message={`没有完成：${vm.notice.message}`} />
                ) : (
                  <p className="along-feedback inline-flex items-center gap-1.5 text-xs font-medium text-brand-ink">
                    <CheckCircle2 className="size-4" aria-hidden="true" />
                    {vm.notice.message}
                  </p>
                )}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/75 pt-4">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={vm.working}
                  onClick={() => void vm.runTest()}
                  className="along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground shadow-2xs hover:border-brand/40 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {vm.connectionTest.kind === 'testing' ? (
                    <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
                  ) : (
                    <Activity className="size-3.5 text-brand-ink" aria-hidden="true" />
                  )}
                  检测连接
                </button>
                {vm.draft.realtimeProtocol !== 'none' ? (
                  <button
                    type="button"
                    disabled={vm.working}
                    onClick={() => void vm.runRealtimeTest()}
                    className="along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground shadow-2xs hover:border-brand/40 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {vm.realtimeTest.kind === 'testing' ? (
                      <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
                    ) : (
                      <Radio className="size-3.5 text-brand-ink" aria-hidden="true" />
                    )}
                    检测实时连接
                  </button>
                ) : null}
                {vm.dirty ? (
                  <button
                    type="button"
                    disabled={vm.working}
                    onClick={vm.reset}
                    className="along-control inline-flex h-9 cursor-pointer items-center gap-1 rounded-full px-3 text-xs font-medium text-secondary-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    还原修改
                  </button>
                ) : null}
              </div>

              <Button
                type="submit"
                variant="solid"
                color="primary"
                className="along-account-cta rounded-full px-5"
                disabled={vm.working || !vm.dirty}
              >
                {vm.busy === 'saving' ? (
                  <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                ) : null}
                {vm.busy === 'saving' ? '正在保存…' : '保存配置'}
              </Button>
            </div>
          </form>
        </div>
      ) : (
        <div key="models" className="along-panel-switch space-y-4">
          {vm.notice ? (
            <div aria-live="polite">
              {vm.notice.kind === 'failed' ? (
                <ErrorNotice message={`没有完成：${vm.notice.message}`} />
              ) : (
                <p className="along-feedback inline-flex items-center gap-1.5 text-xs font-medium text-brand-ink">
                  <CheckCircle2 className="size-4" aria-hidden="true" />
                  {vm.notice.message}
                </p>
              )}
            </div>
          ) : null}
          <ModelListSection key={provider.id} provider={provider} vm={vm} />
        </div>
      )}
    </div>
  );
}
