'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Skeleton } from '@lorelum/lumen-ui/components/skeleton';
import { motion } from 'motion/react';
import { panelVariants, useReducedContentMotion } from '@/shared/ui/content-motion';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import { providerPresets } from '../model/provider-presets';
import { useModelSettings } from '../viewmodel/use-model-settings';
import { ProviderDetail } from './provider-detail';
import { ProviderIcon } from './provider-icon';
import { ProviderList } from './provider-list';

const description = '管理模型服务商的连接配置、可用模型和默认模型。';
const animateProvider = panelVariants(false);
const instantProvider = panelVariants(true);
const leavingProvider =
  'pointer-events-none absolute inset-0 overflow-hidden motion-reduce:hidden!';

export default function ModelSettingsScreen() {
  const vm = useModelSettings();
  const [previewName, setPreviewName] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const switchButton = useRef<HTMLButtonElement>(null);
  const [wide, setWide] = useState<boolean | null>(null);
  const reduced = useReducedContentMotion();
  const listActive = wide === true || switching;
  const detailActive = wide !== false || !switching;
  const variants = wide !== false || reduced ? instantProvider : animateProvider;
  const loadKind = vm.load.kind;
  useLayoutEffect(() => {
    const button = switchButton.current;
    const layout = button?.parentElement;
    if (!button || !layout) return;
    // Use the same container breakpoint that lays out the panes, not viewport width.
    const measure = () => setWide(getComputedStyle(button).display === 'none');
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    return () => observer.disconnect();
  }, [loadKind]);
  const detail = useRef<HTMLDivElement>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const moveToDetail = () => {
    setSwitching(false);
    setFocusRequest((request) => request + 1);
  };
  useLayoutEffect(() => {
    if (!focusRequest) return;
    const heading = detail.current?.querySelector<HTMLElement>('h2[tabindex="-1"]');
    (heading ?? detail.current)?.focus();
  }, [focusRequest]);
  const preview = providerPresets.find((preset) => preset.name === previewName) ?? null;
  const add = async (name: string, apiHost?: string) => {
    const added = await vm.addProvider(name, apiHost);
    if (added) {
      setPreviewName(null);
      moveToDetail();
    }
    return added;
  };

  if (vm.load.kind === 'loading') {
    return (
      <>
        <PageHeading title="模型" description={description} />
        <div
          role="status"
          aria-label="正在读取模型服务"
          className="along-pulse flex flex-col gap-6 @2xl/workspace:flex-row"
        >
          <Skeleton animate={false} className="h-11 w-36 @2xl/workspace:hidden" />
          <div className="hidden w-56 shrink-0 space-y-2 @2xl/workspace:block">
            <Skeleton animate={false} className="h-8 w-full" />
            <Skeleton animate={false} className="h-9 w-full" />
          </div>
          <div className="flex-1 space-y-4">
            <Skeleton animate={false} className="h-6 w-1/3" />
            <Skeleton animate={false} className="h-24 w-full" />
          </div>
        </div>
      </>
    );
  }

  if (vm.load.kind === 'failed') {
    return (
      <>
        <PageHeading title="模型" description={description} />
        <ErrorNotice message={vm.load.message}>
          <Button type="button" variant="glass" color="default" onClick={() => void vm.reload()}>
            重试
          </Button>
        </ErrorNotice>
      </>
    );
  }

  return (
    <>
      <PageHeading title="模型" description={description} />
      <div className="flex min-w-0 flex-col gap-5">
        <Button
          ref={switchButton}
          type="button"
          variant="glass"
          color="default"
          className="self-start @2xl/workspace:hidden"
          aria-expanded={switching}
          aria-controls="model-provider-list"
          onClick={() => setSwitching((open) => !open)}
        >
          切换服务商
          <ChevronDown className={`size-4 ${switching ? 'rotate-180' : ''}`} aria-hidden="true" />
        </Button>
        <div className="relative flex min-w-0 flex-col @2xl/workspace:flex-row @2xl/workspace:gap-6">
          <motion.div
            id="model-provider-list"
            className={`min-w-0 @2xl/workspace:w-56 @2xl/workspace:shrink-0 ${
              listActive
                ? 'relative block! motion-reduce:transform-none! motion-reduce:opacity-100!'
                : leavingProvider
            }`}
            inert={!listActive}
            initial={false}
            animate={listActive ? 'shown' : 'hidden'}
            variants={variants}
          >
            <ProviderList
              providers={vm.providers}
              previewName={previewName}
              selectedId={preview ? null : (vm.selected?.id ?? null)}
              disabled={vm.working}
              addError={!detailActive && vm.notice?.kind === 'failed' ? vm.notice.message : null}
              onSelect={(id) => {
                setPreviewName(null);
                vm.select(id);
                moveToDetail();
              }}
              onPreview={(name) => {
                setPreviewName(name);
                moveToDetail();
              }}
              onAdd={add}
            />
          </motion.div>
          <motion.div
            ref={detail}
            tabIndex={-1}
            className={`min-w-0 flex-1 outline-none ${
              detailActive
                ? 'relative block! motion-reduce:transform-none! motion-reduce:opacity-100!'
                : leavingProvider
            }`}
            inert={!detailActive}
            initial={false}
            animate={detailActive ? 'shown' : 'hidden'}
            variants={variants}
          >
            {preview ? (
              <div className="min-w-0 space-y-4 rounded-xl border border-separator p-4">
                <div className="flex items-center gap-4">
                  <ProviderIcon name={preview.name} large />
                  <div className="min-w-0 space-y-1">
                    <h2 tabIndex={-1} className="type-title-md wrap-anywhere">
                      {preview.name}
                    </h2>
                    <p className="type-body-sm text-muted-foreground">尚未添加</p>
                  </div>
                </div>
                <p className="type-body-sm wrap-anywhere text-muted-foreground">
                  {preview.apiHost}
                </p>
                <Button
                  type="button"
                  variant="solid"
                  disabled={vm.working}
                  onClick={() => void add(preview.name, preview.apiHost)}
                >
                  添加 {preview.name}
                </Button>
                {vm.notice?.kind === 'failed' ? <ErrorNotice message={vm.notice.message} /> : null}
              </div>
            ) : vm.selected ? (
              <ProviderDetail key={vm.selected.id} provider={vm.selected} vm={vm} />
            ) : (
              <div className="space-y-2">
                <p className="along-feedback type-body-sm text-muted-foreground">
                  选择常用服务商，或添加自定义服务商。
                </p>
                {vm.notice?.kind === 'failed' ? <ErrorNotice message={vm.notice.message} /> : null}
                {vm.notice?.kind === 'ok' ? (
                  <p
                    role="status"
                    className="along-feedback flex items-center gap-1.5 text-sm text-success"
                  >
                    <CheckCircle2 className="size-4" aria-hidden="true" />
                    {vm.notice.message}
                  </p>
                ) : null}
              </div>
            )}
          </motion.div>
        </div>
      </div>
    </>
  );
}
