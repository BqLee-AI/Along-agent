'use client';

import { useRef, useState } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import type { Provider } from '../model/model-config';
import { availablePresets } from '../model/provider-presets';
import { ProviderIcon } from './provider-icon';

export function ProviderList({
  providers,
  previewName,
  selectedId,
  disabled,
  onSelect,
  onPreview,
  onAdd,
}: {
  providers: Provider[];
  previewName: string | null;
  selectedId: string | null;
  disabled: boolean;
  onPreview: (name: string) => void;
  onSelect: (id: string) => void;
  onAdd: (name: string, apiHost?: string) => Promise<boolean>;
}) {
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const picker = useRef<HTMLDetailsElement>(null);
  const customButton = useRef<HTMLButtonElement>(null);
  const currentName = previewName ?? providers.find((provider) => provider.id === selectedId)?.name;
  const visible = providers.filter((item) =>
    item.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const presets = availablePresets(providers, query);

  return (
    <div className="min-w-0 space-y-3 @2xl/workspace:w-56 @2xl/workspace:shrink-0">
      <h2 className="text-sm font-semibold">服务商</h2>
      <details ref={picker} className="along-disclosure group rounded-xl border border-separator">
        <summary className="along-control flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          {currentName ? <span className="sr-only">切换服务商：</span> : null}
          {currentName ? <ProviderIcon name={currentName} /> : null}
          <span className="min-w-0 flex-1 wrap-anywhere">{currentName ?? '选择服务商'}</span>
          <ChevronDown
            className="size-4 shrink-0 text-muted-foreground group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <div className="space-y-2 border-t border-separator p-2">
          <Label htmlFor="provider-search" className="sr-only">
            搜索服务商
          </Label>
          <Input
            id="provider-search"
            variant="glass"
            placeholder="搜索服务商"
            className="w-full"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="max-h-64 space-y-2 overflow-y-auto overscroll-contain">
            {visible.length > 0 ? (
              <div className="space-y-1">
                <p className="px-2 text-xs text-muted-foreground">已添加</p>
                <ul className="space-y-0.5" aria-label="已添加的服务商">
                  {visible.map((provider) => {
                    const active = provider.id === selectedId;
                    return (
                      <li key={provider.id}>
                        <button
                          type="button"
                          disabled={disabled}
                          aria-current={active ? 'true' : undefined}
                          className={`along-control flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 text-left text-sm disabled:opacity-60 ${
                            active ? 'bg-(--along-selection) font-medium' : 'hover:bg-foreground/5'
                          }`}
                          onClick={() => {
                            if (picker.current) picker.current.open = false;
                            onSelect(provider.id);
                          }}
                        >
                          <ProviderIcon name={provider.name} />
                          <span className="min-w-0 flex-1 wrap-anywhere">{provider.name}</span>
                          {provider.enabled ? (
                            <span
                              className="size-1.5 shrink-0 rounded-full bg-success"
                              title="已启用"
                            >
                              <span className="sr-only">已启用</span>
                            </span>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
            {presets.length > 0 ? (
              <div className="space-y-1">
                <p className="px-2 text-xs text-muted-foreground">常用服务商</p>
                <ul className="space-y-0.5" aria-label="常用服务商">
                  {presets.map((preset) => {
                    const active = previewName === preset.name;
                    return (
                      <li key={preset.name}>
                        <button
                          type="button"
                          disabled={disabled}
                          aria-current={active ? 'true' : undefined}
                          className={`along-control flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2 text-left text-sm disabled:opacity-60 ${
                            active ? 'bg-(--along-selection) font-medium' : 'hover:bg-foreground/5'
                          }`}
                          onClick={() => {
                            if (picker.current) picker.current.open = false;
                            onPreview(preset.name);
                          }}
                        >
                          <ProviderIcon name={preset.name} />
                          <span className="min-w-0 flex-1 wrap-anywhere">{preset.name}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
            {visible.length === 0 && presets.length === 0 ? (
              <p className="px-2.5 py-2 text-[13px] text-muted-foreground">没有匹配的服务商。</p>
            ) : null}
          </div>
        </div>
      </details>

      {adding ? (
        <form
          className="along-reveal flex flex-col gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim()) return;
            void onAdd(name).then((ok) => {
              if (ok) {
                setName('');
                setAdding(false);
              }
            });
          }}
        >
          <Label htmlFor="custom-provider-name">服务商名称</Label>
          <Input
            id="custom-provider-name"
            autoFocus
            variant="glass"
            className="w-full"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <div className="flex gap-1.5">
            <Button
              type="submit"
              variant="solid"
              className="flex-1"
              disabled={disabled || !name.trim()}
            >
              添加
            </Button>
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={disabled}
              onClick={() => {
                setAdding(false);
                setName('');
                requestAnimationFrame(() => customButton.current?.focus());
              }}
            >
              取消
            </Button>
          </div>
        </form>
      ) : (
        <Button
          ref={customButton}
          type="button"
          variant="glass"
          color="default"
          disabled={disabled}
          onClick={() => setAdding(true)}
        >
          <Plus className="size-4" aria-hidden="true" />
          添加自定义服务商
        </Button>
      )}
    </div>
  );
}
