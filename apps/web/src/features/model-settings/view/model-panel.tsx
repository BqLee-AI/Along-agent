'use client';

import { useState } from 'react';
import { Boxes } from 'lucide-react';
import { m, useReducedMotion } from 'motion/react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { ErrorNotice } from '@/shared/ui/page';
import type { ModelSettings, TestResult, WebSearchTestResult } from '../model/http-gateway';
import {
  describeModelTest,
  isConfigured,
  validateModelId,
  type Provider,
} from '../model/model-config';
import type { TestState } from '../viewmodel/use-model-settings';

type ModelTests = {
  model: TestState<TestResult> | undefined;
  webSearch: TestState<WebSearchTestResult> | undefined;
  runModel: () => void;
  runWebSearch: () => void;
};

const imageOptions = [
  { value: 'unknown', label: '未声明' },
  { value: 'supported', label: '声明支持' },
  { value: 'unsupported', label: '声明不支持' },
];
const webSearchLabels = { passed: '通过', failed: '失败', unsupported: '不支持 API' } as const;

function parseTokenLimit(input: string): number | null | undefined {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return /^\d+$/.test(trimmed) && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function ModelChecks({
  tests,
  working,
  configured,
}: {
  tests: ModelTests;
  working: boolean;
  configured: boolean;
}) {
  const { model, webSearch } = tests;
  return (
    <section aria-label="实测结果" className="space-y-3 border-t border-border pt-4">
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">模型检测</h3>
          <Button
            type="button"
            variant="glass"
            color="default"
            disabled={working}
            onClick={tests.runModel}
          >
            检测模型
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          使用当前接入草稿检测文本流、工具往返和用量。
        </p>
        <div role="status" className="text-xs leading-5 text-muted-foreground">
          {model?.kind === 'failed' ? (
            <p className="text-destructive">检测失败：{model.message}</p>
          ) : model?.kind === 'testing' ? (
            <p>正在检测模型…</p>
          ) : (
            <ul className="flex flex-wrap gap-x-3">
              {describeModelTest(model?.kind === 'ok' ? model.result : undefined).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">联网搜索接入</h3>
          <Button
            type="button"
            variant="glass"
            color="default"
            aria-describedby="model-panel-search-help"
            disabled={working || !configured}
            onClick={tests.runWebSearch}
          >
            检测联网搜索接入
          </Button>
        </div>
        <p id="model-panel-search-help" className="text-xs leading-5 text-muted-foreground">
          {!configured && '请先保存接入地址。'}
          仅使用已保存的地址和凭据，发送固定的合成公开查询，可能计费。检测的是 Along 的 DeepSeek
          官方搜索 API 接入，不是模型原生联网能力。
        </p>
        <p role="status" className="text-xs leading-5 text-muted-foreground">
          联网搜索接入：
          {webSearch?.kind === 'ok'
            ? webSearchLabels[webSearch.result.status]
            : webSearch?.kind === 'failed'
              ? `失败：${webSearch.message}`
              : webSearch?.kind === 'testing'
                ? '正在检测…'
                : '未测'}
        </p>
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
  provider: Provider;
  modelId: string | null;
  working: boolean;
  error: string | null;
  tests: ModelTests | null;
  onSave: (modelId: string, settings: ModelSettings) => Promise<boolean>;
  onClose: () => void;
}) {
  const [id, setId] = useState(modelId ?? '');
  const [windowTokens, setWindowTokens] = useState(
    modelId ? String(provider.modelContextWindows[modelId] ?? '') : '',
  );
  const savedParameters = modelId ? provider.modelParameters[modelId] : undefined;
  const [outputTokens, setOutputTokens] = useState(
    String(savedParameters?.max_output_tokens ?? ''),
  );
  const [imageInput, setImageInput] = useState(savedParameters?.image_input ?? null);
  const [submitted, setSubmitted] = useState(false);
  const reducedMotion = useReducedMotion();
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
      help: '留空使用系统默认值；保存后对新运行生效。',
    },
    {
      id: 'model-panel-output',
      label: '最大输出（tokens）',
      value: outputTokens,
      change: setOutputTokens,
      limit: outputLimit,
      help: '留空不指定输出上限；保存后对新运行生效。',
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
        data-testid="model-panel"
        className="max-w-lg border border-white/40 shadow-2xl"
        style={{
          background: 'color-mix(in srgb, var(--popover) 90%, transparent)',
          backdropFilter: 'blur(32px) saturate(1.3)',
        }}
      >
        <Dialog.Header>
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="flex size-11 shrink-0 items-center justify-center rounded-2xl border border-primary/15 bg-primary/10 text-primary shadow-sm"
            >
              <Boxes className="size-5" />
            </span>
            <div className="min-w-0 space-y-1">
              <Dialog.Title className="text-base">
                {modelId ? '模型高级设置' : '添加模型'}
              </Dialog.Title>
              <Dialog.Description className="truncate">{provider.name}</Dialog.Description>
            </div>
          </div>
        </Dialog.Header>
        <form
          className="flex min-h-0 flex-col gap-5"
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
          <Dialog.Body className="space-y-4">
            <m.div
              initial={reducedMotion ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.24, ease: 'easeOut' }}
              className="space-y-1.5"
            >
              <Label htmlFor="model-panel-id">模型 ID</Label>
              <Input
                id="model-panel-id"
                variant="glass"
                value={id}
                readOnly={Boolean(modelId) || working}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setId(event.target.value)}
                aria-invalid={Boolean(idError)}
                aria-describedby={idError ? 'model-panel-id-error' : undefined}
                placeholder="例如 vendor/model-name"
              />
              {idError ? (
                <p id="model-panel-id-error" className="text-sm text-destructive">
                  {idError}
                </p>
              ) : null}
            </m.div>
            <m.div
              initial={reducedMotion ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.24, delay: reducedMotion ? 0 : 0.05, ease: 'easeOut' }}
              className="space-y-1.5"
            >
              <h3 className="text-sm font-medium">高级设置</h3>
              {tokenFields.map((field) => {
                const invalid = submitted && field.limit === undefined;
                return (
                  <div key={field.id} className="space-y-1.5">
                    <Label htmlFor={field.id}>{field.label}</Label>
                    <Input
                      id={field.id}
                      variant="glass"
                      inputMode="numeric"
                      value={field.value}
                      readOnly={working}
                      onChange={(event) => field.change(event.target.value)}
                      aria-invalid={invalid}
                      aria-describedby={`${field.id}-help${invalid ? ` ${field.id}-error` : ''}`}
                    />
                    <p id={`${field.id}-help`} className="text-xs text-muted-foreground">
                      {field.help}
                    </p>
                    {invalid ? (
                      <p id={`${field.id}-error`} className="text-sm text-destructive">
                        请输入大于 0 的安全整数。
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </m.div>
            <div className="space-y-1.5">
              <h3 className="text-sm font-medium">输入与输出</h3>
              <p className="text-xs text-muted-foreground">Along 支持文本输入与文本输出。</p>
              <Label htmlFor="model-panel-image">图片输入声明</Label>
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
                  variant="glass"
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
              <p id="model-panel-image-help" className="text-xs text-muted-foreground">
                仅记录你的声明，不做图片能力检测；Along 尚未开放图片上传。
              </p>
            </div>
            {tests ? (
              <ModelChecks tests={tests} working={working} configured={isConfigured(provider)} />
            ) : null}
            {submitted && error ? <ErrorNotice message={error} /> : null}
          </Dialog.Body>
          <Dialog.Footer className="border-t border-foreground/10 pt-4">
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={working}
              onClick={onClose}
            >
              取消
            </Button>
            <Button type="submit" variant="solid" disabled={working}>
              {modelId ? '保存' : '添加'}
            </Button>
          </Dialog.Footer>
        </form>
      </Dialog.Content>
    </Dialog>
  );
}
