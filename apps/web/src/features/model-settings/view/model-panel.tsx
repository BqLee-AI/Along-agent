'use client';

import { useState } from 'react';
import { Boxes, FlaskConical, LoaderCircle, SlidersHorizontal, X } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import type { ProviderView } from '@along/contracts';
import { ErrorNotice } from '@/shared/ui/page';
import type { ModelSettings, TestResult } from '../model/http-gateway';
import { describeModelTest, validateModelId } from '../model/model-config';
import type { TestState } from '../viewmodel/use-model-settings';

type ModelTests = {
  model: TestState<TestResult> | undefined;
  runModel: () => void;
};

const imageOptions = [
  { value: 'unknown', label: '未声明' },
  { value: 'supported', label: '声明支持' },
  { value: 'unsupported', label: '声明不支持' },
];

function parseTokenLimit(input: string): number | null | undefined {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return /^\d+$/.test(trimmed) && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function ModelCheck({ tests, working }: { tests: ModelTests; working: boolean }) {
  const { model, runModel } = tests;
  return (
    <section
      aria-label="实测结果"
      className="space-y-2.5 rounded-2xl border border-separator/80 bg-muted/25 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="type-title-sm text-foreground">模型连通性检测</h3>
          <p className="text-xs text-muted-foreground">使用当前草稿检测文本流、工具往返和用量</p>
        </div>
        <button
          type="button"
          disabled={working}
          onClick={runModel}
          className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground shadow-2xs hover:border-brand/40 disabled:opacity-50"
        >
          {model?.kind === 'testing' ? (
            <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
          ) : (
            <FlaskConical className="size-3.5 text-brand-ink" aria-hidden="true" />
          )}
          检测模型
        </button>
      </div>
      <div role="status" className="text-xs leading-5 text-muted-foreground">
        {model?.kind === 'failed' ? (
          <p className="font-medium text-destructive">检测失败：{model.message}</p>
        ) : model?.kind === 'testing' ? (
          <p>正在检测模型…</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {describeModelTest(model?.kind === 'ok' ? model.result : undefined).map((line) => (
              <li
                key={line}
                className="rounded-full border border-separator/80 bg-surface px-2.5 py-0.5 text-[11px] text-secondary-foreground"
              >
                {line}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export function ModelPanel({
  provider,
  modelId,
  working,
  error,
  tests,
  onSave,
  onClose,
}: {
  provider: ProviderView;
  modelId: string | null;
  working: boolean;
  error: string | null;
  tests: ModelTests | null;
  onSave: (modelId: string, settings: ModelSettings) => Promise<boolean>;
  onClose: () => void;
}) {
  const [id, setId] = useState(modelId ?? '');
  const [windowTokens, setWindowTokens] = useState(
    modelId ? String(provider.model_context_windows[modelId] ?? '') : '',
  );
  const savedParameters = modelId ? provider.model_parameters?.[modelId] : undefined;
  const [outputTokens, setOutputTokens] = useState(
    String(savedParameters?.max_output_tokens ?? ''),
  );
  const [imageInput, setImageInput] = useState(savedParameters?.image_input ?? null);
  const [submitted, setSubmitted] = useState(false);
  const idError = submitted && !modelId ? validateModelId(id, provider) : null;
  const contextLimit = parseTokenLimit(windowTokens);
  const outputLimit = parseTokenLimit(outputTokens);
  const tokenFields = [
    {
      id: 'model-panel-window',
      label: '上下文窗口（tokens）',
      value: windowTokens,
      change: setWindowTokens,
      limit: contextLimit,
      placeholder: '留空使用系统默认值',
      help: '保存后对新运行生效',
    },
    {
      id: 'model-panel-output',
      label: '最大输出（tokens）',
      value: outputTokens,
      change: setOutputTokens,
      limit: outputLimit,
      placeholder: '留空不指定上限',
      help: '保存后对新运行生效',
    },
  ];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !working) onClose();
      }}
    >
      <Dialog.Content
        material="panel"
        data-testid="model-panel"
        initialFocus={false}
        showCloseButton={false}
        className="along-dialog-surface along-dialog-form max-h-[86dvh] w-[calc(100vw-2rem)] max-w-[520px]! flex-col gap-0 overflow-hidden! rounded-[24px] border border-border/85 p-0 shadow-2xl outline-none"
      >
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-separator/80 bg-(--along-sidebar)/60 px-6 py-4.5">
          <div className="flex min-w-0 items-center gap-3.5">
            <span
              aria-hidden="true"
              className="grid size-10 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand-ink"
            >
              {modelId ? (
                <SlidersHorizontal className="size-5" strokeWidth={1.9} />
              ) : (
                <Boxes className="size-5" strokeWidth={1.9} />
              )}
            </span>
            <div className="min-w-0">
              <Dialog.Title className="type-title-md truncate text-foreground">
                {modelId ? '模型高级设置' : '手动添加模型'}
              </Dialog.Title>
              <Dialog.Description className="mt-0.5 truncate text-xs text-muted-foreground">
                {provider.name}
              </Dialog.Description>
            </div>
          </div>
          <Dialog.Close
            render={
              <button
                type="button"
                aria-label="关闭模型设置"
                className="along-control inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              />
            }
          >
            <X className="size-4" aria-hidden="true" />
          </Dialog.Close>
        </header>

        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            setSubmitted(true);
            if (
              (!modelId && validateModelId(id, provider)) ||
              contextLimit === undefined ||
              outputLimit === undefined
            )
              return;
            void onSave(modelId ?? id, {
              context_window_tokens: contextLimit,
              max_output_tokens: outputLimit,
              image_input: imageInput,
            }).then((ok) => {
              if (ok) onClose();
            });
          }}
        >
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-5">
            <div className="space-y-4 rounded-2xl border border-separator/80 bg-muted/20 p-4">
              <div className="space-y-1.5">
                <Label htmlFor="model-panel-id" className="type-label-md text-foreground">
                  模型 ID
                </Label>
                <Input
                  id="model-panel-id"
                  variant="flat"
                  value={id}
                  readOnly={Boolean(modelId) || working}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setId(event.target.value)}
                  aria-invalid={Boolean(idError)}
                  aria-describedby={idError ? 'model-panel-id-error' : undefined}
                  placeholder="例如 deepseek-chat 或 vendor/model-name"
                />
                {idError ? (
                  <p id="model-panel-id-error" className="along-feedback text-xs text-destructive">
                    {idError}
                  </p>
                ) : null}
              </div>

              <div className="grid gap-3.5 sm:grid-cols-2">
                {tokenFields.map((field) => {
                  const invalid = submitted && field.limit === undefined;
                  return (
                    <div key={field.id} className="space-y-1.5">
                      <Label htmlFor={field.id} className="text-xs font-medium text-foreground">
                        {field.label}
                      </Label>
                      <Input
                        id={field.id}
                        variant="flat"
                        inputMode="numeric"
                        placeholder={field.placeholder}
                        value={field.value}
                        readOnly={working}
                        onChange={(event) => field.change(event.target.value)}
                        aria-invalid={invalid}
                        aria-describedby={`${field.id}-help${invalid ? ` ${field.id}-error` : ''}`}
                      />
                      <p id={`${field.id}-help`} className="text-[11px] text-muted-foreground">
                        {field.help}
                      </p>
                      {invalid ? (
                        <p id={`${field.id}-error`} className="text-xs text-destructive">
                          请输入大于 0 的安全整数。
                        </p>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="model-panel-image" className="text-xs font-medium text-foreground">
                  图片输入声明
                </Label>
                <Select
                  items={imageOptions}
                  value={imageInput === null ? 'unknown' : imageInput ? 'supported' : 'unsupported'}
                  disabled={working}
                  onValueChange={(value) =>
                    setImageInput(
                      value === 'supported' ? true : value === 'unsupported' ? false : null,
                    )
                  }
                >
                  <Select.Trigger
                    id="model-panel-image"
                    variant="flat"
                    className="w-full"
                    aria-describedby="model-panel-image-help"
                  >
                    <Select.Value />
                  </Select.Trigger>
                  <Select.Content className="!bg-popover">
                    {imageOptions.map(({ value, label }) => (
                      <Select.Item key={value} value={value}>
                        {label}
                      </Select.Item>
                    ))}
                  </Select.Content>
                </Select>
                <p id="model-panel-image-help" className="text-[11px] text-muted-foreground">
                  仅记录声明，不做图片能力检测；Along 尚未开放图片上传。
                </p>
              </div>
            </div>

            {tests ? <ModelCheck tests={tests} working={working} /> : null}
            {submitted && error ? <ErrorNotice message={error} /> : null}
          </div>

          <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-separator/80 px-6 py-4">
            <button
              type="button"
              disabled={working}
              onClick={onClose}
              className="along-control inline-flex h-9 cursor-pointer items-center rounded-full px-4 text-sm font-medium text-secondary-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
            >
              取消
            </button>
            <Button
              type="submit"
              variant="solid"
              color="primary"
              className="along-account-cta rounded-full px-5"
              disabled={working}
            >
              {modelId ? '保存设置' : '添加模型'}
            </Button>
          </footer>
        </form>
      </Dialog.Content>
    </Dialog>
  );
}
