'use client';

import type { ModelSelection } from '@along/contracts';
import { ArrowRight, Cpu, SlidersHorizontal } from 'lucide-react';
import Link from '@/shell/view/workspace-link';
import { resolveModelReadiness, type ModelReadiness } from '../model/model-readiness';
import { useOptionalModelCatalog } from '../viewmodel/model-catalog-context';

type GuideCopy = {
  title: string;
  description: string;
  actionLabel: string;
};

function copyFor(readiness: Exclude<ModelReadiness, { status: 'ready' }>): GuideCopy {
  switch (readiness.status) {
    case 'no_provider':
      return {
        title: '还没有配置 AI 模型',
        description:
          '连接一个模型服务商（支持 OpenAI、Anthropic、DeepSeek 或本地模型）并设好默认模型后，就可以开始对话与自动任务。',
        actionLabel: '前往配置模型',
      };
    case 'no_default':
      return {
        title: '已添加服务商，还未指定默认模型',
        description: '选择一个默认模型后，助理才能开始回复对话和运行后台整理。',
        actionLabel: '选择默认模型',
      };
    case 'bot_model_unavailable':
      return {
        title: '当前 Bot 指定的模型已不可用',
        description: `所选模型「${readiness.modelId}」已被停用或移除，可为该 Bot 更换模型或在模型设置中恢复服务商。`,
        actionLabel: '查看模型设置',
      };
  }
}

export function ModelSetupGuide({
  readiness,
  compact = false,
  onEditBot,
}: {
  readiness: Exclude<ModelReadiness, { status: 'ready' }>;
  compact?: boolean;
  onEditBot?: () => void;
}) {
  const copy = copyFor(readiness);
  return (
    <div
      role="status"
      data-testid="model-setup-guide"
      data-readiness={readiness.status}
      className={`along-floating-surface along-feedback flex flex-wrap items-center justify-between gap-3 rounded-[20px] ${
        compact ? 'px-3.5 py-2.5' : 'px-4 py-3.5'
      }`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span
          className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-(--along-selection) text-brand-ink"
          aria-hidden="true"
        >
          <Cpu className="size-4" />
        </span>
        <div className="min-w-0 space-y-0.5">
          <p className="text-[13.5px] font-semibold leading-5 text-foreground">{copy.title}</p>
          <p className="text-xs leading-5 text-muted-foreground">{copy.description}</p>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {readiness.status === 'bot_model_unavailable' && onEditBot ? (
          <button
            type="button"
            onClick={onEditBot}
            className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-muted/85 px-3 text-xs font-medium text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
          >
            <SlidersHorizontal className="size-3.5" aria-hidden="true" />
            修改 Bot 模型
          </button>
        ) : null}
        <Link
          href="/models"
          className="along-control inline-flex h-8 items-center gap-1 rounded-full bg-brand px-3.5 text-xs font-medium text-primary-foreground shadow-[0_4px_12px_-4px_color-mix(in_oklab,var(--brand)_55%,transparent)] hover:opacity-92 focus-visible:outline-2 focus-visible:outline-ring"
        >
          {copy.actionLabel}
          <ArrowRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
}

/** Self-contained banner that reads ModelCatalogContext when present and hides once ready. */
export function AccountModelGuideBanner({
  botSelection,
  compact = false,
  onEditBot,
}: {
  botSelection?: ModelSelection | null;
  compact?: boolean;
  onEditBot?: () => void;
}) {
  const catalog = useOptionalModelCatalog();
  if (!catalog || catalog.state !== 'ready') return null;
  const readiness = resolveModelReadiness(catalog.snapshot, botSelection);
  if (readiness.status === 'ready') return null;
  return <ModelSetupGuide readiness={readiness} compact={compact} onEditBot={onEditBot} />;
}
