'use client';

import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { motion } from 'motion/react';
import { CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } from '@along/contracts';
import {
  ArrowUpRight,
  Bell,
  Brain,
  ChevronRight,
  ClipboardList,
  Cpu,
  FolderOpen,
  Globe,
  History,
  ListChecks,
  Monitor,
  Plus,
  RefreshCw,
  Save,
  Server,
  Shield,
  SlidersHorizontal,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Field } from '@lorelum/lumen-ui/components/field';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import { canSetDefault } from '@/features/model-settings/model/model-config';
import { useModelCatalog } from '@/features/model-settings/viewmodel/model-catalog-context';
import { readSkills } from '@/features/skills/model/skill';
import { McpBindingChoices } from './mcp-binding-choices';
import { useHistoryPage } from '@/shared/http/use-page';
import { prepareAvatar } from '@/shared/media/avatar-image';
import { instant, pillSpring, useReducedContentMotion } from '@/shared/ui/content-motion';
import { AvatarPicker } from '@/shared/ui/avatar-picker';
import { ErrorNotice } from '@/shared/ui/page';
import { BotAvatar } from '@/shared/ui/workspace-icons';
import Link from '@/shell/view/workspace-link';
import {
  readBot,
  saveBot,
  type PersonalBot,
  type PersonalBotConfig,
  type SavedPersonalBot,
} from '../model/personal-bot';
import { readWorkspaceRegistration } from '../model/workspace-registration';
import { browserToolId } from '../model/browser-task';
import { useBrowserEnabled } from '../viewmodel/use-browser-enabled';

function isLegacyWebSearch(id: string): boolean {
  return id === 'browser_search_public_web' || id === 'browser_search_public_web_on_demand';
}

const webSearchDisclosure =
  '需要公开资料时，Bot 可从本轮及前文由你提出的公开主题中提炼简短检索词，发送给部署配置的搜索服务。若服务支持网页研究，Bot 还可根据搜索结果继续检索同一公开主题，并读取找到的公开网页。仅发送公开检索词和所选网页的网址，不得发送私密信息或附件内容。当前消息含附件或所选私有资料时不会搜索。请勿让 Bot 搜索敏感信息。';
const webSearchReauthorizationHint =
  '旧版搜索授权已失效。若要允许基于上下文搜索，请重新勾选并保存。';

const toolGroups = [
  {
    title: '提醒',
    Icon: Bell,
    tools: {
      list_tasks: '列出提醒',
      create_reminder: '创建提醒',
      cancel_reminder: '取消提醒',
      list_recurring_reminders: '列出重复提醒',
      create_recurring_reminder: '创建重复提醒',
      update_recurring_reminder: '修改重复提醒',
      cancel_recurring_reminder: '取消重复提醒',
      get_task: '查看单条提醒',
    },
  },
  {
    title: '一次性资料复查',
    Icon: ClipboardList,
    tools: {
      register_followup: '登记到期复查（需读取登记资料，条件成立时站内通知本人）',
      list_followups: '查询本会话的复查',
      cancel_followup: '取消本会话的复查',
    },
  },
  {
    title: '偏好与概览',
    Icon: SlidersHorizontal,
    tools: {
      get_user_prefs: '读取用户偏好',
      set_user_timezone: '设置用户时区',
      read_brief_cards: '读取概览卡片',
    },
  },
  {
    title: '工作区文件',
    Icon: FolderOpen,
    tools: {
      workspace_list: '列出登记资料',
      workspace_grep: '在登记资料中搜索',
      workspace_read: '读取登记资料',
      workspace_propose_replace: '提议修改登记资料',
      workspace_apply_replace: '执行已批准的修改',
      workspace_replace: '修改登记资料',
      workspace_create: '在登记范围内新建文件',
    },
  },
  {
    title: '外部文档',
    Icon: Globe,
    tools: {
      feishu_docx_read: '读取飞书文档',
      learn_docs_search: '搜索公开文档',
      browser_read_public_page: '读取公开网页（需启用浏览器服务）',
      browser_download_public_csv: '下载公开任务表并生成报告（需启用浏览器服务）',
      [CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT]: '允许按需搜索公开网页',
    },
  },
  {
    title: '外部行动（仅限本人授权范围）',
    Icon: Globe,
    tools: {
      email_search_read: '只读检索已授权邮箱（不改变未读或星标）',
      propose_email_send: '起草待核对发送邮件提案（不直接发信，需本人确认）',
      propose_feishu_calendar_event: '起草待核对飞书新建日程提案（无参与人、不发邀请）',
    },
  },
  {
    title: '浏览器任务',
    Icon: Globe,
    tools: {
      [browserToolId]: '允许在我明确启动任务后操作独立浏览器（不使用我的日常浏览器）',
    },
  },
  {
    title: '本机桌面操控',
    Icon: Monitor,
    tools: {
      desktop_use:
        '允许在对话中操控已配对的 Windows 本机桌面（独占工具，需视觉模型且高危动作需本人审批）',
    },
  },
  {
    title: '代码与文件沙箱',
    Icon: Cpu,
    tools: {
      sandbox_run: '允许在无外网隔离沙箱中运行 Python/Node 处理本轮附件或授权资料并导出文件',
    },
  },
  {
    title: '记忆与运行记录',
    Icon: Brain,
    tools: {
      read_run_observation: '回读运行观察',
      recall_memories: '召回记忆',
      read_memory_source: '读取记忆来源',
      remember_memory: '保存记忆',
    },
  },
].map(({ title, Icon, tools }) => ({
  title,
  Icon,
  options: Object.entries(tools).map(([id, label]) => ({ id, label: label!, code: id })),
}));
const knownToolIds = new Set(toolGroups.flatMap(({ options }) => options.map(({ id }) => id)));

const fieldTitle = 'text-xs font-semibold tracking-wide text-foreground/90';
const fieldDescription = 'text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]';
const sectionCardClass =
  'scroll-mt-3 space-y-4 rounded-2xl border border-separator/75 bg-surface/65 p-4.5 shadow-2xs';

function SectionHeader({
  icon: Icon,
  title,
  description,
  badge,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  badge?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2 pb-1">
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          className="grid size-7.5 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand-ink"
          aria-hidden="true"
        >
          <Icon className="size-4" strokeWidth={1.8} />
        </span>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold tracking-tight text-foreground">{title}</h3>
          <p className="text-xs leading-4.5 text-muted-foreground">{description}</p>
        </div>
      </div>
      {badge}
    </div>
  );
}

function PermissionSection({
  title,
  Icon,
  count,
  children,
  countLabel = '已授权',
  nested = false,
  defaultOpen = false,
}: {
  title: string;
  Icon: LucideIcon;
  count: number;
  children: ReactNode;
  countLabel?: string;
  nested?: boolean;
  defaultOpen?: boolean;
}) {
  return (
    <details
      open={defaultOpen || undefined}
      className={`along-disclosure overflow-hidden rounded-xl border transition-colors [&[open]>summary>svg:last-child]:rotate-90 ${
        nested
          ? 'border-separator/60 bg-surface/60'
          : 'border-separator/80 bg-background/70 shadow-2xs'
      }`}
    >
      <summary className="along-control flex min-h-11 cursor-pointer list-none items-center gap-2.5 px-3.5 text-[13.5px] font-medium text-foreground hover:bg-muted/65 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <Icon className="size-4 shrink-0 text-brand-ink" strokeWidth={1.75} aria-hidden="true" />
        <span className="flex-1 truncate">{title}</span>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
            count > 0
              ? 'bg-(--along-selection) text-brand-ink'
              : 'bg-muted/80 text-muted-foreground'
          }`}
        >
          {countLabel} {count}
        </span>
        <ChevronRight
          className="size-4 shrink-0 text-muted-foreground transition-[rotate] duration-(--along-motion-fast) ease-(--along-motion-ease)"
          aria-hidden="true"
        />
      </summary>
      <div className="space-y-2 border-t border-separator/65 p-2.5">{children}</div>
    </details>
  );
}

/**
 * Daily-use capabilities pre-selected for newly created Bots only.
 * Existing saved Bots always keep their persisted `tool_ids` untouched.
 */
export const DEFAULT_NEW_BOT_CORE_TOOL_IDS = [
  'list_tasks',
  'get_task',
  'create_reminder',
  'cancel_reminder',
  'list_recurring_reminders',
  'create_recurring_reminder',
  'update_recurring_reminder',
  'cancel_recurring_reminder',
  'get_user_prefs',
  'set_user_timezone',
  'read_brief_cards',
  'recall_memories',
  'read_memory_source',
  'remember_memory',
  'read_run_observation',
  CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT,
  'browser_read_public_page',
] as const;

export function defaultNewBotToolIds(browserEnabled: boolean): string[] {
  return browserEnabled
    ? [...DEFAULT_NEW_BOT_CORE_TOOL_IDS, browserToolId]
    : [...DEFAULT_NEW_BOT_CORE_TOOL_IDS];
}

const defaultConfig: PersonalBotConfig = {
  name: '通用助理',
  introduction: '帮你梳理想法、整理信息和起草内容。',
  role: '你是一名通用个人助理。',
  instructions: '先给出简明结论，再补充必要细节。遇到会影响结果的关键信息缺失时，先提问。',
  model_selection: null,
  tool_ids: [],
  workspace_ids: [],
};

async function readWorkspaceChoices(_cursor: string | null, signal: AbortSignal) {
  return { items: await readWorkspaceRegistration(signal), nextCursor: null };
}

function ScopeChoices({
  title,
  options,
  selected,
  onChange,
}: {
  title: string;
  options: { id: string; label: string; code?: string; description?: string }[];
  selected: string[];
  onChange: (values: string[]) => void;
}) {
  const groupId = useId();
  return (
    <fieldset className="space-y-1">
      <legend className="sr-only">{title}</legend>
      {options.map(({ id, label, code, description }) => {
        const inputId = `${groupId}-${id}`;
        const descriptionId = description ? `${inputId}-description` : undefined;
        const checked = selected.includes(id);
        return (
          <Fragment key={id}>
            <label
              htmlFor={inputId}
              className={`flex min-h-10 cursor-pointer items-start gap-3 rounded-xl px-2.5 py-2 text-[13px] transition-colors [overflow-wrap:anywhere] ${
                checked ? 'bg-(--along-selection)/45 text-foreground' : 'hover:bg-muted/65'
              }`}
            >
              <Checkbox
                id={inputId}
                className="mt-0.5 shrink-0"
                checked={checked}
                aria-describedby={descriptionId}
                onCheckedChange={(next) =>
                  onChange(next ? [...selected, id] : selected.filter((value) => value !== id))
                }
              />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="block leading-5 font-medium text-foreground/95">{label}</span>
                {code ? (
                  <span className="inline-block rounded-md bg-muted/75 px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-muted-foreground">
                    {code}
                  </span>
                ) : null}
              </span>
            </label>
            {description ? (
              <p
                id={descriptionId}
                className="mx-2.5 mb-2 rounded-xl border border-separator/60 bg-muted/35 px-3 py-2 text-[11.5px] leading-5 text-muted-foreground [overflow-wrap:anywhere]"
              >
                {description}
              </p>
            ) : null}
          </Fragment>
        );
      })}
    </fieldset>
  );
}

export function PersonalBotSettings({
  bot,
  inDialog = true,
  initialSection = 'identity',
  onClose,
  onSaved,
}: {
  bot: PersonalBot | null;
  inDialog?: boolean;
  initialSection?: 'identity' | 'brain' | 'capabilities';
  onClose: () => void;
  onSaved: (bot: SavedPersonalBot) => void;
}) {
  const reduced = useReducedContentMotion();
  const formId = useId();
  const botId = bot?.id ?? null;
  const browserEnabled = useBrowserEnabled();
  const toolIdsTouched = useRef(false);
  const [draft, setDraft] = useState<PersonalBotConfig>(() =>
    bot
      ? bot.config
      : {
          ...defaultConfig,
          tool_ids: defaultNewBotToolIds(browserEnabled),
        },
  );
  const [base, setBase] = useState<PersonalBot | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [readRevision, setReadRevision] = useState(0);
  const loading = Boolean(botId && !base && !readError);
  const [saving, setSaving] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(true);
  const requestClose = () => {
    if (request.current) return;
    if (inDialog) setDialogOpen(false);
    else onClose();
  };
  const [error, setError] = useState<string | null>(null);
  const [preparingAvatar, setPreparingAvatar] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [activeNav, setActiveNav] = useState<'identity' | 'brain' | 'capabilities'>(initialSection);
  const request = useRef<AbortController | null>(null);
  const createAttempt = useRef<{ draft: PersonalBotConfig; key: string } | null>(null);
  const scrollContainerRef = useRef<HTMLFormElement | null>(null);
  const identityRef = useRef<HTMLElement | null>(null);
  const brainRef = useRef<HTMLElement | null>(null);
  const capabilitiesRef = useRef<HTMLElement | null>(null);
  const scrolledInitialSection = useRef(false);
  const catalog = useModelCatalog();
  const workspaces = useHistoryPage('bot-workspace-choices', readWorkspaceChoices);
  const skills = useHistoryPage('bot-skill-choices', readSkills);
  useEffect(() => () => request.current?.abort(), []);

  // Scroll ONLY the inner form container — never `scrollIntoView()`, which also
  // mutates scrollTop on `overflow: hidden` ancestors like Dialog.Content and pushes
  // the dialog header/footer out of place.
  const scrollSection = useCallback(
    (section: 'identity' | 'brain' | 'capabilities', smooth: boolean) => {
      const container = scrollContainerRef.current;
      const target =
        section === 'identity'
          ? identityRef.current
          : section === 'brain'
            ? brainRef.current
            : capabilitiesRef.current;
      if (!container || !target) return;
      const top =
        target.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop -
        16;
      container.scrollTo?.({
        top: Math.max(0, top),
        behavior: smooth && !reduced ? 'smooth' : 'auto',
      });
    },
    [reduced],
  );
  // When creating a new Bot, automatically append `browser_use` once async browser-readiness
  // resolves true — unless the user has already manually modified permission checkboxes.
  useEffect(() => {
    if (botId || !browserEnabled || toolIdsTouched.current) return;
    setDraft((current) =>
      current.tool_ids.includes(browserToolId)
        ? current
        : { ...current, tool_ids: [...current.tool_ids, browserToolId] },
    );
  }, [botId, browserEnabled]);
  useEffect(() => {
    if (loading || scrolledInitialSection.current || initialSection === 'identity') return;
    scrolledInitialSection.current = true;
    scrollSection(initialSection, true);
  }, [initialSection, loading, scrollSection]);
  const refreshModels = catalog.refresh;
  useEffect(() => {
    void refreshModels();
  }, [refreshModels]);
  useEffect(() => {
    if (!botId) return;
    const controller = new AbortController();
    void readBot(botId, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted && value) {
          setBase(value);
          setDraft(value.config);
        }
      },
      (failure: unknown) => {
        if (!controller.signal.aborted)
          setReadError(failure instanceof Error ? failure.message : '设置读取失败。');
      },
    );
    return () => controller.abort();
  }, [botId, readRevision]);

  function reload() {
    setBase(null);
    setReadError(null);
    setError(null);
    setReadRevision((value) => value + 1);
  }

  function setValue<K extends keyof PersonalBotConfig>(field: K, value: PersonalBotConfig[K]) {
    setDraft((current) => ({ ...current, [field]: value }));
  }

  function jumpTo(section: 'identity' | 'brain' | 'capabilities') {
    setActiveNav(section);
    scrollSection(section, true);
  }

  async function chooseAvatar(file: File) {
    setPreparingAvatar(true);
    setAvatarError(null);
    try {
      setValue('avatar', await prepareAvatar(file));
    } catch (failure) {
      setAvatarError(
        failure instanceof Error && failure.name === 'Error'
          ? failure.message
          : '无法读取这张图片。',
      );
    } finally {
      setPreparingAvatar(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || preparingAvatar || (botId && !base) || !draft.name.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setError(null);
    setSaving(true);
    try {
      if (!base && createAttempt.current?.draft !== draft)
        createAttempt.current = { draft, key: crypto.randomUUID() };
      const saved = await saveBot(
        base,
        { ...draft, name: draft.name.trim() },
        controller.signal,
        undefined,
        createAttempt.current?.key,
      );
      if (!controller.signal.aborted) onSaved(saved);
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : '保存 Bot 失败。');
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setSaving(false);
      }
    }
  }

  const modelValue = draft.model_selection
    ? JSON.stringify([draft.model_selection.provider_id, draft.model_selection.model_id])
    : '';
  const models =
    catalog.state === 'ready'
      ? catalog.snapshot.items
          .filter((provider) => canSetDefault(provider, null))
          .flatMap((provider) =>
            provider.models.map((model_id) => ({
              key: JSON.stringify([provider.id, model_id]),
              label: `${provider.name} · ${model_id}`,
              value: { provider_id: provider.id, model_id },
            })),
          )
      : [];
  const workspaceOptions = workspaces.state.items.map((item) => ({
    id: item.workspace_id,
    label: item.label,
  }));
  const missingWorkspaces = draft.workspace_ids.filter(
    (id) => !workspaceOptions.some((item) => item.id === id),
  );
  const legacyWebSearchCount = draft.tool_ids.filter(isLegacyWebSearch).length;
  const contextualWebSearch = draft.tool_ids.includes(CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT);
  const visibleToolGroups = toolGroups.filter(({ options }) =>
    options.every(
      ({ id }) => id !== browserToolId || browserEnabled || draft.tool_ids.includes(id),
    ),
  );
  const unknownTools = draft.tool_ids.filter(
    (id) => !isLegacyWebSearch(id) && !knownToolIds.has(id),
  );
  const assignedSkills = draft.skill_ids ?? [];
  const skillOptions = skills.state.items.filter(
    (item) => !item.disabled_at || assignedSkills.includes(item.id),
  );
  const missingSkills = assignedSkills.filter((id) => !skillOptions.some((item) => item.id === id));
  const grantedCapabilitiesCount =
    draft.tool_ids.length + draft.workspace_ids.length - legacyWebSearchCount;
  const previewName = draft.name.trim() || (bot ? bot.config.name : '新 Bot');
  const previewIntro =
    draft.introduction.trim() ||
    (bot
      ? '定制此 Bot 的形象、角色、默认模型与能力范围。'
      : '通用助理配置已预填，可直接使用或按需调整。');

  const navItems = [
    { id: 'identity' as const, label: '基本资料', icon: Sparkles, count: null },
    { id: 'brain' as const, label: '角色与模型', icon: Cpu, count: null },
    {
      id: 'capabilities' as const,
      label: '权限与技能',
      icon: Shield,
      count: grantedCapabilitiesCount + assignedSkills.length,
    },
  ];

  const form = (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Compact section jump pills */}
      {!loading && !readError ? (
        <div
          className="flex shrink-0 items-center gap-1.5 border-b border-separator/60 bg-background/55 px-6 py-2.5"
          role="tablist"
          aria-label="配置分区"
        >
          {navItems.map(({ id, label, icon: Icon, count }) => {
            const active = activeNav === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => jumpTo(id)}
                className={`along-control relative inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                  active
                    ? 'text-brand-ink'
                    : 'text-muted-foreground hover:bg-muted/75 hover:text-foreground'
                }`}
              >
                {active ? (
                  <motion.span
                    layoutId="along-bot-settings-nav-pill"
                    transition={reduced ? instant : pillSpring}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-full bg-(--along-selection) shadow-2xs"
                  />
                ) : null}
                <Icon className="relative z-10 size-3.5 shrink-0" aria-hidden="true" />
                <span className="relative z-10">{label}</span>
                {count !== null && count > 0 ? (
                  <span className="relative z-10 rounded-full bg-background/70 px-1.5 py-0.2 font-mono text-[10px] leading-4 tabular-nums">
                    {count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col">
        {loading ? (
          <div className="flex flex-1 flex-col justify-center gap-3 px-6 py-8">
            <div className="h-24 animate-pulse rounded-2xl bg-muted/55" />
            <div className="h-32 animate-pulse rounded-2xl bg-muted/45" />
            <p role="status" className="text-center text-xs text-muted-foreground">
              正在读取 Bot 设置…
            </p>
          </div>
        ) : null}
        {readError ? (
          <div className="px-6 py-5">
            <ErrorNotice message={readError}>
              <Button type="button" variant="glass" color="default" onClick={reload}>
                重新读取设置
              </Button>
            </ErrorNotice>
          </div>
        ) : null}
        <form
          ref={scrollContainerRef}
          id={formId}
          className="along-thin-scroll min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-6 py-5"
          onSubmit={(event) => void submit(event)}
        >
          <fieldset
            disabled={saving || Boolean(botId && !base)}
            hidden={Boolean(botId && !base)}
            className="min-w-0 space-y-5"
          >
            {/* Section 1: Identity & Avatar */}
            <section ref={identityRef} className={sectionCardClass}>
              <SectionHeader
                icon={Sparkles}
                title="基本资料"
                description="设定 Bot 的名称、头像与展示简介，用于侧栏和欢迎页识别。"
              />
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
                <div className="flex shrink-0 flex-col items-center gap-2.5 rounded-2xl border border-separator/70 bg-background/65 px-3.5 py-3.5 sm:w-36">
                  <div className="along-hero-aura">
                    <BotAvatar
                      id={botId ?? 'new-bot'}
                      avatar={draft.avatar}
                      className="size-15 shadow-xs"
                    />
                  </div>
                  <div className="flex flex-wrap justify-center">
                    <AvatarPicker
                      hasAvatar={Boolean(draft.avatar)}
                      disabled={preparingAvatar || saving}
                      onSelect={(file) => void chooseAvatar(file)}
                      onRemove={() => {
                        setValue('avatar', undefined);
                        setAvatarError(null);
                      }}
                    />
                  </div>
                  {avatarError ? (
                    <p role="alert" className="text-center text-[11px] leading-4 text-destructive">
                      {avatarError}
                    </p>
                  ) : null}
                </div>

                <div className="min-w-0 flex-1 space-y-3.5">
                  <Field>
                    <Field.Label htmlFor={`${formId}-name`} className={fieldTitle}>
                      名称
                    </Field.Label>
                    <Input
                      id={`${formId}-name`}
                      required
                      maxLength={200}
                      placeholder="例如：通用助理、研报搭档、写作编辑"
                      value={draft.name}
                      onChange={(event) => setValue('name', event.target.value)}
                    />
                  </Field>
                  <Field>
                    <Field.Label htmlFor={`${formId}-introduction`} className={fieldTitle}>
                      简介
                    </Field.Label>
                    <Textarea
                      id={`${formId}-introduction`}
                      className="w-full"
                      maxLength={2000}
                      rows={2}
                      placeholder="一句话说明这个 Bot 擅长帮你处理什么"
                      value={draft.introduction}
                      onChange={(event) => setValue('introduction', event.target.value)}
                    />
                  </Field>
                </div>
              </div>
            </section>

            {/* Section 2: Role, Instructions & Model */}
            <section ref={brainRef} className={sectionCardClass}>
              <SectionHeader
                icon={Cpu}
                title="角色与模型"
                description="决定 Bot 的底层推理模型、人设定位和长期遵循的回复习惯。"
              />
              <Field className="rounded-xl border border-separator/70 bg-background/70 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Field.Label id={`${formId}-model-label`} className={fieldTitle}>
                    默认模型
                  </Field.Label>
                  {!modelValue &&
                  catalog.state === 'ready' &&
                  catalog.snapshot.default_selection ? (
                    <span className="rounded-full bg-(--along-selection) px-2 py-0.5 font-mono text-[11px] font-medium text-brand-ink">
                      当前继承 · {catalog.snapshot.default_selection.model_id}
                    </span>
                  ) : null}
                </div>
                <Select
                  value={modelValue}
                  disabled={saving}
                  onValueChange={(value) =>
                    setValue(
                      'model_selection',
                      models.find((model) => model.key === value)?.value ?? null,
                    )
                  }
                >
                  <Select.Trigger aria-labelledby={`${formId}-model-label`} className="w-full">
                    <Select.Value>
                      {modelValue
                        ? (models.find(({ key }) => key === modelValue)?.label ??
                          `${draft.model_selection?.model_id}（当前不可选）`)
                        : '继承账户默认模型'}
                    </Select.Value>
                  </Select.Trigger>
                  <Select.Content alignItemWithTrigger={false}>
                    <Select.Item value="">继承账户默认模型</Select.Item>
                    {models.map((model) => (
                      <Select.Item key={model.key} value={model.key}>
                        {model.label}
                      </Select.Item>
                    ))}
                  </Select.Content>
                </Select>
                {!modelValue && catalog.state === 'ready' ? (
                  <Field.Description className={fieldDescription}>
                    {catalog.snapshot.default_selection ? (
                      `当前默认模型为 ${catalog.snapshot.default_selection.model_id}。`
                    ) : (
                      <>
                        账户还未设置默认模型，可以先创建 Bot，配置模型后再发送消息。{' '}
                        <Link
                          href="/models"
                          className="font-medium text-brand-ink underline underline-offset-4 hover:opacity-80"
                        >
                          前往配置模型
                        </Link>
                      </>
                    )}
                  </Field.Description>
                ) : null}
                {catalog.state === 'loading' ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    正在读取可选模型…
                  </p>
                ) : null}
                {catalog.error ? (
                  <ErrorNotice message={catalog.error}>
                    <Button
                      type="button"
                      variant="glass"
                      color="default"
                      onClick={() => void catalog.refresh()}
                    >
                      重新读取模型
                    </Button>
                  </ErrorNotice>
                ) : null}
              </Field>

              {(
                [
                  [
                    'role',
                    '角色说明',
                    4000,
                    2,
                    '定义它的身份和擅长领域，例如：你是一名严谨的产品技术助理。',
                  ],
                  [
                    'instructions',
                    '行为指令',
                    16000,
                    4,
                    '定义回答风格、输出结构和追问原则，例如：先给结论，再列依据。',
                  ],
                ] as const
              ).map(([field, label, maxLength, rows, placeholder]) => (
                <Field key={field}>
                  <Field.Label htmlFor={`${formId}-${field}`} className={fieldTitle}>
                    {label}
                  </Field.Label>
                  <Textarea
                    id={`${formId}-${field}`}
                    className="w-full leading-6"
                    maxLength={maxLength}
                    rows={rows}
                    placeholder={placeholder}
                    value={draft[field]}
                    onChange={(event) => setValue(field, event.target.value)}
                  />
                </Field>
              ))}
            </section>

            {/* Section 3: Capabilities, Workspaces & Skills */}
            <section ref={capabilitiesRef} className={sectionCardClass}>
              <SectionHeader
                icon={Shield}
                title="权限与技能"
                description="精细控制此 Bot 可调用的工具、可访问的资料目录以及可用技能。"
                badge={
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded-full border border-separator/80 bg-background/70 px-2.5 py-0.5 text-[11px] font-medium text-secondary-foreground tabular-nums">
                      工具与资料 {grantedCapabilitiesCount}
                    </span>
                    <span className="rounded-full border border-separator/80 bg-background/70 px-2.5 py-0.5 text-[11px] font-medium text-secondary-foreground tabular-nums">
                      技能 {assignedSkills.length}
                    </span>
                  </div>
                }
              />

              <div className="space-y-2.5">
                <PermissionSection
                  title="高级权限"
                  Icon={Shield}
                  count={grantedCapabilitiesCount}
                  defaultOpen={initialSection === 'capabilities'}
                >
                  <p className={`${fieldDescription} px-2 py-1`}>
                    {botId
                      ? '按需开启工具和资料，修改仅作用于当前 Bot 且仍受账户权限限制。'
                      : '新建 Bot 已默认预选日常常用能力，可按需增减；启用后仍受账户权限限制。'}
                  </p>
                  {visibleToolGroups.map(({ title, Icon, options }) => (
                    <PermissionSection
                      key={title}
                      title={title}
                      Icon={Icon}
                      nested
                      count={options.filter(({ id }) => draft.tool_ids.includes(id)).length}
                    >
                      <ScopeChoices
                        title={title}
                        options={options.map((option) =>
                          option.id === CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT
                            ? {
                                ...option,
                                description:
                                  legacyWebSearchCount > 0 && !contextualWebSearch
                                    ? `${webSearchDisclosure} ${webSearchReauthorizationHint}`
                                    : webSearchDisclosure,
                              }
                            : option,
                        )}
                        selected={draft.tool_ids}
                        onChange={(values) => {
                          toolIdsTouched.current = true;
                          setValue(
                            'tool_ids',
                            !contextualWebSearch &&
                              values.includes(CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT)
                              ? values.filter((id) => !isLegacyWebSearch(id))
                              : values,
                          );
                        }}
                      />
                    </PermissionSection>
                  ))}
                  {unknownTools.length ? (
                    <PermissionSection
                      title="已保存的其他工具"
                      Icon={History}
                      nested
                      count={unknownTools.length}
                    >
                      <ScopeChoices
                        title="已保存的其他工具"
                        options={unknownTools.map((id) => ({
                          id,
                          label: `${id}（不在当前可选列表）`,
                        }))}
                        selected={draft.tool_ids}
                        onChange={(values) => {
                          toolIdsTouched.current = true;
                          setValue('tool_ids', values);
                        }}
                      />
                    </PermissionSection>
                  ) : null}
                  <PermissionSection
                    title="已登记资料"
                    Icon={ListChecks}
                    nested
                    count={draft.workspace_ids.length}
                  >
                    <ScopeChoices
                      title="允许使用的已登记资料"
                      options={[
                        ...workspaceOptions,
                        ...missingWorkspaces.map((id) => ({
                          id,
                          label: `${id}（不在当前可选列表）`,
                        })),
                      ]}
                      selected={draft.workspace_ids}
                      onChange={(values) => setValue('workspace_ids', values)}
                    />
                    {workspaces.state.reading ? (
                      <p role="status" className="px-2 text-xs text-muted-foreground">
                        正在读取资料登记…
                      </p>
                    ) : null}
                    {workspaces.state.error ? (
                      <ErrorNotice message={workspaces.state.error}>
                        <Button
                          type="button"
                          variant="glass"
                          color="default"
                          onClick={() => void workspaces.read(true)}
                        >
                          重新读取资料登记
                        </Button>
                      </ErrorNotice>
                    ) : null}
                    {workspaces.state.loaded && !workspaceOptions.length ? (
                      <p className="px-2 py-1 text-xs text-muted-foreground">
                        账户目前没有可选的资料登记。
                      </p>
                    ) : null}
                  </PermissionSection>
                </PermissionSection>

                <PermissionSection
                  title="远程 MCP 工具"
                  Icon={Server}
                  count={(draft.mcp_bindings ?? []).reduce(
                    (sum, binding) => sum + binding.allowed_tools.length,
                    0,
                  )}
                >
                  <McpBindingChoices
                    bindings={draft.mcp_bindings ?? []}
                    onChange={(bindings) => setValue('mcp_bindings', bindings)}
                  />
                </PermissionSection>
                <PermissionSection
                  title="技能"
                  Icon={Sparkles}
                  count={assignedSkills.length}
                  countLabel="已分配"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 px-2 py-0.5">
                    <span className="text-xs text-muted-foreground">分配后可在对话中按需调用</span>
                    <div className="flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="clear"
                        color="default"
                        size="icon"
                        disabled={skills.state.reading}
                        onClick={() => void skills.read(true)}
                        aria-label="刷新技能列表"
                        title="刷新技能"
                        className="along-control size-7 rounded-lg text-muted-foreground hover:text-foreground"
                      >
                        <RefreshCw
                          className={`size-3.5 ${skills.state.reading ? 'along-spinner' : ''}`}
                          aria-hidden="true"
                        />
                      </Button>
                      <Link
                        href="/skills"
                        className="along-control inline-flex h-7 items-center gap-1 rounded-lg border border-separator/80 bg-surface/80 px-2.5 text-xs font-medium text-brand-ink hover:border-brand/40 hover:bg-(--along-selection)/50"
                      >
                        管理技能
                        <ArrowUpRight className="size-3" aria-hidden="true" />
                      </Link>
                    </div>
                  </div>
                  {skills.state.error ? <ErrorNotice message={skills.state.error} /> : null}
                  {!skills.state.loaded && skills.state.reading ? (
                    <div
                      role="status"
                      aria-label="正在加载技能"
                      className="along-pulse space-y-2 rounded-xl border border-separator/70 bg-muted/25 p-3"
                    >
                      <div className="h-3.5 w-32 rounded-md bg-muted/70" />
                      <div className="h-3 w-48 rounded-md bg-muted/50" />
                    </div>
                  ) : null}
                  <ScopeChoices
                    title="分配给此 Bot 的技能"
                    options={[
                      ...skillOptions.map((item) => ({
                        id: item.id,
                        label: `${item.name}${item.disabled_at ? '（已停用）' : ''}`,
                        description: item.description,
                      })),
                      ...missingSkills.map((id) => ({
                        id,
                        label: `已分配技能 ${id}（已下线，可移除）`,
                      })),
                    ]}
                    selected={assignedSkills}
                    onChange={(values) => setValue('skill_ids', values)}
                  />
                  {skills.state.loaded &&
                  !skills.state.nextCursor &&
                  !skillOptions.length &&
                  !missingSkills.length &&
                  !skills.state.error ? (
                    <div className="rounded-xl border border-dashed border-separator/80 px-3.5 py-4 text-center text-xs text-muted-foreground">
                      还没有可分配的技能，前往{' '}
                      <Link
                        href="/skills"
                        className="font-medium text-brand-ink underline underline-offset-4"
                      >
                        技能
                      </Link>{' '}
                      创建后即可勾选。
                    </div>
                  ) : null}
                  {skills.state.nextCursor ? (
                    <div className="flex justify-center pt-1">
                      <Button
                        type="button"
                        variant="glass"
                        color="default"
                        size="sm"
                        disabled={skills.state.reading}
                        onClick={() => void skills.read(false)}
                        className="along-control h-7 rounded-lg! px-3! text-xs"
                      >
                        加载更多
                      </Button>
                    </div>
                  ) : null}
                </PermissionSection>
              </div>
            </section>
          </fieldset>
        </form>

        {/* Sticky frosted footer */}
        <div className="shrink-0 space-y-3 border-t border-separator/70 bg-background/80 px-6 py-3.5 backdrop-blur-md">
          {error ? (
            <ErrorNotice message={error}>
              {botId ? (
                <Button type="button" variant="clear" color="default" onClick={reload}>
                  放弃未保存的修改并重新读取
                </Button>
              ) : null}
            </ErrorNotice>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="hidden text-xs text-muted-foreground sm:block">
              {bot
                ? '修改仅作用于当前 Bot，不影响其他 Bot。'
                : '创建后将自动准备该 Bot 的首轮问候。'}
            </p>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="clear"
                color="default"
                className="rounded-full px-4"
                disabled={saving}
                onClick={requestClose}
              >
                取消
              </Button>
              <Button
                type="submit"
                form={formId}
                variant="solid"
                className="along-primary-action rounded-full px-5"
                disabled={
                  saving || preparingAvatar || Boolean(botId && !base) || !draft.name.trim()
                }
              >
                {bot ? (
                  <Save className="size-4" aria-hidden="true" />
                ) : (
                  <Plus className="size-4" aria-hidden="true" />
                )}
                {saving ? '正在保存…' : bot ? '保存设置' : '创建 Bot'}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  if (!inDialog) {
    return (
      <section
        aria-labelledby={`${formId}-title`}
        className="flex min-h-0 flex-1 flex-col border-t border-separator bg-surface"
      >
        <div className="shrink-0 border-b border-separator/70 px-6 py-4">
          <h2 id={`${formId}-title`} className="font-semibold">
            创建 Bot
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">通用助理配置已填好，可直接创建。</p>
        </div>
        {form}
      </section>
    );
  }

  return (
    <Dialog
      open={dialogOpen}
      onOpenChange={(open) => {
        if (!open && !request.current) setDialogOpen(false);
      }}
      onOpenChangeComplete={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Content
        material="panel"
        data-testid="bot-settings-panel"
        className="along-dialog-surface along-dialog-form flex max-h-[88dvh] w-[min(44rem,calc(100vw-2rem))] max-w-2xl flex-col gap-0 overflow-clip rounded-3xl border border-separator/90 p-0 shadow-2xl"
      >
        <Dialog.Header className="along-account-hero shrink-0 border-b border-separator/70 px-6 py-4.5">
          <div className="flex items-center gap-3.5 pr-7">
            <div className="shrink-0 rounded-full ring-2 ring-brand/25 ring-offset-2 ring-offset-surface">
              <BotAvatar
                id={bot?.id ?? 'new-bot'}
                avatar={draft.avatar}
                className="size-11 shadow-2xs"
              />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <Dialog.Title className="truncate text-base font-semibold tracking-tight">
                  {bot ? previewName : '创建新 Bot'}
                </Dialog.Title>
                <span className="inline-flex items-center rounded-full bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                  {bot ? '编辑配置' : '专属助理'}
                </span>
              </div>
              <Dialog.Description className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                {previewIntro}
              </Dialog.Description>
            </div>
          </div>
        </Dialog.Header>
        {form}
      </Dialog.Content>
    </Dialog>
  );
}
