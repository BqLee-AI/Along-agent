'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Skeleton } from '@lorelum/lumen-ui/components/skeleton';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import { providerPresets } from '../model/provider-presets';
import { useModelSettings } from '../viewmodel/use-model-settings';
import { ProviderDetail } from './provider-detail';
import { ProviderIcon } from './provider-icon';
import { ProviderList } from './provider-list';

export default function ModelSettingsScreen() {
  const vm = useModelSettings();
  const [previewName, setPreviewName] = useState<string | null>(null);
  const detail = useRef<HTMLDivElement>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const moveToDetail = () => setFocusRequest((request) => request + 1);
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
        <PageHeading title="模型" />
        <div
          role="status"
          aria-label="正在读取模型服务"
          className="along-pulse flex flex-col gap-6 @2xl/workspace:flex-row"
        >
          <div className="space-y-2 @2xl/workspace:w-56">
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
        <PageHeading title="模型" />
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
      <PageHeading title="模型" />
      <div className="flex min-w-0 flex-col gap-5 @2xl/workspace:flex-row @2xl/workspace:gap-6">
        <ProviderList
          providers={vm.providers}
          previewName={previewName}
          selectedId={preview ? null : (vm.selected?.id ?? null)}
          disabled={vm.working}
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
        <div ref={detail} tabIndex={-1} className="min-w-0 flex-1 outline-none">
          {preview ? (
            <div className="along-reveal min-w-0 space-y-4 rounded-xl border border-separator p-4">
              <div className="flex items-center gap-4">
                <ProviderIcon name={preview.name} large />
                <div className="min-w-0 space-y-1">
                  <h2 tabIndex={-1} className="wrap-anywhere text-base font-semibold">
                    {preview.name}
                  </h2>
                  <p className="text-sm text-muted-foreground">尚未添加</p>
                </div>
              </div>
              <p className="wrap-anywhere text-sm text-muted-foreground">{preview.apiHost}</p>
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
              <p className="along-feedback text-sm text-muted-foreground">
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
        </div>
      </div>
    </>
  );
}
