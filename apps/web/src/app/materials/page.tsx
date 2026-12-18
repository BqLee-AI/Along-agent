'use client';

import { ArrowUpRight, FolderKanban, FolderOpen, Paperclip, ShieldCheck } from 'lucide-react';
import { OfficeMaterials } from '@/features/conversations/view/office-materials';
import Link from '@/shell/view/workspace-link';

export default function MaterialsPage() {
  return (
    <div className="along-stagger w-full min-w-0 max-w-3xl space-y-6 pb-4 [overflow-wrap:anywhere]">
      {/* Page title (keep exact h1 "资料" with tabIndex=-1 for settings focus management) */}
      <div>
        <h1 tabIndex={-1} className="type-title-lg text-foreground focus:outline-none">
          资料
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">
          管理助理可访问的本地受管目录、对话附件与离线办公处理工具
        </p>
      </div>

      {/* Elevated overview banner */}
      <section
        aria-label="资料边界概览"
        className="along-account-hero relative overflow-hidden rounded-[22px] border border-border/75 p-5"
      >
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-3.5">
            <span
              className="grid size-11 shrink-0 place-items-center rounded-2xl bg-brand text-primary-foreground shadow-xs"
              aria-hidden="true"
            >
              <FolderOpen className="size-5" strokeWidth={1.9} />
            </span>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">受管资料与本地处理</h2>
                <span className="inline-flex items-center gap-1 rounded-full bg-surface/85 px-2.5 py-0.5 text-[11px] font-medium text-brand-ink shadow-2xs">
                  <ShieldCheck className="size-3" aria-hidden="true" />
                  仅限授权路径
                </span>
              </div>
              <p className="text-xs leading-5 text-secondary-foreground">
                助理仅在明确登记的工作区或当次对话附件范围内读写文件；下方的办公工具均在浏览器本地解析。
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Material entry points: Workspace Registration & Chat Attachments */}
      <section aria-labelledby="material-sources-heading" className="space-y-3">
        <h2
          id="material-sources-heading"
          className="type-label-sm px-1 tracking-wide text-muted-foreground"
        >
          资料入口
        </h2>
        <div className="along-stagger grid grid-cols-1 gap-3.5 sm:grid-cols-2">
          <Link
            href="/account?section=workspace"
            className="along-account-tile group flex min-w-0 flex-col justify-between gap-4 rounded-2xl border border-separator/90 bg-surface p-4.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <div className="flex items-start justify-between gap-3">
              <span
                className="grid size-10 shrink-0 place-items-center rounded-xl bg-(--along-selection)/80 text-brand-ink transition-transform duration-200 group-hover:scale-105"
                aria-hidden="true"
              >
                <FolderKanban className="size-5" strokeWidth={1.9} />
              </span>
              <ArrowUpRight
                className="size-4 shrink-0 text-muted-foreground/70 transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-brand-ink"
                aria-hidden="true"
              />
            </div>
            <div className="space-y-1">
              <h3 className="type-title-sm text-foreground">工作区登记</h3>
              <p className="text-xs leading-5 text-muted-foreground">
                查看本机已登记的受管目录以及可读、可写路径授权范围。
              </p>
            </div>
          </Link>

          <Link
            href="/conversations?surface=chat"
            className="along-account-tile group flex min-w-0 flex-col justify-between gap-4 rounded-2xl border border-separator/90 bg-surface p-4.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <div className="flex items-start justify-between gap-3">
              <span
                className="grid size-10 shrink-0 place-items-center rounded-xl bg-(--along-selection)/80 text-brand-ink transition-transform duration-200 group-hover:scale-105"
                aria-hidden="true"
              >
                <Paperclip className="size-5" strokeWidth={1.9} />
              </span>
              <ArrowUpRight
                className="size-4 shrink-0 text-muted-foreground/70 transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-brand-ink"
                aria-hidden="true"
              />
            </div>
            <div className="space-y-1">
              <h3 className="type-title-sm text-foreground">聊天附件</h3>
              <p className="text-xs leading-5 text-muted-foreground">
                前往对话界面，直接随消息发送本地文档或表格让助理协作阅读。
              </p>
            </div>
          </Link>
        </div>
      </section>

      {/* Local office tools (Summary + Task Comparison) */}
      <OfficeMaterials />
    </div>
  );
}
