'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  ChevronDown,
  Eye,
  EyeOff,
  FlaskConical,
  LoaderCircle,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2,
  Trash2,
} from 'lucide-react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dropdown } from '@lorelum/lumen-ui/components/dropdown';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Switch } from '@lorelum/lumen-ui/components/switch';
import { Toast, useToastManager } from '@lorelum/lumen-ui/components/toast';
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
import { ProviderIcon } from './provider-icon';

type Vm = ReturnType<typeof useModelSettings>;

function FieldError({ id, message }: { id: string; message?: string }) {
  return message ? (
    <p id={id} className="type-body-sm text-destructive">
      {message}
    </p>
  ) : null;
}

function ModelList({ provider, vm }: { provider: Provider; vm: Vm }) {
  const [panel, setPanel] = useState<{ modelId: string | null } | null>(null);
  const modelId = panel?.modelId ?? null;
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  const groups = groupModels(provider);
  const defaultOptions = provider.models.map((model) => ({ value: model, label: model }));

  return (
    <section aria-labelledby="provider-models-title" className="along-settings-surface">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
        <div className="flex items-baseline gap-2">
          <h3 id="provider-models-title" className="type-title-md">
            模型列表
          </h3>
          <span className="type-body-sm text-muted-foreground tabular-nums">
            {provider.models.length} 个
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            variant="glass"
            color="default"
            disabled={vm.working || !isConfigured(provider)}
            onClick={() => void vm.syncModels()}
          >
            <RefreshCw
              className={`size-4 ${vm.busy === 'syncing' ? 'along-spinner' : ''}`}
              aria-hidden="true"
            />
            同步模型
          </Button>
          <Button
            type="button"
            variant="clear"
            color="default"
            aria-haspopup="dialog"
            disabled={vm.working}
            onClick={() => setPanel({ modelId: null })}
          >
            <Plus className="size-4" aria-hidden="true" />
            手动添加
          </Button>
        </div>
      </header>

      <div className="space-y-2 border-y border-separator bg-muted/40 px-4 py-3">
        <Label className="type-label-md" htmlFor="default-model">
          默认模型
        </Label>
        <Select
          items={[{ value: '', label: '未设置默认模型' }, ...defaultOptions]}
          value={provider.defaultModelId ?? ''}
          disabled={vm.working || !canSetDefault(provider, null)}
          onValueChange={(value) => void vm.setDefault(value || null)}
        >
          <Select.Trigger id="default-model" className="w-full max-w-full" variant="glass">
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

      {groups.length === 0 ? (
        <p className="along-feedback type-body-sm px-4 py-6 text-muted-foreground">
          还没有模型。
          {isConfigured(provider) ? '可同步服务商的模型，或手动添加模型 ID。' : '先保存服务地址。'}
        </p>
      ) : (
        <div className="divide-y divide-separator px-4">
          {groups.map(({ group, models }) => {
            const folded = closed[group] === true;
            return (
              <div key={group}>
                <button
                  type="button"
                  aria-expanded={!folded}
                  className="along-control type-label-sm flex min-h-11 w-full items-center gap-1.5 rounded-md text-left text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring lg:min-h-9"
                  onClick={() => setClosed((all) => ({ ...all, [group]: !folded }))}
                >
                  <ChevronDown
                    className={`size-3.5 shrink-0 ${folded ? '-rotate-90' : ''}`}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 wrap-anywhere">{group}</span>
                </button>
                {folded ? null : (
                  <ul className="divide-y divide-separator">
                    {models.map((id) => (
                      <li key={id} className="flex min-h-11 min-w-0 items-center gap-2 py-1">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="type-label-md min-w-0 wrap-anywhere" title={id}>
                            {modelLabel(id)}
                          </span>
                          {id === provider.defaultModelId ? (
                            <Badge variant="glass">默认</Badge>
                          ) : null}
                        </div>
                        <Dropdown>
                          <Dropdown.Trigger
                            render={
                              <Button type="button" variant="clear" color="default" size="icon" />
                            }
                            className="shrink-0 text-muted-foreground"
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
    </section>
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
  const [showKey, setShowKey] = useState(false);
  const configured = isConfigured(provider);
  const toast = useToastManager();
  const previous = useRef({ connection: vm.connectionTest, models: vm.modelTests });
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
    previous.current = { connection: vm.connectionTest, models: vm.modelTests };
  }, [toast, vm.connectionTest, vm.modelTests]);

  return (
    <div className="min-w-0 flex-1 space-y-4" aria-busy={vm.working}>
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-1">
        <div className="flex min-w-0 items-center gap-2.5">
          <ProviderIcon name={provider.name} />
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <h2 tabIndex={-1} className="type-title-lg min-w-0 wrap-anywhere">
              {provider.name}
            </h2>
            <Badge variant="glass">{configured ? '已配置' : '未配置'}</Badge>
          </div>
        </div>
        <Label className="type-label-md flex items-center gap-2 whitespace-nowrap">
          启用接入
          <Switch
            className="shrink-0"
            color="success"
            aria-label={`启用 ${provider.name}`}
            checked={provider.enabled}
            disabled={vm.working}
            onCheckedChange={(checked) => void vm.setEnabled(checked)}
          />
        </Label>
      </header>

      <form
        className="along-settings-surface space-y-4 p-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void vm.save();
        }}
      >
        <h3 className="type-title-md">连接配置</h3>
        <div className="space-y-2">
          <Label className="type-label-md" htmlFor="provider-api-key">
            API 密钥
          </Label>
          <div className="flex gap-2">
            <div className="relative min-w-0 flex-1">
              <Input
                id="provider-api-key"
                className="pr-10"
                type={showKey ? 'text' : 'password'}
                name="model-service-key"
                autoComplete="off"
                data-1p-ignore
                data-lpignore="true"
                data-form-type="other"
                spellCheck={false}
                value={vm.draft.apiKey}
                readOnly={vm.working}
                placeholder={provider.hasApiKey ? '已保存密钥（留空沿用）' : 'sk-…'}
                aria-invalid={Boolean(vm.errors.apiKey)}
                aria-describedby="provider-api-key-error"
                variant="glass"
                onChange={(event) => vm.edit('apiKey', event.target.value)}
              />
              <Button
                type="button"
                variant="clear"
                color="default"
                size="icon"
                className="absolute top-0 right-0"
                aria-label={showKey ? '隐藏 API 密钥' : '显示 API 密钥'}
                aria-pressed={showKey}
                onClick={() => setShowKey((visible) => !visible)}
              >
                {showKey ? (
                  <EyeOff className="size-4" aria-hidden="true" />
                ) : (
                  <Eye className="size-4" aria-hidden="true" />
                )}
              </Button>
            </div>
          </div>
          <FieldError id="provider-api-key-error" message={vm.errors.apiKey} />
        </div>

        <div className="space-y-2">
          <Label className="type-label-md" htmlFor="provider-api-host">
            服务地址（baseURL）
          </Label>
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
            variant="glass"
            onChange={(event) => vm.edit('apiHost', event.target.value)}
          />
          <FieldError id="provider-api-host-error" message={vm.errors.apiHost} />
          {!configured ? (
            <p id="provider-api-host-help" className="type-body-sm text-muted-foreground">
              保存服务地址后可同步模型。无需密钥的端点可将密钥留空。
            </p>
          ) : null}
        </div>

        <div className="space-y-2" aria-live="polite">
          {vm.notice?.kind === 'failed' ? (
            <ErrorNotice message={`没有完成：${vm.notice.message}`} />
          ) : null}
          {vm.notice?.kind === 'ok' ? (
            <p className="along-feedback type-body-sm flex items-center gap-1.5 text-success">
              <CheckCircle2 className="size-4" aria-hidden="true" />
              {vm.notice.message}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 border-t border-separator pt-3">
          <Button type="submit" variant="solid" disabled={vm.working || !vm.dirty}>
            {vm.busy === 'saving' ? '正在保存…' : '保存配置'}
          </Button>
          <Button
            type="button"
            variant="clear"
            color="default"
            disabled={vm.working}
            onClick={() => void vm.runTest()}
          >
            {vm.connectionTest.kind === 'testing' ? (
              <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
            ) : (
              <Activity className="size-4" aria-hidden="true" />
            )}
            检测连接
          </Button>
          {vm.dirty ? (
            <Button
              type="button"
              variant="clear"
              color="default"
              disabled={vm.working}
              onClick={vm.reset}
            >
              <RotateCcw className="size-4" aria-hidden="true" />
              还原修改
            </Button>
          ) : null}
        </div>
      </form>

      <ModelList key={provider.id} provider={provider} vm={vm} />

      <details className="along-disclosure px-1">
        <summary className="type-label-md min-h-11 cursor-pointer py-3 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          密钥与接入管理
        </summary>
        <div className="flex flex-wrap gap-2 border-t border-separator py-3">
          {provider.hasApiKey ? (
            <Button
              type="button"
              variant="clear"
              color="danger"
              disabled={vm.working}
              onClick={() => {
                if (window.confirm('清除密钥会使使用旧密钥的运行无法继续调用模型。确定清除？'))
                  void vm.clearKey();
              }}
            >
              {vm.busy === 'clearing' ? (
                <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
              ) : null}
              清除密钥
            </Button>
          ) : null}
          <Button
            type="button"
            variant="clear"
            color="danger"
            disabled={vm.working}
            onClick={() => {
              if (
                window.confirm(
                  '删除该接入？依赖它的运行后续可能无法调用；已发送的数据和已接受的效果不能撤回。',
                )
              )
                void vm.deleteProvider();
            }}
          >
            <Trash2 className="size-4" aria-hidden="true" />
            删除接入
          </Button>
        </div>
      </details>
    </div>
  );
}
