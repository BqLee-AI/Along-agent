'use client';

import { Fragment, useState, type ReactNode } from 'react';
import {
  ArrowRight,
  Boxes,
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
import type { ProviderView } from '@along/contracts';
import { ErrorNotice, PageHeading, StatusNotice } from '@/shared/ui/page';
import { isConfigured, modelLabel } from '../model/model-config';
import { availablePresets } from '../model/provider-presets';
import { useModelSettings } from '../viewmodel/use-model-settings';
import { ProviderDetail } from './provider-detail';
import { ProviderIcon } from './provider-icon';

const STATUS_STYLE = {
  ok: { label: '已就绪', dot: 'bg-brand', shell: 'bg-(--along-selection) text-brand-ink' },
  warn: {
    label: '待配置',
    dot: 'bg-amber-500',
    shell: 'border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  },
  muted: {
    label: '已停用',
    dot: 'bg-muted-foreground/45',
    shell: 'border border-separator/80 bg-muted/60 text-muted-foreground',
  },
} as const;

const ONBOARDING_STEPS = ['1 选择服务商', '2 填入 API 密钥', '3 同步并设默认'] as const;
const CHIP_CLS =
  'inline-flex items-center gap-1 rounded-full bg-muted/65 px-2.5 py-0.5 text-[11px]';

function displayHost(rawUrl: string | null | undefined): string {
  if (!rawUrl) return '未设置服务地址';
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function ProviderStatusPill({ provider }: { provider: ProviderView }) {
  const { label, dot, shell } =
    STATUS_STYLE[!isConfigured(provider) ? 'warn' : provider.enabled ? 'ok' : 'muted'];
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${shell}`}
    >
      <span className={`size-1.5 rounded-full ${dot}`} aria-hidden="true" />
      {label}
    </span>
  );
}

function ModalShell(p: {
  open: boolean;
  onClose: () => void;
  testId: string;
  maxWidth: string;
  icon?: ReactNode;
  title: string;
  badge?: ReactNode;
  description: string;
  descriptionMono?: boolean;
  headerActions?: ReactNode;
  closeLabel: string;
  children: ReactNode;
}) {
  return (
    <Dialog open={p.open} onOpenChange={(next) => !next && p.onClose()}>
      <Dialog.Content
        material="panel"
        data-testid={p.testId}
        initialFocus={false}
        showCloseButton={false}
        className={`along-dialog-surface along-dialog-form max-h-[86dvh] w-[calc(100vw-2rem)] ${p.maxWidth} flex-col gap-0 overflow-hidden! rounded-[24px] border border-border/85 p-0 shadow-2xl outline-none`}
      >
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-separator/80 bg-(--along-sidebar)/60 px-6 py-4.5">
          <div className="flex min-w-0 items-center gap-3.5">
            {p.icon}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Dialog.Title className="type-title-md truncate text-foreground">
                  {p.title}
                </Dialog.Title>
                {p.badge}
              </div>
              <Dialog.Description
                className={`mt-0.5 truncate text-xs text-muted-foreground ${p.descriptionMono ? 'font-mono' : ''}`}
              >
                {p.description}
              </Dialog.Description>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-3">
            {p.headerActions}
            <Dialog.Close
              render={
                <button
                  type="button"
                  aria-label={p.closeLabel}
                  className="along-control inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                />
              }
            >
              <X className="size-4" aria-hidden="true" />
            </Dialog.Close>
          </div>
        </header>
        {p.children}
      </Dialog.Content>
    </Dialog>
  );
}

function ProviderCard(p: {
  provider: ProviderView;
  defaultModelId: string | null;
  working: boolean;
  onOpen: () => void;
  onToggle: (checked: boolean) => void;
  onDelete: () => void;
}) {
  const { provider, defaultModelId, working } = p;
  return (
    <article className="along-card-interactive group relative flex min-w-0 flex-col justify-between gap-4 rounded-2xl border border-separator/90 bg-surface p-4.5">
      <div className="flex items-start justify-between gap-3">
        <button
          type="button"
          onClick={p.onOpen}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ProviderIcon name={provider.name} />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="type-title-sm truncate text-foreground">{provider.name}</h3>
              <ProviderStatusPill provider={provider} />
            </div>
            <p className="truncate font-mono text-[11px] text-muted-foreground">
              {displayHost(provider.base_url)}
            </p>
          </div>
        </button>
        <Switch
          color="success"
          aria-label={`启用 ${provider.name}`}
          checked={provider.enabled}
          disabled={working}
          onCheckedChange={p.onToggle}
        />
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs text-secondary-foreground">
        <span className={CHIP_CLS}>
          <Boxes className="size-3 text-muted-foreground" aria-hidden="true" />
          {provider.models.length} 个模型
        </span>
        <span className={CHIP_CLS}>
          <KeyRound className="size-3 text-muted-foreground" aria-hidden="true" />
          {provider.has_api_key ? '已存密钥' : '未填密钥'}
        </span>
        {defaultModelId && (
          <span className="inline-flex max-w-full items-center gap-1 rounded-full bg-(--along-selection) px-2.5 py-0.5 text-[11px] font-medium text-brand-ink">
            <Sparkles className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{modelLabel(defaultModelId)}</span>
          </span>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-separator/70 pt-3">
        <button
          type="button"
          disabled={working}
          aria-label={`删除 ${provider.name}`}
          onClick={() => {
            if (
              window.confirm(
                `删除 ${provider.name}？依赖它的运行后续可能无法调用；已发送的数据和已接受的效果不能撤回。`,
              )
            )
              p.onDelete();
          }}
          className="along-control -ms-2 inline-flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
        >
          <Trash2 className="size-3.5" aria-hidden="true" />
          <span>删除</span>
        </button>
        <button
          type="button"
          disabled={working}
          onClick={p.onOpen}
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
}

export default function ModelSettingsScreen() {
  const [configOpen, setConfigOpen] = useState(false);
  const vm = useModelSettings(configOpen);
  const [query, setQuery] = useState('');
  const [addingPreset, setAddingPreset] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customHost, setCustomHost] = useState('');

  const presets = availablePresets(vm.providers, query);
  const hasProviders = vm.providers.length > 0;
  const defaultProvider = vm.selection
    ? (vm.providers.find((i) => i.id === vm.selection?.provider_id) ?? null)
    : null;

  const closeCustom = () => {
    setCustomOpen(false);
    setCustomName('');
    setCustomHost('');
  };

  async function handleAddPreset(name: string, apiHost: string) {
    if (vm.working) return;
    setAddingPreset(name);
    const added = await vm.addProvider(name, apiHost);
    setAddingPreset(null);
    if (added) setConfigOpen(true);
  }

  async function handleAddCustom() {
    if (vm.working || !customName.trim()) return;
    if (await vm.addProvider(customName.trim(), customHost.trim())) {
      closeCustom();
      setConfigOpen(true);
    }
  }

  function openProviderConfig(providerId: string) {
    if (vm.working) return;
    vm.select(providerId);
    setConfigOpen(true);
  }

  if (vm.load.kind === 'loading' || vm.load.kind === 'failed') {
    return (
      <div className="w-full min-w-0 max-w-3xl space-y-6 pb-4">
        <PageHeading title="模型" description="管理模型服务商与默认推理模型" />
        {vm.load.kind === 'loading' ? (
          <div role="status" aria-label="正在读取模型服务" className="space-y-4">
            <Skeleton animate={false} className="h-28 w-full rounded-[22px]" />
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Skeleton animate={false} className="h-36 w-full rounded-2xl" />
              <Skeleton animate={false} className="h-36 w-full rounded-2xl" />
            </div>
          </div>
        ) : (
          <ErrorNotice message={vm.load.message}>
            <Button type="button" variant="glass" color="default" onClick={() => void vm.reload()}>
              重试
            </Button>
          </ErrorNotice>
        )}
      </div>
    );
  }

  return (
    <div className="w-full min-w-0 max-w-3xl space-y-6 pb-4 [overflow-wrap:anywhere]">
      <PageHeading
        title="模型"
        description="管理模型服务商的连接配置、可用模型与默认模型"
        actions={
          <>
            {defaultProvider && vm.selection && (
              <button
                type="button"
                onClick={() => openProviderConfig(defaultProvider.id)}
                className="along-control inline-flex max-w-[16rem] cursor-pointer items-center gap-1.5 rounded-full border border-brand/25 bg-(--along-selection)/70 px-3 py-1.5 text-xs font-medium text-brand-ink hover:bg-(--along-selection)"
                title={`全局默认：${defaultProvider.name} / ${vm.selection.model_id}`}
              >
                <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">默认 · {modelLabel(vm.selection.model_id)}</span>
              </button>
            )}
            <button
              type="button"
              disabled={vm.working}
              onClick={() => setCustomOpen(true)}
              className="along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground shadow-2xs hover:border-brand/45 hover:bg-muted/40 disabled:opacity-50"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              自定义服务商
            </button>
          </>
        }
      />

      {!configOpen && !customOpen && vm.notice && (
        <div aria-live="polite">
          {vm.notice.kind === 'failed' ? (
            <ErrorNotice message={vm.notice.message} />
          ) : (
            <StatusNotice message={vm.notice.message} />
          )}
        </div>
      )}

      {!hasProviders ? (
        <section
          aria-label="开始接入模型"
          className="along-account-hero space-y-1.5 rounded-[22px] border border-border/75 p-5 sm:p-6"
        >
          <h2 className="text-base font-semibold text-foreground">接入你的第一个模型服务商</h2>
          <p className="text-xs leading-5 text-secondary-foreground">
            从下方选择常用服务商，或接入任意 OpenAI 兼容端点，配置完成后即可开始对话。
          </p>
          <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] font-medium text-brand-ink">
            {ONBOARDING_STEPS.map((step, i) => (
              <Fragment key={step}>
                {i > 0 && (
                  <span className="text-muted-foreground" aria-hidden="true">
                    →
                  </span>
                )}
                <span className="rounded-full bg-surface/85 px-2.5 py-0.5 shadow-2xs">{step}</span>
              </Fragment>
            ))}
          </div>
        </section>
      ) : (
        <section aria-labelledby="configured-providers-heading" className="space-y-3">
          <h2
            id="configured-providers-heading"
            className="type-label-sm px-1 tracking-wide text-muted-foreground"
          >
            已接入服务商（{vm.providers.length}）
          </h2>
          <div className="grid grid-cols-1 gap-3.5 @xl/workspace:grid-cols-2">
            {vm.providers.map((provider) => (
              <ProviderCard
                key={provider.id}
                provider={provider}
                defaultModelId={
                  vm.selection?.provider_id === provider.id ? vm.selection.model_id : null
                }
                working={vm.working}
                onOpen={() => openProviderConfig(provider.id)}
                onToggle={(checked) => void vm.setEnabled(checked, provider.id)}
                onDelete={() => void vm.deleteProvider(provider.id)}
              />
            ))}
          </div>
        </section>
      )}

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
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>

        {presets.length > 0 ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 @2xl/workspace:grid-cols-3">
            {presets.map((preset) => (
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
                  {addingPreset === preset.name ? (
                    <LoaderCircle className="along-spinner size-3.5" />
                  ) : (
                    <Plus className="size-3.5" />
                  )}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div className="rounded-2xl border border-dashed border-separator bg-muted/20 px-5 py-6 text-center text-xs text-muted-foreground">
            {query.trim()
              ? '没有匹配的常用服务商，你可以点击右上角「自定义服务商」手动接入。'
              : '所有常用服务商均已接入，可点击右上角「自定义服务商」继续添加。'}
          </div>
        )}
      </section>

      {vm.selected && (
        <ModalShell
          open={configOpen}
          onClose={() => !vm.working && setConfigOpen(false)}
          testId="provider-config-dialog"
          maxWidth="max-w-[660px]!"
          icon={<ProviderIcon name={vm.selected.name} />}
          title={vm.selected.name}
          badge={<ProviderStatusPill provider={vm.selected} />}
          description={displayHost(vm.selected.base_url || vm.draft?.apiHost)}
          descriptionMono
          closeLabel={`关闭 ${vm.selected.name} 配置`}
          headerActions={
            <Label className="flex items-center gap-2 text-xs font-medium whitespace-nowrap text-secondary-foreground">
              <span>启用</span>
              <Switch
                color="success"
                aria-label={`启用 ${vm.selected.name}`}
                checked={vm.selected.enabled}
                disabled={vm.working}
                onCheckedChange={(c) => void vm.setEnabled(c)}
              />
            </Label>
          }
        >
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
            {vm.draft && (
              <ProviderDetail
                key={vm.selected.id}
                provider={vm.selected}
                draft={vm.draft}
                vm={vm}
              />
            )}
          </div>
        </ModalShell>
      )}

      <ModalShell
        open={customOpen}
        onClose={() => !vm.working && closeCustom()}
        testId="custom-provider-dialog"
        maxWidth="max-w-[460px]!"
        title="添加自定义服务商"
        description="接入任意 OpenAI 兼容的模型接口"
        closeLabel="关闭添加自定义服务商"
      >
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
                onChange={(e) => setCustomName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label className="type-label-md text-foreground" htmlFor="custom-provider-host">
                服务地址（可选）
              </Label>
              <Input
                id="custom-provider-host"
                type="url"
                inputMode="url"
                variant="flat"
                placeholder="https://api.example.com/v1"
                value={customHost}
                disabled={vm.working}
                onChange={(e) => setCustomHost(e.target.value)}
              />
            </div>
          </div>

          {vm.notice?.kind === 'failed' && <ErrorNotice message={vm.notice.message} />}

          <div className="flex items-center justify-end gap-2 border-t border-separator/75 pt-4">
            <button
              type="button"
              disabled={vm.working}
              onClick={closeCustom}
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
              {vm.busy === 'adding' && (
                <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
              )}
              下一步配置
            </Button>
          </div>
        </form>
      </ModalShell>
    </div>
  );
}
