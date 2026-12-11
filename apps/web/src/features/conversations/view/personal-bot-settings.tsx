'use client';

import { Fragment, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } from '@along/contracts';
import {
  Bell,
  Brain,
  ChevronRight,
  ClipboardList,
  FileText,
  FolderOpen,
  Globe,
  History,
  ListChecks,
  Plus,
  Save,
  Shield,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Field } from '@lorelum/lumen-ui/components/field';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import { useModelCatalog } from '@/features/model-settings/viewmodel/model-catalog-context';
import { readSkills } from '@/features/skills/model/skill';
import { useHistoryPage } from '@/shared/http/use-page';
import { prepareAvatar } from '@/shared/ui/avatar-image';
import { AvatarPicker } from '@/shared/ui/avatar-picker';
import { ErrorNotice } from '@/shared/ui/page';
import { ReadControls } from '@/shared/ui/read-controls';
import { BotAvatar } from '@/shared/ui/workspace-icons';
import {
  readSelectedBot,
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
      propose_task: '提议创建提醒',
      request_cancel_task: '提议取消提醒',
      list_tasks: '列出提醒',
      create_reminder: '创建提醒',
      cancel_reminder: '取消提醒',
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
    title: '浏览器任务',
    Icon: Globe,
    tools: {
      [browserToolId]: '允许在我明确启动任务后操作独立浏览器（不使用我的日常浏览器）',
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

const sectionIconClass = 'size-4 shrink-0 text-brand-ink';
const fieldTitle = 'type-label-md';
const fieldDescription = 'type-body-sm text-muted-foreground [overflow-wrap:anywhere]';
const groupTitle = 'type-title-md border-t border-separator pt-4';

function PermissionSection({
  title,
  Icon,
  count,
  children,
  countLabel = '已授权',
}: {
  title: string;
  Icon: LucideIcon;
  count: number;
  children: ReactNode;
  countLabel?: string;
}) {
  return (
    <details className="along-disclosure rounded-control border border-separator bg-(--surface) [&[open]>summary>svg:last-child]:rotate-90">
      <summary className="along-control flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-control px-3 text-sm font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <Icon className={sectionIconClass} aria-hidden="true" />
        <span className="flex-1">{title}</span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {countLabel} {count}
        </span>
        <ChevronRight
          className="size-4 shrink-0 text-muted-foreground transition-[rotate] duration-(--along-motion-fast) ease-(--along-motion-ease)"
          aria-hidden="true"
        />
      </summary>
      <div className="space-y-2 border-t border-separator p-2">{children}</div>
    </details>
  );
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
        return (
          <Fragment key={id}>
            <label
              htmlFor={inputId}
              className="flex min-h-10 items-center gap-3 rounded-control px-2 text-sm hover:bg-muted [overflow-wrap:anywhere]"
            >
              <Checkbox
                id={inputId}
                checked={selected.includes(id)}
                aria-describedby={descriptionId}
                onCheckedChange={(checked) =>
                  onChange(checked ? [...selected, id] : selected.filter((value) => value !== id))
                }
              />
              <span className="min-w-0 py-1">
                <span className="block">{label}</span>
                {code ? (
                  <span className="block font-mono text-xs text-muted-foreground">{code}</span>
                ) : null}
              </span>
            </label>
            {description ? (
              <p id={descriptionId} className={`${fieldDescription} px-2 pb-2`}>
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
  inDialog = Boolean(bot),
  onClose,
  onSaved,
}: {
  bot: PersonalBot | null;
  inDialog?: boolean;
  onClose: () => void;
  onSaved: (bot: SavedPersonalBot) => void;
}) {
  const formId = useId();
  const botId = bot?.id ?? null;
  const [draft, setDraft] = useState(bot?.config ?? defaultConfig);
  const [base, setBase] = useState<PersonalBot | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [readRevision, setReadRevision] = useState(0);
  const loading = Boolean(botId && !base && !readError);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preparingAvatar, setPreparingAvatar] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const createAttempt = useRef<{ draft: PersonalBotConfig; key: string } | null>(null);
  const catalog = useModelCatalog();
  const browserEnabled = useBrowserEnabled();
  const workspaces = useHistoryPage('bot-workspace-choices', readWorkspaceChoices);
  const skills = useHistoryPage('bot-skill-choices', readSkills);
  useEffect(() => () => request.current?.abort(), []);
  const refreshModels = catalog.refresh;
  useEffect(() => {
    void refreshModels();
  }, [refreshModels]);
  useEffect(() => {
    if (!botId) return;
    const controller = new AbortController();
    void readSelectedBot(botId, null, controller.signal).then(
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
          .filter((provider) => provider.enabled && provider.base_url)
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
  const form = (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        {loading ? (
          <p role="status" className="text-sm text-muted-foreground">
            正在读取 Bot 设置…
          </p>
        ) : null}
        {readError ? (
          <ErrorNotice message={readError}>
            <Button type="button" variant="glass" color="default" onClick={reload}>
              重新读取设置
            </Button>
          </ErrorNotice>
        ) : null}
        <form
          id={formId}
          className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-1 py-2"
          onSubmit={(event) => void submit(event)}
        >
          <fieldset
            disabled={saving || Boolean(botId && !base)}
            hidden={Boolean(botId && !base)}
            className="min-w-0 space-y-4"
          >
            <h3 className="type-title-md">基本资料</h3>
            <Field>
              <p className={fieldTitle}>头像</p>
              <div className="flex min-w-0 items-center gap-2">
                <BotAvatar id={botId ?? ''} avatar={draft.avatar} className="size-11" />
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
                <p role="alert" className="text-xs leading-5 text-destructive">
                  {avatarError}
                </p>
              ) : null}
            </Field>
            <Field>
              <Field.Label htmlFor={`${formId}-name`} className={fieldTitle}>
                名称
              </Field.Label>
              <Input
                id={`${formId}-name`}
                required
                maxLength={200}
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
                value={draft.introduction}
                onChange={(event) => setValue('introduction', event.target.value)}
              />
            </Field>
            <h3 className={groupTitle}>角色与模型</h3>
            {(
              [
                ['role', '角色说明', 4000, 2],
                ['instructions', '行为指令', 16000, 3],
              ] as const
            ).map(([field, label, maxLength, rows]) => (
              <Field key={field}>
                <Field.Label htmlFor={`${formId}-${field}`} className={fieldTitle}>
                  {label}
                </Field.Label>
                <Textarea
                  id={`${formId}-${field}`}
                  className="w-full"
                  maxLength={maxLength}
                  rows={rows}
                  value={draft[field]}
                  onChange={(event) => setValue(field, event.target.value)}
                />
              </Field>
            ))}
            <Field>
              <Field.Label id={`${formId}-model-label`} className={fieldTitle}>
                模型
              </Field.Label>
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
                  {catalog.snapshot.default_selection
                    ? `当前默认模型为 ${catalog.snapshot.default_selection.model_id}。`
                    : '账户还未设置默认模型。可以先创建 Bot，配置模型后再发送消息。'}
                </Field.Description>
              ) : null}
              {catalog.state === 'loading' ? (
                <p role="status" className="text-sm text-muted-foreground">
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
            <h3 className={groupTitle}>权限与技能</h3>
            <PermissionSection
              title="高级权限"
              Icon={Shield}
              count={draft.tool_ids.length + draft.workspace_ids.length - legacyWebSearchCount}
            >
              <p className={`${fieldDescription} px-2 py-1`}>
                默认未授权工具和资料。启用后仍受账户权限限制。
              </p>
              {visibleToolGroups.map(({ title, Icon, options }) => (
                <PermissionSection
                  key={title}
                  title={title}
                  Icon={Icon}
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
                    onChange={(values) =>
                      setValue(
                        'tool_ids',
                        !contextualWebSearch && values.includes(CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT)
                          ? values.filter((id) => !isLegacyWebSearch(id))
                          : values,
                      )
                    }
                  />
                </PermissionSection>
              ))}
              {unknownTools.length ? (
                <PermissionSection
                  title="已保存的其他工具"
                  Icon={History}
                  count={unknownTools.length}
                >
                  <ScopeChoices
                    title="已保存的其他工具"
                    options={unknownTools.map((id) => ({ id, label: `${id}（不在当前可选列表）` }))}
                    selected={draft.tool_ids}
                    onChange={(values) => setValue('tool_ids', values)}
                  />
                </PermissionSection>
              ) : null}
              <PermissionSection
                title="已登记资料"
                Icon={ListChecks}
                count={draft.workspace_ids.length}
              >
                <ScopeChoices
                  title="允许使用的已登记资料"
                  options={[
                    ...workspaceOptions,
                    ...missingWorkspaces.map((id) => ({ id, label: `${id}（不在当前可选列表）` })),
                  ]}
                  selected={draft.workspace_ids}
                  onChange={(values) => setValue('workspace_ids', values)}
                />
                {workspaces.state.reading ? (
                  <p role="status" className="text-sm text-muted-foreground">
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
                  <p className="text-sm text-muted-foreground">账户目前没有可选的资料登记。</p>
                ) : null}
              </PermissionSection>
            </PermissionSection>
            <PermissionSection
              title="技能"
              Icon={FileText}
              count={assignedSkills.length}
              countLabel="已分配"
            >
              <p className={`${fieldDescription} px-2 py-1`}>
                分配后，可在对话中为单条消息选用。技能是文本指令，不授予工具或资料权限。
              </p>
              <ScopeChoices
                title="分配给此 Bot 的技能"
                options={[
                  ...skillOptions.map((item) => ({
                    id: item.id,
                    label: `${item.name} · 版本 ${item.revision}${item.disabled_at ? '（已停用，可移除）' : ''} · ${item.description}`,
                  })),
                  ...missingSkills.map((id) => ({
                    id,
                    label: `已分配技能 ${id}（列表中未显示，可移除）`,
                  })),
                ]}
                selected={assignedSkills}
                onChange={(values) => setValue('skill_ids', values)}
              />
              {skills.state.loaded &&
              !skills.state.nextCursor &&
              !skillOptions.length &&
              !missingSkills.length ? (
                <p className="px-2 text-sm text-muted-foreground">
                  还没有可分配的技能。请先在「设置 → 技能」创建。
                </p>
              ) : null}
              <ReadControls state={skills.state} read={skills.read} label="技能" compact />
            </PermissionSection>
          </fieldset>
        </form>
        <div className="shrink-0 space-y-3 border-t border-separator pt-3">
          {error ? (
            <ErrorNotice message={error}>
              {botId ? (
                <Button type="button" variant="clear" color="default" onClick={reload}>
                  放弃未保存的修改并重新读取
                </Button>
              ) : null}
            </ErrorNotice>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="clear"
              color="default"
              disabled={saving}
              onClick={onClose}
            >
              取消
            </Button>
            <Button
              type="submit"
              form={formId}
              variant="solid"
              className="along-primary-action"
              disabled={saving || preparingAvatar || Boolean(botId && !base) || !draft.name.trim()}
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
    </>
  );

  if (!inDialog) {
    return (
      <section
        aria-labelledby={`${formId}-title`}
        className="flex min-h-0 flex-1 flex-col gap-3 border-t border-separator bg-surface p-3"
      >
        <div className="shrink-0">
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
      open
      onOpenChange={(open) => {
        if (!open && !request.current) onClose();
      }}
    >
      <Dialog.Content
        material="panel"
        data-testid="bot-settings-panel"
        className="flex max-h-[85dvh] max-w-xl flex-col overflow-hidden"
      >
        <Dialog.Header className="shrink-0">
          <Dialog.Title>{bot ? `${bot.config.name} · Bot 设置` : '创建 Bot'}</Dialog.Title>
          <Dialog.Description>
            {bot ? '修改此 Bot 的角色、模型和可用范围。' : '通用助理配置已填好，可直接创建。'}
          </Dialog.Description>
        </Dialog.Header>
        {form}
      </Dialog.Content>
    </Dialog>
  );
}
