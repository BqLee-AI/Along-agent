'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Activity,
  Boxes,
  ChevronDown,
  FlaskConical,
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
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dropdown } from '@lorelum/lumen-ui/components/dropdown';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Toast, useToastManager } from '@lorelum/lumen-ui/components/toast';
import type { ProviderView } from '@along/contracts';
import { ErrorNotice, StatusNotice } from '@/shared/ui/page';
import { SecretInput } from '@/shared/ui/secret-input';
import {
  canSetDefault,
  describeModelTest,
  groupModels,
  isConfigured,
  modelLabel,
  type ProviderDraft,
} from '../model/model-config';
import type { Notice, TestState, useModelSettings } from '../viewmodel/use-model-settings';
import { ModelPanel } from './model-panel';

type Vm = ReturnType<typeof useModelSettings>;
type ProviderTab = 'connection' | 'models';

const REALTIME_PROTOCOLS = [
  { value: 'none', label: '不启用实时协议' },
  { value: 'openai_realtime_ws', label: 'OpenAI Realtime WS' },
  { value: 'gemini_live_ws', label: 'Gemini Live WS' },
] as const;

const PILL_BTN =
  'along-control inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface text-xs font-medium text-foreground shadow-2xs hover:border-brand/40 disabled:cursor-not-allowed disabled:opacity-50';

function Field(p: {
  id: string;
  label: ReactNode;
  action?: ReactNode;
  error?: string;
  help?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label className="type-label-md text-foreground" htmlFor={p.id}>
          {p.label}
        </Label>
        {p.action}
      </div>
      {p.children}
      {p.error && (
        <p id={`${p.id}-error`} className="text-xs leading-5 font-medium text-destructive">
          {p.error}
        </p>
      )}
      {p.help && (
        <p id={`${p.id}-help`} className="text-xs leading-5 text-muted-foreground">
          {p.help}
        </p>
      )}
    </div>
  );
}

function FlatSelect(p: {
  id: string;
  items: ReadonlyArray<{ value: string; label: string }>;
  value: string;
  disabled: boolean;
  onValueChange: (value: string | null) => void;
}) {
  return (
    <Select
      items={[...p.items]}
      value={p.value}
      disabled={p.disabled}
      onValueChange={p.onValueChange}
    >
      <Select.Trigger id={p.id} className="w-full max-w-full" variant="flat">
        <Select.Value />
      </Select.Trigger>
      <Select.Content className="!bg-popover">
        {p.items.map((item) => (
          <Select.Item key={item.value} value={item.value}>
            {item.label}
          </Select.Item>
        ))}
      </Select.Content>
    </Select>
  );
}

function NoticeBar({ notice }: { notice: Notice }) {
  if (!notice) return null;
  return (
    <div aria-live="polite">
      {notice.kind === 'failed' ? (
        <ErrorNotice message={`没有完成：${notice.message}`} />
      ) : (
        <StatusNotice message={notice.message} />
      )}
    </div>
  );
}

function ProbeButton(p: {
  testing: boolean;
  disabled: boolean;
  icon: LucideIcon;
  label: string;
  onClick: () => void;
}) {
  const Icon = p.icon;
  return (
    <button
      type="button"
      disabled={p.disabled}
      onClick={p.onClick}
      className={`${PILL_BTN} h-9 px-3.5`}
    >
      {p.testing ? (
        <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
      ) : (
        <Icon className="size-3.5 text-brand-ink" aria-hidden="true" />
      )}
      {p.label}
    </button>
  );
}

function ModelListSection({ provider, vm }: { provider: ProviderView; vm: Vm }) {
  const [panel, setPanel] = useState<{ modelId: string | null } | null>(null);
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const modelId = panel?.modelId ?? null;
  const groups = groupModels(provider);
  const configured = isConfigured(provider);
  const defaultItems = [
    { value: '', label: '未设置默认模型' },
    ...provider.models.map((m) => ({ value: m, label: m })),
  ];

  return (
    <div className="space-y-4">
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
              className={`${PILL_BTN} h-8 px-3`}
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
        <FlatSelect
          id="default-model"
          items={defaultItems}
          value={provider.default_model_id ?? ''}
          disabled={vm.working || !canSetDefault(provider, null)}
          onValueChange={(value) => void vm.setDefault(value || null)}
        />
      </div>

      {groups.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-separator bg-muted/20 px-6 py-8 text-center">
          <p className="type-title-sm text-foreground">还没有可用模型</p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {configured
              ? '可点击上方「同步模型」自动获取，或点击「手动添加」输入模型 ID。'
              : '请先在「连接配置」中保存服务地址，再同步或添加模型。'}
          </p>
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
                {!folded && (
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
                          {id === provider.default_model_id && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                              <span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
                              默认
                            </span>
                          )}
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

      {panel && (
        <ModelPanel
          key={modelId ?? 'new'}
          provider={provider}
          modelId={modelId}
          working={vm.working}
          error={vm.notice?.kind === 'failed' ? vm.notice.message : null}
          tests={
            modelId === null
              ? null
              : { model: vm.modelTests[modelId], runModel: () => void vm.runModelTest(modelId) }
          }
          onSave={modelId === null ? vm.addModel : vm.updateModel}
          onClose={() => setPanel(null)}
        />
      )}
    </div>
  );
}

function useTestResultToasts(vm: Vm) {
  const toast = useToastManager();
  const prev = useRef({
    connection: vm.connectionTest,
    realtime: vm.realtimeTest,
    models: vm.modelTests,
  });

  useEffect(() => {
    const before = prev.current;
    const notify = <T,>(
      old: TestState<T> | undefined,
      next: TestState<T>,
      ok: (res: T) => { type?: 'success' | 'warning'; title: string; description: string },
      failTitle: string,
    ) => {
      if (old === next) return;
      if (next.kind === 'ok') toast.add({ type: 'success', ...ok(next.result) });
      else if (next.kind === 'failed')
        toast.add({ type: 'error', title: failTitle, description: next.message, timeout: 10000 });
    };

    notify(
      before.connection,
      vm.connectionTest,
      (r) => ({ title: '服务商接口已响应', description: `${r.latency_ms} ms · 不代表模型可用` }),
      '服务商检测失败',
    );
    notify(
      before.realtime,
      vm.realtimeTest,
      (r) => ({
        title: '实时连接握手通过',
        description: `${r.protocol === 'gemini_live_ws' ? 'Gemini Live WS' : 'OpenAI Realtime WS'} · ${r.latency_ms} ms`,
      }),
      '实时连接检测失败',
    );
    for (const [id, test] of Object.entries(vm.modelTests)) {
      notify(
        before.models[id],
        test,
        (r) => {
          const passed =
            r.text_stream.status === 'passed' &&
            r.tool_round_trip.status === 'passed' &&
            r.usage.status === 'passed';
          return {
            type: passed ? 'success' : 'warning',
            title: `${id} 检测${passed ? '通过' : '未全部通过'}`,
            description: describeModelTest(r).join(' · '),
          };
        },
        `${id} 检测失败`,
      );
    }
    prev.current = {
      connection: vm.connectionTest,
      realtime: vm.realtimeTest,
      models: vm.modelTests,
    };
  }, [toast, vm.connectionTest, vm.realtimeTest, vm.modelTests]);
}

type ProviderDetailProps = { provider: ProviderView; draft: ProviderDraft; vm: Vm };

export function ProviderDetail(props: ProviderDetailProps) {
  return (
    <Toast.Provider placement="top-end" timeout={10000} variant="solid">
      <ProviderDetailContent {...props} />
    </Toast.Provider>
  );
}

function ProviderDetailContent({ provider, draft, vm }: ProviderDetailProps) {
  const [tab, setTab] = useState<ProviderTab>('connection');
  const configured = isConfigured(provider);
  useTestResultToasts(vm);

  const tabs: ReadonlyArray<{ id: ProviderTab; label: string; icon: LucideIcon }> = [
    { id: 'connection', label: '连接配置', icon: Link2 },
    { id: 'models', label: `模型管理（${provider.models.length}）`, icon: Boxes },
  ];
  const hostDescribedBy =
    [!configured && 'provider-api-host-help', vm.errors.apiHost && 'provider-api-host-error']
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <div className="min-w-0 space-y-5" aria-busy={vm.working}>
      <div
        role="tablist"
        aria-label="服务商设置分区"
        className="grid grid-cols-2 gap-1 rounded-full border border-separator bg-muted/65 p-1"
      >
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`flex min-h-9 cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring ${
              tab === id
                ? 'border-border/70 bg-surface text-foreground shadow-xs'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            }`}
          >
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {tab === 'connection' ? (
        <form
          className="space-y-4 rounded-2xl border border-separator/80 bg-muted/20 p-5"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void vm.save();
          }}
        >
          <Field
            id="provider-api-key"
            label="API 密钥"
            error={vm.errors.apiKey}
            action={
              provider.has_api_key && (
                <button
                  type="button"
                  disabled={vm.working}
                  onClick={() => {
                    if (window.confirm('清除密钥会使使用旧密钥的运行无法继续调用模型。确定清除？'))
                      void vm.clearKey();
                  }}
                  className="along-control inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                >
                  {vm.busy === 'clearing' && (
                    <LoaderCircle className="along-spinner size-3" aria-hidden="true" />
                  )}
                  清除已存密钥
                </button>
              )
            }
          >
            <SecretInput
              id="provider-api-key"
              name="model-service-key"
              autoComplete="off"
              data-1p-ignore
              data-lpignore="true"
              data-form-type="other"
              spellCheck={false}
              value={draft.apiKey}
              readOnly={vm.working}
              placeholder={provider.has_api_key ? '已保存密钥（留空沿用当前密钥）' : 'sk-…'}
              aria-invalid={Boolean(vm.errors.apiKey)}
              aria-describedby={vm.errors.apiKey ? 'provider-api-key-error' : undefined}
              variant="flat"
              showLabel="显示 API 密钥"
              hideLabel="隐藏 API 密钥"
              onValueChange={(value) => vm.edit('apiKey', value)}
            />
          </Field>

          <Field
            id="provider-api-host"
            label="服务地址（baseURL）"
            error={vm.errors.apiHost}
            help={
              !configured
                ? '保存服务地址后可同步模型；无需密钥的本地或兼容端点可将密钥留空。'
                : undefined
            }
          >
            <Input
              id="provider-api-host"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              variant="flat"
              value={draft.apiHost}
              readOnly={vm.working}
              placeholder="https://api.example.com/v1"
              aria-invalid={Boolean(vm.errors.apiHost)}
              aria-describedby={hostDescribedBy}
              onChange={(event) => vm.edit('apiHost', event.target.value)}
            />
          </Field>

          <div className="space-y-3 border-t border-separator/75 pt-4">
            <div className="space-y-1">
              <Label
                className="type-label-md flex items-center gap-1.5 text-foreground"
                htmlFor="provider-realtime-protocol"
              >
                <Radio className="size-3.5 text-brand-ink" aria-hidden="true" />
                实时连接协议
              </Label>
              <p className="text-xs leading-5 text-muted-foreground">
                仅检测实时 WebSocket 连接，不会开启语音或共享屏幕。密钥仅在服务端使用。
              </p>
            </div>
            <FlatSelect
              id="provider-realtime-protocol"
              items={REALTIME_PROTOCOLS}
              value={draft.realtimeProtocol}
              disabled={vm.working}
              onValueChange={(value) => {
                if (value && REALTIME_PROTOCOLS.some((item) => item.value === value))
                  vm.edit('realtimeProtocol', value);
              }}
            />
            {draft.realtimeProtocol !== 'none' && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field id="provider-realtime-model" label="实时模型 ID">
                  <Input
                    id="provider-realtime-model"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    variant="flat"
                    value={draft.realtimeModel}
                    readOnly={vm.working}
                    placeholder={
                      draft.realtimeProtocol === 'gemini_live_ws'
                        ? 'gemini-2.5-flash-native-audio-latest'
                        : 'gpt-realtime-mini'
                    }
                    onChange={(event) => vm.edit('realtimeModel', event.target.value)}
                  />
                </Field>
                <Field
                  id="provider-realtime-ws-url"
                  label="独立实时 WS 地址（可选）"
                  error={vm.errors.realtimeWsUrl}
                >
                  <Input
                    id="provider-realtime-ws-url"
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    variant="flat"
                    value={draft.realtimeWsUrl}
                    readOnly={vm.working}
                    placeholder="留空则由 baseURL 自动推导 wss:// 端点"
                    aria-invalid={Boolean(vm.errors.realtimeWsUrl)}
                    aria-describedby={
                      vm.errors.realtimeWsUrl ? 'provider-realtime-ws-url-error' : undefined
                    }
                    onChange={(event) => vm.edit('realtimeWsUrl', event.target.value)}
                  />
                </Field>
              </div>
            )}
          </div>

          <NoticeBar notice={vm.notice} />

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/75 pt-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <ProbeButton
                testing={vm.connectionTest.kind === 'testing'}
                disabled={vm.working}
                icon={Activity}
                label="检测连接"
                onClick={() => void vm.runTest()}
              />
              {draft.realtimeProtocol !== 'none' && (
                <ProbeButton
                  testing={vm.realtimeTest.kind === 'testing'}
                  disabled={vm.working}
                  icon={Radio}
                  label="检测实时连接"
                  onClick={() => void vm.runRealtimeTest()}
                />
              )}
              {vm.dirty && (
                <button
                  type="button"
                  disabled={vm.working}
                  onClick={vm.reset}
                  className="along-control inline-flex h-9 cursor-pointer items-center gap-1 rounded-full px-3 text-xs font-medium text-secondary-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
                >
                  <RotateCcw className="size-3.5" aria-hidden="true" />
                  还原修改
                </button>
              )}
            </div>
            <Button
              type="submit"
              variant="solid"
              color="primary"
              className="along-account-cta rounded-full px-5"
              disabled={vm.working || !vm.dirty}
            >
              {vm.busy === 'saving' && (
                <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
              )}
              {vm.busy === 'saving' ? '正在保存…' : '保存配置'}
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-4">
          <NoticeBar notice={vm.notice} />
          <ModelListSection key={provider.id} provider={provider} vm={vm} />
        </div>
      )}
    </div>
  );
}
