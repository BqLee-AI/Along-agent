'use client';

import { MissingBotPermissionSchema, type MissingBotPermission } from '@along/contracts';
import { Shield, SlidersHorizontal } from 'lucide-react';
import { z } from 'zod';
import { ApiReadError } from '@/shared/http/client';

const MissingPermissionRejectionDetailsSchema = z
  .object({
    reason: z.literal('BOT_TOOL_PERMISSION_REQUIRED'),
    missing_permissions: z.array(MissingBotPermissionSchema).min(1).max(8),
  })
  .passthrough();

/**
 * Extracts structured missing Bot tool permissions from an explicit 403 admission rejection.
 * Returns `null` for all unrelated HTTP or network errors so stale banners never leak.
 */
export function extractMissingPermissionRejection(failure: unknown): MissingBotPermission[] | null {
  if (!(failure instanceof ApiReadError) || failure.status !== 403 || !failure.details) {
    return null;
  }
  const parsed = MissingPermissionRejectionDetailsSchema.safeParse(failure.details);
  return parsed.success ? parsed.data.missing_permissions : null;
}

/**
 * Filters a Run's reported missing permissions against the live Bot configuration so that
 * enabling and saving the requested capability immediately dismisses the guidance banner.
 */
export function filterUnresolvedMissingPermissions(
  permissions: readonly MissingBotPermission[],
  botConfig: { tool_ids: readonly string[]; workspace_ids: readonly string[] },
): MissingBotPermission[] {
  if (!permissions.length) return [];
  const grantedTools = new Set(botConfig.tool_ids);
  return permissions.filter((item) => {
    if (item.tool_id === 'workspace_read') {
      return !grantedTools.has('workspace_read') || botConfig.workspace_ids.length === 0;
    }
    return !grantedTools.has(item.tool_id);
  });
}

export function BotPermissionGuideBanner({
  permissions,
  compact = false,
  onEditBot,
}: {
  permissions: readonly MissingBotPermission[];
  compact?: boolean;
  onEditBot?: () => void;
}) {
  if (!permissions.length || !onEditBot) return null;
  const labels = permissions.map((item) => item.label).join('、');
  return (
    <div
      role="status"
      data-testid="bot-permission-guide"
      className={`along-floating-surface along-feedback flex flex-wrap items-center justify-between gap-3 rounded-[20px] ${
        compact ? 'px-3.5 py-2.5' : 'px-4 py-3.5'
      }`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span
          className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-full bg-(--along-selection) text-brand-ink"
          aria-hidden="true"
        >
          <Shield className="size-4" />
        </span>
        <div className="min-w-0 space-y-0.5">
          <p className="text-[13.5px] font-semibold leading-5 text-foreground">
            当前 Bot 尚未开启所需权限
          </p>
          <p className="text-xs leading-5 text-muted-foreground">
            本次请求需要「{labels}」权限，开启并保存后即可直接执行；未授权前助理不会代为执行。
          </p>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onEditBot}
          data-testid="open-bot-permission-settings"
          className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-brand px-3.5 text-xs font-medium text-primary-foreground shadow-[0_4px_12px_-4px_color-mix(in_oklab,var(--brand)_55%,transparent)] hover:opacity-92 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          前往 Bot 设置开启权限
        </button>
      </div>
    </div>
  );
}
