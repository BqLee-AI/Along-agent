'use client';

import { useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { ErrorNotice } from '@/shared/ui/page';
import type { Provider } from '../model/model-config';
import { availablePresets } from '../model/provider-presets';
import { ProviderIcon } from './provider-icon';

const providerRow =
  'along-control type-label-md flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:opacity-60 aria-[current=true]:bg-(--along-selection)';

export function ProviderList({
  providers,
  previewName,
  selectedId,
  disabled,
  addError,
  onSelect,
  onPreview,
  onAdd,
}: {
  providers: Provider[];
  previewName: string | null;
  selectedId: string | null;
  disabled: boolean;
  addError: string | null;
  onPreview: (name: string) => void;
  onSelect: (id: string) => void;
  onAdd: (name: string, apiHost?: string) => Promise<boolean>;
}) {
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const customButton = useRef<HTMLButtonElement>(null);
  const visible = providers.filter((item) =>
    item.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const presets = availablePresets(providers, query);

  return (
    <div className="min-w-0 space-y-2">
      <h2 className="type-title-md">服务商</h2>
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
      <div className="along-settings-surface divide-y divide-separator">
        {visible.length > 0 ? (
          <section className="p-1.5">
            <h3
              id="configured-providers-title"
              className="type-label-sm px-2.5 pt-2 pb-1 text-muted-foreground"
            >
              已添加
            </h3>
            <ul aria-labelledby="configured-providers-title">
              {visible.map((provider) => (
                <li key={provider.id} className="min-w-0">
                  <button
                    type="button"
                    disabled={disabled}
                    aria-current={provider.id === selectedId ? 'true' : undefined}
                    className={providerRow}
                    onClick={() => onSelect(provider.id)}
                  >
                    <ProviderIcon name={provider.name} />
                    <span className="min-w-0 flex-1 wrap-anywhere">{provider.name}</span>
                    {provider.enabled ? (
                      <span className="size-1.5 shrink-0 rounded-full bg-success" title="已启用">
                        <span className="sr-only">已启用</span>
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {presets.length > 0 ? (
          <section className="p-1.5">
            <h3
              id="common-providers-title"
              className="type-label-sm px-2.5 pt-2 pb-1 text-muted-foreground"
            >
              常用服务商
            </h3>
            <ul aria-labelledby="common-providers-title">
              {presets.map((preset) => (
                <li key={preset.name} className="min-w-0">
                  <button
                    type="button"
                    disabled={disabled}
                    aria-current={previewName === preset.name ? 'true' : undefined}
                    className={providerRow}
                    onClick={() => onPreview(preset.name)}
                  >
                    <ProviderIcon name={preset.name} />
                    <span className="min-w-0 flex-1 wrap-anywhere">{preset.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {visible.length === 0 && presets.length === 0 ? (
          <p className="type-body-sm px-4 py-3 text-muted-foreground">没有匹配的服务商。</p>
        ) : null}
      </div>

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
          <Label className="type-label-md" htmlFor="custom-provider-name">
            服务商名称
          </Label>
          <Input
            id="custom-provider-name"
            autoFocus
            variant="glass"
            className="w-full"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {addError ? <ErrorNotice message={addError} /> : null}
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
          variant="clear"
          color="default"
          className="text-secondary-foreground"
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
