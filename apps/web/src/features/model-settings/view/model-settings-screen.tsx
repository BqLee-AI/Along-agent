'use client';

import { useState } from 'react';
import {
  ArrowRight,
  Boxes,
  CheckCircle2,
  Cpu,
  Globe,
  KeyRound,
  LoaderCircle,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Skeleton } from '@lorelum/lumen-ui/components/skeleton';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import { ErrorNotice } from '@/shared/ui/page';
import { isConfigured, modelLabel, type Provider } from '../model/model-config';
import { availablePresets } from '../model/provider-presets';
import { useModelSettings } from '../viewmodel/use-model-settings';
import { ProviderDetail } from './provider-detail';
import { ProviderIcon } from './provider-icon';

function displayHost(rawUrl: string | null | undefined): string {
  if (!rawUrl) return '未设置服务地址';
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function providerStatus(provider: Provider): {
  label: string;
  tone: 'ok' | 'warn' | 'muted';
} {
  if (!isConfigured(provider)) return { label: '待配置', tone: 'warn' };
  if (!provider.enabled) return { label: '已停用', tone: 'muted' };
  return { label: '已就绪', tone: 'ok' };
}

function ProviderStatusPill({ provider }: { provider: Provider }) {
  const status = providerStatus(provider);
  const dot =
    status.tone === 'ok'
      ? 'bg-brand'
      : status.tone === 'warn'
        ? 'bg-amber-500'
        : 'bg-muted-foreground/45';
  const shell =
    status.tone === 'ok'
      ? 'bg-(--along-selection) text-brand-ink'
      : status.tone === 'warn'
        ? 'border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300'
        : 'border border-separator/80 bg-muted/60 text-muted-foreground';

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${shell}`}
    >
      <span className={`size-1.5 rounded-full ${dot}`} aria-hidden="true" />
      {status.label}
    </span>
  );
}

export default function ModelSettingsScreen() {
  const vm = useModelSettings();
  const [query, setQuery] = useState('');
  const [configOpen, setConfigOpen] = useState(false);
  const [addingPreset, setAddingPreset] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customHost, setCustomHost] = useState('');

  const presets = availablePresets(vm.providers, query);
  const hasProviders = vm.providers.length > 0;
  const globalDefaultProvider = vm.selection
    ? (vm.providers.find((item) => item.id === vm.selection?.provider_id) ?? null)
    : null;

  async function handleAddPreset(name: string, apiHost: string) {
    if (vm.working) return;
    setAddingPreset(name);
    const added = await vm.addProvider(name, apiHost);
    setAddingPreset(null);
    if (added) {
      setConfigOpen(true);
    }
  }

  async function handleAddCustom() {
    if (vm.working || !customName.trim()) return;
    const added = await vm.addProvider(customName.trim(), customHost.trim());
    if (added) {
      setCustomName('');
      setCustomHost('');
      setCustomOpen(false);
      setConfigOpen(true);
    }
  }

  function openProviderConfig(providerId: string) {
    if (vm.working) return;
    vm.select(providerId);
    setConfigOpen(true);
  }

  if (vm.load.kind === 'loading') {
    return (
      <div className="w-full min-w-0 max-w-3xl space-y-6 pb-4">
        <div className="space-y-1.5">
          <h1 tabIndex={-1} className="type-title-lg text-foreground focus:outline-none">
            模型
          </h1>
          <p className="text-sm text-muted-foreground">管理模型服务商与默认推理模型</p>
        </div>
        <div role="status" aria-label="正在读取模型服务" className="along-pulse space-y-4">
          <Skeleton animate={false} className="h-28 w-full rounded-[22px]" />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Skeleton animate={false} className="h-36 w-full rounded-2xl" />
            <Skeleton animate={false} className="h-36 w-full rounded-2xl" />
          </div>
        </div>
      </div>
    );
  }

  if (vm.load.kind === 'failed') {
    return (
      <div className="w-full min-w-0 max-w-3xl space-y-5 pb-4">
        <div className="space-y-1">
          <h1 tabIndex={-1} className="type-title-lg text-foreground focus:outline-none">
            模型
          </h1>
          <p className="text-sm text-muted-foreground">管理模型服务商与默认推理模型</p>
        </div>
        <ErrorNotice message={vm.load.message}>
          <Button type="button" variant="glass" color="default" onClick={() => void vm.reload()}>
            重试
          </Button>
        </ErrorNotice>
      </div>
    );
  }

  return (
    <div className="along-stagger w-full min-w-0 max-w-3xl space-y-6 pb-4 [overflow-wrap:anywhere]">
      {/* Page header with global default model indicator & custom provider CTA */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 tabIndex={-1} className="type-title-lg text-foreground focus:outline-none">
            模型
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            管理模型服务商的连接配置、可用模型与默认模型
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {globalDefaultProvider && vm.selection ? (
            <button
              type="button"
              onClick={() => openProviderConfig(globalDefaultProvider.id)}
              className="along-control inline-flex max-w-[16rem] cursor-pointer items-center gap-1.5 rounded-full border border-brand/25 bg-(--along-selection)/70 px-3 py-1.5 text-xs font-medium text-brand-ink hover:bg-(--along-selection)"
              title={`全局默认：${globalDefaultProvider.name} / ${vm.selection.model_id}`}
            >
              <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">默认 · {modelLabel(vm.selection.model_id)}</span>
            </button>
          ) : null}
          <button
            type="button"
            disabled={vm.working}
            onClick={() => setCustomOpen(true)}
            className="along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground shadow-2xs hover:border-brand/45 hover:bg-muted/40 disabled:opacity-50"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            自定义服务商
          </button>
        </div>
      </div>

      {/* Inline feedback when not inside a modal */}
      {!configOpen && !customOpen && vm.notice ? (
        <div aria-live="polite">
          {vm.notice.kind === 'failed' ? (
            <ErrorNotice message={vm.notice.message} />
          ) : (
            <p
              role="status"
              className="along-feedback inline-flex items-center gap-1.5 text-xs font-medium text-brand-ink"
            >
              <CheckCircle2 className="size-4" aria-hidden="true" />
              {vm.notice.message}
            </p>
          )}
        </div>
      ) : null}

      {/* Empty state hero banner when no provider has been added yet */}
      {!hasProviders ? (
        <section
          aria-label="开始接入模型"
          className="along-account-hero relative overflow-hidden rounded-[22px] border border-border/75 p-5 sm:p-6"
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 items-start gap-4">
              <span
                className="grid size-12 shrink-0 place-items-center rounded-2xl bg-brand text-primary-foreground shadow-xs"
                aria-hidden="true"
              >
                <Cpu className="size-6" strokeWidth={1.8} />
              </span>
              <div className="min-w-0 space-y-1.5">
                <h2 className="text-base font-semibold text-foreground">
                  接入你的第一个模型服务商
                </h2>
                <p className="text-xs leading-5 text-secondary-foreground">
                  从下方选择常用服务商，或接入任意 OpenAI 兼容端点，配置完成后即可开始对话。
                </p>
                <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] font-medium text-brand-ink">
                  <span className="rounded-full bg-surface/85 px-2.5 py-0.5 shadow-2xs">
                    1 选择服务商
                  </span>
                  <span className="text-muted-foreground" aria-hidden="true">
                    →
                  </span>
                  <span className="rounded-full bg-surface/85 px-2.5 py-0.5 shadow-2xs">
                    2 填入 API 密钥
                  </span>
                  <span className="text-muted-foreground" aria-hidden="true">
                    →
                  </span>
                  <span className="rounded-full bg-surface/85 px-2.5 py-0.5 shadow-2xs">
                    3 同步并设默认
                  </span>
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {/* Configured providers grid (spacious 2-column cards, no cramped sidebar) */}
      {hasProviders ? (
        <section aria-labelledby="configured-providers-heading" className="space-y-3">
          <div className="flex items-center justify-between gap-2 px-1">
            <h2
              id="configured-providers-heading"
              className="type-label-sm tracking-wide text-muted-foreground"
            >
              已接入服务商（{vm.providers.length}）
            </h2>
          </div>

          <div className="grid grid-cols-1 gap-3.5 @xl/workspace:grid-cols-2">
            {vm.providers.map((provider) => {
              const isGlobalDefault = vm.selection?.provider_id === provider.id;
              return (
                <article
                  key={provider.id}
                  className="along-card-interactive group relative flex min-w-0 flex-col justify-between gap-4 rounded-2xl border border-separator/90 bg-surface p-4.5"
                >
                  {/* Top row: Icon + Name + Status + Inline Switch */}
                  <div className="flex items-start justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => openProviderConfig(provider.id)}
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <ProviderIcon name={provider.name} />
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="type-title-sm truncate text-foreground">
                            {provider.name}
                          </h3>
                          <ProviderStatusPill provider={provider} />
                        </div>
                        <p className="truncate font-mono text-[11px] text-muted-foreground">
                          {displayHost(provider.apiHost)}
                        </p>
                      </div>
                    </button>

                    <div className="shrink-0 pt-0.5">
                      <Switch
                        color="success"
                        aria-label={`启用 ${provider.name}`}
                        checked={provider.enabled}
                        disabled={vm.working}
                        onCheckedChange={(checked) => void vm.setEnabled(checked, provider.id)}
                      />
                    </div>
                  </div>

                  {/* Middle metadata chips */}
                  <div className="flex flex-wrap items-center gap-2 text-xs text-secondary-foreground">
                    <span className="inline-flex items-center gap-1 rounded-full bg-muted/65 px-2.5 py-0.5 text-[11px]">
                      <Boxes className="size-3 text-muted-foreground" aria-hidden="true" />
                      {provider.models.length} 个模型
                    </span>
                    <span className="inline-flex items-center gap-1 rounded-full bg-muted/65 px-2.5 py-0.5 text-[11px]">
                      <KeyRound className="size-3 text-muted-foreground" aria-hidden="true" />
                      {provider.hasApiKey ? '已存密钥' : '未填密钥'}
                    </span>
                    {isGlobalDefault && vm.selection ? (
                      <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-(--along-selection) px-2.5 py-0.5 text-[11px] font-medium text-brand-ink">
                        <Sparkles className="size-3 shrink-0" aria-hidden="true" />
                        <span className="truncate">{modelLabel(vm.selection.model_id)}</span>
                      </span>
                    ) : null}
                  </div>

                  {/* Footer action bar */}
                  <div className="flex items-center justify-between gap-2 border-t border-separator/70 pt-3">
                    <button
                      type="button"
                      disabled={vm.working}
                      aria-label={`删除 ${provider.name}`}
                      onClick={() => {
                        if (
                          window.confirm(
                            `删除 ${provider.name}？依赖它的运行后续可能无法调用；已发送的数据和已接受的效果不能撤回。`,
                          )
                        ) {
                          void vm.deleteProvider(provider.id);
                        }
                      }}
                      className="along-control -ms-2 inline-flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      <span>删除</span>
                    </button>
                    <button
                      type="button"
                      disabled={vm.working}
                      onClick={() => openProviderConfig(provider.id)}
                      className="along-control inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-brand-ink hover:opacity-80 focus-visible:rounded focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                    >
                      <span>配置与模型</span>
                      <ArrowRight
                        className="size-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
                        aria-hidden="true"
                      />
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {/* Preset providers catalog grid */}
      <section aria-labelledby="preset-providers-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <h2
            id="preset-providers-heading"
            className="type-label-sm tracking-wide text-muted-foreground"
          >
            {hasProviders ? '添加更多常用服务商' : '常用模型服务商'}
          </h2>
          <div className="relative w-full sm:w-52">
            <Label htmlFor="provider-search" className="sr-only">
              搜索服务商
            </Label>
            <Search
              className="pointer-events-none absolute start-3 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              id="provider-search"
              variant="flat"
              placeholder="搜索服务商…"
              className="w-full rounded-full ps-8 text-xs"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        </div>

        {presets.length > 0 ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 @2xl/workspace:grid-cols-3">
            {presets.map((preset) => {
              const busyThis = addingPreset === preset.name;
              return (
                <button
                  key={preset.name}
                  type="button"
                  disabled={vm.working}
                  onClick={() => void handleAddPreset(preset.name, preset.apiHost)}
                  className="along-card-interactive group flex min-w-0 cursor-pointer items-center justify-between gap-3 rounded-2xl border border-separator/85 bg-surface p-3.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <ProviderIcon name={preset.name} />
                    <div className="min-w-0">
                      <p className="type-title-sm truncate text-foreground">{preset.name}</p>
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        {displayHost(preset.apiHost)}
                      </p>
                    </div>
                  </div>
                  <span
                    className="grid size-7 shrink-0 place-items-center rounded-full bg-muted/75 text-muted-foreground transition-colors group-hover:bg-(--along-selection) group-hover:text-brand-ink"
                    aria-hidden="true"
                  >
                    {busyThis ? (
                      <LoaderCircle className="along-spinner size-3.5" />
                    ) : (
                      <Plus className="size-3.5" />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="rounded-2xl border border-dashed border-separator bg-muted/20 px-5 py-6 text-center text-xs text-muted-foreground">
            {query.trim()
              ? '没有匹配的常用服务商，你可以点击右上角「自定义服务商」手动接入。'
              : '所有常用服务商均已接入，可点击右上角「自定义服务商」继续添加。'}
          </div>
        )}
      </section>

      {/* Spacious nested Panel Dialog for configuring a provider & its models */}
      <Dialog
        open={configOpen && vm.selected !== null}
        onOpenChange={(open) => {
          if (!open && !vm.working) setConfigOpen(false);
        }}
      >
        <Dialog.Content
          material="panel"
          data-testid="provider-config-dialog"
          initialFocus={false}
          showCloseButton={false}
          className="along-dialog-surface along-dialog-form max-h-[86dvh] w-[calc(100vw-2rem)] max-w-[660px]! flex-col gap-0 overflow-hidden! rounded-[24px] border border-border/85 p-0 shadow-2xl outline-none"
        >
          {vm.selected ? (
            <>
              <header className="flex shrink-0 items-center justify-between gap-4 border-b border-separator/80 bg-(--along-sidebar)/60 px-6 py-4.5">
                <div className="flex min-w-0 items-center gap-3.5">
                  <ProviderIcon name={vm.selected.name} />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Dialog.Title className="type-title-md truncate text-foreground">
                        {vm.selected.name}
                      </Dialog.Title>
                      <ProviderStatusPill provider={vm.selected} />
                    </div>
                    <Dialog.Description className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                      {displayHost(vm.selected.apiHost || vm.draft.apiHost)}
                    </Dialog.Description>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-3">
                  <Label className="flex items-center gap-2 text-xs font-medium whitespace-nowrap text-secondary-foreground">
                    <span>启用</span>
                    <Switch
                      color="success"
                      aria-label={`启用 ${vm.selected.name}`}
                      checked={vm.selected.enabled}
                      disabled={vm.working}
                      onCheckedChange={(checked) => void vm.setEnabled(checked)}
                    />
                  </Label>
                  <Dialog.Close
                    render={
                      <button
                        type="button"
                        aria-label={`关闭 ${vm.selected.name} 配置`}
                        className="along-control inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                      />
                    }
                  >
                    <X className="size-4" aria-hidden="true" />
                  </Dialog.Close>
                </div>
              </header>

              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
                <ProviderDetail key={vm.selected.id} provider={vm.selected} vm={vm} />
              </div>
            </>
          ) : null}
        </Dialog.Content>
      </Dialog>

      {/* Clean Panel Dialog for adding a custom provider */}
      <Dialog
        open={customOpen}
        onOpenChange={(open) => {
          if (!open && !vm.working) {
            setCustomOpen(false);
            setCustomName('');
            setCustomHost('');
          }
        }}
      >
        <Dialog.Content
          material="panel"
          data-testid="custom-provider-dialog"
          initialFocus={false}
          showCloseButton={false}
          className="along-dialog-surface along-dialog-form max-h-[86dvh] w-[calc(100vw-2rem)] max-w-[460px]! flex-col gap-0 overflow-hidden! rounded-[24px] border border-border/85 p-0 shadow-2xl outline-none"
        >
          <header className="flex shrink-0 items-center justify-between gap-4 border-b border-separator/80 bg-(--along-sidebar)/60 px-6 py-4.5">
            <div className="flex min-w-0 items-center gap-3.5">
              <span
                className="grid size-10 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand-ink"
                aria-hidden="true"
              >
                <Cpu className="size-5" strokeWidth={1.9} />
              </span>
              <div className="min-w-0">
                <Dialog.Title className="type-title-md text-foreground">
                  添加自定义服务商
                </Dialog.Title>
                <Dialog.Description className="mt-0.5 text-xs text-muted-foreground">
                  接入任意 OpenAI 兼容的模型接口
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close
              render={
                <button
                  type="button"
                  aria-label="关闭添加自定义服务商"
                  className="along-control inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                />
              }
            >
              <X className="size-4" aria-hidden="true" />
            </Dialog.Close>
          </header>

          <form
            className="space-y-4 px-6 py-5"
            onSubmit={(event) => {
              event.preventDefault();
              void handleAddCustom();
            }}
          >
            <div className="space-y-4 rounded-2xl border border-separator/80 bg-muted/20 p-4">
              <div className="space-y-1.5">
                <Label className="type-label-md text-foreground" htmlFor="custom-provider-name">
                  服务商名称
                </Label>
                <Input
                  id="custom-provider-name"
                  autoFocus
                  variant="flat"
                  placeholder="例如 本地 Ollama 或公司网关"
                  value={customName}
                  disabled={vm.working}
                  onChange={(event) => setCustomName(event.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <Label className="type-label-md text-foreground" htmlFor="custom-provider-host">
                  服务地址（可选）
                </Label>
                <div className="relative">
                  <Globe
                    className="pointer-events-none absolute start-3.5 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <Input
                    id="custom-provider-host"
                    type="url"
                    inputMode="url"
                    variant="flat"
                    placeholder="https://api.example.com/v1"
                    className="ps-10"
                    value={customHost}
                    disabled={vm.working}
                    onChange={(event) => setCustomHost(event.target.value)}
                  />
                </div>
              </div>
            </div>

            {vm.notice?.kind === 'failed' ? <ErrorNotice message={vm.notice.message} /> : null}

            <div className="flex items-center justify-end gap-2 border-t border-separator/75 pt-4">
              <button
                type="button"
                disabled={vm.working}
                onClick={() => {
                  setCustomOpen(false);
                  setCustomName('');
                  setCustomHost('');
                }}
                className="along-control inline-flex h-9 cursor-pointer items-center rounded-full px-4 text-sm font-medium text-secondary-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                取消
              </button>
              <Button
                type="submit"
                variant="solid"
                color="primary"
                className="along-account-cta rounded-full px-5"
                disabled={vm.working || !customName.trim()}
              >
                {vm.busy === 'adding' ? (
                  <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                ) : null}
                下一步配置
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog>
    </div>
  );
}
