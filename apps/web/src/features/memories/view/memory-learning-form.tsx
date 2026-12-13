'use client';

import { useEffect, useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { useModelCatalog } from '@/features/model-settings/viewmodel/model-catalog-context';
import Link from '@/shell/view/workspace-link';
import { ErrorNotice } from '@/shared/ui/page';
import type { AccountMemorySettings, saveAccountMemorySettings } from '../model/account-memory';

const modelKey = ({ provider_id, model_id }: { provider_id: string; model_id: string }) =>
  JSON.stringify([provider_id, model_id]);

export function MemoryLearningForm({
  settings,
  busy,
  save,
}: {
  settings: AccountMemorySettings;
  busy: boolean;
  save: (input: Parameters<typeof saveAccountMemorySettings>[0]) => void;
}) {
  const { snapshot, state, error, refresh } = useModelCatalog();
  const [chat, setChat] = useState(settings.chat);
  const [office, setOffice] = useState(settings.office);
  const [model, setModel] = useState(settings.binding ? modelKey(settings.binding) : '');
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const models = snapshot.items
    .filter((provider) => provider.enabled && provider.base_url)
    .flatMap((provider) =>
      provider.models.map((model_id) => ({
        value: modelKey({ provider_id: provider.id, model_id }),
        label: `${provider.name} · ${model_id}`,
        provider_id: provider.id,
        model_id,
      })),
    );
  const selected = models.find((entry) => entry.value === model);
  const options = [
    { value: '', label: '不允许发送给模型', disabled: false },
    ...(model && !selected
      ? [
          {
            value: model,
            label: `${settings.binding?.model_id ?? '原模型'}（当前不可选）`,
            disabled: true,
          },
        ]
      : []),
    ...models.map(({ value, label }) => ({ value, label, disabled: false })),
  ];
  const blocked = busy || (Boolean(model || chat || office) && (state !== 'ready' || !selected));
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked)
          save({
            expectedRevision: settings.revision,
            chat,
            office,
            model: selected
              ? { provider_id: selected.provider_id, model_id: selected.model_id }
              : null,
          });
      }}
    >
      <fieldset disabled={busy} className="min-w-0 space-y-2">
        <Label htmlFor="memory-chat-learning" className="flex min-h-11 items-center gap-3">
          <Checkbox id="memory-chat-learning" checked={chat} onCheckedChange={setChat} />
          学习启用后新发送的日常对话
        </Label>
        <Label htmlFor="memory-office-learning" className="flex min-h-11 items-center gap-3">
          <Checkbox id="memory-office-learning" checked={office} onCheckedChange={setOffice} />
          学习我在飞书选定范围内的文档
        </Label>
        <div className="grid gap-2">
          <Label htmlFor="memory-learning-model">允许接收学习材料和共享摘要的模型</Label>
          <Select
            items={options}
            value={model}
            disabled={busy}
            onValueChange={(value) => setModel(value ?? '')}
          >
            <Select.Trigger id="memory-learning-model" className="w-full">
              <Select.Value />
            </Select.Trigger>
            <Select.Content className="!bg-popover">
              {options.map(({ value, label, disabled }) => (
                <Select.Item key={value} value={value} disabled={disabled}>
                  {label}
                </Select.Item>
              ))}
            </Select.Content>
          </Select>
        </div>
      </fieldset>
      {state === 'loading' && (
        <p role="status" className="type-body-sm text-muted-foreground">
          正在刷新模型列表…
        </p>
      )}
      {state === 'error' && (
        <div className="space-y-2">
          <ErrorNotice message={error ?? '暂时无法读取模型列表。'} />
          <Button type="button" variant="glass" size="sm" onClick={() => void refresh()}>
            重试读取模型列表
          </Button>
        </div>
      )}
      {settings.binding && (
        <>
          <p className="type-body-sm">已授权模型：{settings.binding.model_id}</p>
          <details className="along-disclosure type-body-sm text-muted-foreground">
            <summary className="cursor-pointer">模型授权技术详情</summary>
            <p className="wrap-anywhere">版本 ID：{settings.binding.version_id}</p>
          </details>
        </>
      )}
      <p className="type-body-sm text-muted-foreground">
        启用后，后台会把获准的来源交给所选模型提炼摘要；本人 Bot 只读取相关且仍有效的共享摘要。
        更换供应商配置后不会自动沿用旧授权，保存时会确认所选模型的当前版本。
      </p>
      <p className="type-body-sm text-muted-foreground">
        关闭某一来源后，仅由该来源支持的记忆将停止使用。重新开启对话学习不会补读旧聊天。{' '}
        <Link className="underline" href="/connectors?app=feishu">
          管理飞书连接及范围
        </Link>
      </p>
      <Button type="submit" disabled={blocked}>
        {busy ? '正在保存…' : '保存并确认授权'}
      </Button>
    </form>
  );
}
