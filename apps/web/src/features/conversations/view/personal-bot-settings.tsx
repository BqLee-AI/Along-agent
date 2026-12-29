'use client';

import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT } from '@along/contracts';
import {
  ArrowUpRight,
  ChevronRight,
  Plus,
  RefreshCw,
  Save,
  Server,
  Shield,
  Sparkles,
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
import { useHistoryPage } from '@/shared/http/use-page';
import { prepareAvatar } from '@/shared/media/avatar-image';
import { AvatarPicker } from '@/shared/ui/avatar-picker';
import { ErrorNotice } from '@/shared/ui/page';
import { BotAvatar } from '@/shared/ui/workspace-icons';
import Link from '@/shell/view/workspace-link';
import { McpBindingChoices } from './mcp-binding-choices';
import { browserToolId } from '../model/browser-task';
import {
  readBot,
  saveBot,
  type PersonalBot,
  type PersonalBotConfig,
  type SavedPersonalBot,
} from '../model/personal-bot';
import { readWorkspaceRegistration } from '../model/workspace-registration';
import { useBrowserEnabled } from '../viewmodel/use-browser-enabled';

type ChoiceOption = { id: string; label: string; code?: string; description?: string };

const isLegacyWebSearch = (id: string) =>
  id === 'browser_search_public_web' || id === 'browser_search_public_web_on_demand';
const webSearchDisclosure =
  '需要公开资料时，Bot 可从本轮及前文由你提出的公开主题中提炼简短检索词，发送给部署配置的搜索服务。若服务支持网页研究，Bot 还可根据搜索结果继续检索同一公开主题，并读取找到的公开网页。仅发送公开检索词和所选网页的网址，不得发送私密信息或附件内容。当前消息含附件或所选私有资料时不会搜索。请勿让 Bot 搜索敏感信息。';
const webSearchReauthorizationHint =
  '旧版搜索授权已失效。若要允许基于上下文搜索，请重新勾选并保存。';

const toolGroups: { title: string; options: ChoiceOption[] }[] = (
  [
    [
      '提醒',
      {
        list_tasks: '列出提醒',
        create_reminder: '创建提醒',
        cancel_reminder: '取消提醒',
        list_recurring_reminders: '列出重复提醒',
        create_recurring_reminder: '创建重复提醒',
        update_recurring_reminder: '修改重复提醒',
        cancel_recurring_reminder: '取消重复提醒',
        get_task: '查看单条提醒',
      },
    ],
    [
      '一次性资料复查',
      {
        register_followup: '登记到期复查（需读取登记资料，条件成立时站内通知本人）',
        list_followups: '查询本会话的复查',
        cancel_followup: '取消本会话的复查',
      },
    ],
    [
      '偏好与概览',
      {
        get_user_prefs: '读取用户偏好',
        set_user_timezone: '设置用户时区',
        read_brief_cards: '读取概览卡片',
      },
    ],
    [
      '工作区文件',
      {
        workspace_list: '列出登记资料',
        workspace_grep: '在登记资料中搜索',
        workspace_read: '读取登记资料',
        workspace_propose_replace: '提议修改登记资料',
        workspace_apply_replace: '执行已批准的修改',
        workspace_replace: '修改登记资料',
        workspace_create: '在登记范围内新建文件',
      },
    ],
    [
      '外部文档',
      {
        feishu_docx_read: '读取飞书文档',
        learn_docs_search: '搜索公开文档',
        browser_read_public_page: '读取公开网页（需启用浏览器服务）',
        browser_download_public_csv: '下载公开任务表并生成报告（需启用浏览器服务）',
        [CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT]: '允许按需搜索公开网页',
      },
    ],
    [
      '外部行动（仅限本人授权范围）',
      {
        email_search_read: '只读检索已授权邮箱（不改变未读或星标）',
        propose_email_send: '起草待核对发送邮件提案（不直接发信，需本人确认）',
        propose_feishu_calendar_event: '起草待核对飞书新建日程提案（无参与人、不发邀请）',
      },
    ],
    [
      '浏览器任务',
      { [browserToolId]: '允许在我明确启动任务后操作独立浏览器（不使用我的日常浏览器）' },
    ],
    [
      '代码与文件沙箱',
      { sandbox_run: '允许在无外网隔离沙箱中运行 Python/Node 处理本轮附件或授权资料并导出文件' },
    ],
    ['记忆与运行记录', { read_run_observation: '回读运行观察' }],
  ] as [string, Record<string, string>][]
).map(([title, tools]) => ({
  title,
  options: Object.entries(tools).map(([id, label]) => ({ id, label, code: id })),
}));

const knownToolIds = new Set(toolGroups.flatMap((g) => g.options.map((o) => o.id)));
const fieldTitle = 'text-xs font-semibold tracking-wide text-foreground/90';
const sectionClass =
  'space-y-4 rounded-2xl border border-separator/75 bg-surface/65 p-4.5 shadow-2xs';

/** Daily-use capabilities pre-selected for newly created Bots only. */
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

const promptFields = [
  ['role', '角色说明', 4000, 2, '定义它的身份和擅长领域，例如：你是一名严谨的产品技术助理。'],
  [
    'instructions',
    '行为指令',
    16000,
    4,
    '定义回答风格、输出结构和追问原则，例如：先给结论，再列依据。',
  ],
] as const;

const readWorkspaceChoices = async (_cursor: string | null, signal: AbortSignal) => ({
  items: await readWorkspaceRegistration(signal),
  nextCursor: null,
});

function PermissionSection({
  title,
  icon,
  count,
  children,
  countLabel = '已授权',
  nested = false,
  defaultOpen = false,
}: {
  title: string;
  icon?: ReactNode;
  count: number;
  children: ReactNode;
  countLabel?: string;
  nested?: boolean;
  defaultOpen?: boolean;
}) {
  return (
    <details
      open={defaultOpen || undefined}
      className={`along-disclosure overflow-hidden rounded-xl border [&[open]>summary>svg:last-child]:rotate-90 ${
        nested ? 'border-separator/60 bg-surface/60' : 'border-separator/80 bg-background/70'
      }`}
    >
      <summary className="along-control flex min-h-11 cursor-pointer list-none items-center gap-2.5 px-3.5 text-[13.5px] font-medium text-foreground hover:bg-muted/65 focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        {icon}
        <span className="flex-1 truncate">{title}</span>
        <span
          className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${count > 0 ? 'bg-(--along-selection) text-brand-ink' : 'bg-muted/80 text-muted-foreground'}`}
        >
          {countLabel} {count}
        </span>
        <ChevronRight
          className="size-4 shrink-0 text-muted-foreground transition-[rotate]"
          aria-hidden="true"
        />
      </summary>
      <div className="space-y-2 border-t border-separator/65 p-2.5">{children}</div>
    </details>
  );
}

function ScopeChoices({
  title,
  options,
  selected,
  onChange,
}: {
  title: string;
  options: ChoiceOption[];
  selected: string[];
  onChange: (values: string[]) => void;
}) {
  const groupId = useId();
  return (
    <fieldset className="space-y-1">
      <legend className="sr-only">{title}</legend>
      {options.map(({ id, label, code, description }) => {
        const inputId = `${groupId}-${id}`;
        const descId = description ? `${inputId}-description` : undefined;
        const checked = selected.includes(id);
        return (
          <Fragment key={id}>
            <label
              htmlFor={inputId}
              className={`flex min-h-10 cursor-pointer items-start gap-3 rounded-xl px-2.5 py-2 text-[13px] [overflow-wrap:anywhere] ${
                checked ? 'bg-(--along-selection)/45 text-foreground' : 'hover:bg-muted/65'
              }`}
            >
              <Checkbox
                id={inputId}
                className="mt-0.5 shrink-0"
                checked={checked}
                aria-describedby={descId}
                onCheckedChange={(next) =>
                  onChange(next ? [...selected, id] : selected.filter((v) => v !== id))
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
                id={descId}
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
  const formId = useId();
  const botId = bot?.id ?? null;
  const browserEnabled = useBrowserEnabled();
  const toolIdsTouched = useRef(false);
  const [draft, setDraft] = useState<PersonalBotConfig>(() =>
    bot ? bot.config : { ...defaultConfig, tool_ids: defaultNewBotToolIds(browserEnabled) },
  );
  const [base, setBase] = useState<PersonalBot | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [readRevision, setReadRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [preparingAvatar, setPreparingAvatar] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const createAttempt = useRef<{ draft: PersonalBotConfig; key: string } | null>(null);
  const catalog = useModelCatalog();
  const workspaces = useHistoryPage('bot-workspace-choices', readWorkspaceChoices);
  const skills = useHistoryPage('bot-skill-choices', readSkills);
  const loading = Boolean(botId && !base && !readError);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (botId || !browserEnabled || toolIdsTouched.current) return;
    setDraft((cur) =>
      cur.tool_ids.includes(browserToolId)
        ? cur
        : { ...cur, tool_ids: [...cur.tool_ids, browserToolId] },
    );
  }, [botId, browserEnabled]);
  useEffect(() => void catalog.refresh(), [catalog.refresh]);
  useEffect(() => {
    if (!botId) return;
    const ctrl = new AbortController();
    void readBot(botId, ctrl.signal).then(
      (v) => {
        if (!ctrl.signal.aborted && v) {
          setBase(v);
          setDraft(v.config);
        }
      },
      (e: unknown) =>
        !ctrl.signal.aborted && setReadError(e instanceof Error ? e.message : '设置读取失败。'),
    );
    return () => ctrl.abort();
  }, [botId, readRevision]);

  const setValue = <K extends keyof PersonalBotConfig>(field: K, value: PersonalBotConfig[K]) =>
    setDraft((cur) => ({ ...cur, [field]: value }));
  const reload = () => {
    setBase(null);
    setReadError(null);
    setError(null);
    setReadRevision((v) => v + 1);
  };

  async function chooseAvatar(file: File) {
    setPreparingAvatar(true);
    setAvatarError(null);
    try {
      setValue('avatar', await prepareAvatar(file));
    } catch (e) {
      setAvatarError(e instanceof Error && e.name === 'Error' ? e.message : '无法读取这张图片。');
    } finally {
      setPreparingAvatar(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || preparingAvatar || (botId && !base) || !draft.name.trim()) return;
    const ctrl = new AbortController();
    request.current = ctrl;
    setError(null);
    setSaving(true);
    try {
      if (!base && createAttempt.current?.draft !== draft)
        createAttempt.current = { draft, key: crypto.randomUUID() };
      const saved = await saveBot(
        base,
        { ...draft, name: draft.name.trim() },
        ctrl.signal,
        undefined,
        createAttempt.current?.key,
      );
      if (!ctrl.signal.aborted) onSaved(saved);
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : '保存 Bot 失败。');
    } finally {
      if (!ctrl.signal.aborted) {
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
          .filter((p) => canSetDefault(p, null))
          .flatMap((p) =>
            p.models.map((model_id) => ({
              key: JSON.stringify([p.id, model_id]),
              label: `${p.name} · ${model_id}`,
              value: { provider_id: p.id, model_id },
            })),
          )
      : [];
  const workspaceOptions = workspaces.state.items.map((w) => ({
    id: w.workspace_id,
    label: w.label,
  }));
  const missingWorkspaces = draft.workspace_ids.filter(
    (id) => !workspaceOptions.some((w) => w.id === id),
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
    (s) => !s.disabled_at || assignedSkills.includes(s.id),
  );
  const missingSkills = assignedSkills.filter((id) => !skillOptions.some((s) => s.id === id));
  const grantedCapabilitiesCount =
    draft.tool_ids.length + draft.workspace_ids.length - legacyWebSearchCount;
  const mcpCount = (draft.mcp_bindings ?? []).reduce((sum, b) => sum + b.allowed_tools.length, 0);

  const form = (
    <div className="flex min-h-0 flex-1 flex-col">
      {loading ? (
        <p role="status" className="px-6 py-8 text-center text-xs text-muted-foreground">
          正在读取 Bot 设置…
        </p>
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
        id={formId}
        className="along-thin-scroll min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-6 py-5"
        onSubmit={(e) => void submit(e)}
      >
        <fieldset
          disabled={saving || Boolean(botId && !base)}
          hidden={Boolean(botId && !base)}
          className="min-w-0 space-y-5"
        >
          <section className={sectionClass}>
            <h3 className="text-sm font-semibold text-foreground">基本资料</h3>
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
              <div className="flex shrink-0 flex-col items-center gap-2.5 rounded-2xl border border-separator/70 bg-background/65 p-3.5 sm:w-36">
                <BotAvatar
                  id={botId ?? 'new-bot'}
                  avatar={draft.avatar}
                  className="size-15 shadow-xs"
                />
                <AvatarPicker
                  hasAvatar={Boolean(draft.avatar)}
                  disabled={preparingAvatar || saving}
                  onSelect={(file) => void chooseAvatar(file)}
                  onRemove={() => {
                    setValue('avatar', undefined);
                    setAvatarError(null);
                  }}
                />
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
                    onChange={(e) => setValue('name', e.target.value)}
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
                    onChange={(e) => setValue('introduction', e.target.value)}
                  />
                </Field>
              </div>
            </div>
          </section>

          <section className={sectionClass}>
            <h3 className="text-sm font-semibold text-foreground">角色与模型</h3>
            <Field className="rounded-xl border border-separator/70 bg-background/70 p-3.5">
              <Field.Label id={`${formId}-model-label`} className={fieldTitle}>
                默认模型
              </Field.Label>
              <Select
                value={modelValue}
                disabled={saving}
                onValueChange={(v) =>
                  setValue('model_selection', models.find((m) => m.key === v)?.value ?? null)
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
                  {models.map((m) => (
                    <Select.Item key={m.key} value={m.key}>
                      {m.label}
                    </Select.Item>
                  ))}
                </Select.Content>
              </Select>
              {!modelValue && catalog.state === 'ready' ? (
                <Field.Description className="text-xs leading-5 text-muted-foreground">
                  {catalog.snapshot.default_selection ? (
                    `当前默认模型为 ${catalog.snapshot.default_selection.model_id}。`
                  ) : (
                    <>
                      账户还未设置默认模型，可以先创建 Bot，配置模型后再发送消息。{' '}
                      <Link
                        href="/models"
                        className="font-medium text-brand-ink underline underline-offset-4"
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
            {promptFields.map(([field, label, maxLength, rows, placeholder]) => (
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
                  onChange={(e) => setValue(field, e.target.value)}
                />
              </Field>
            ))}
          </section>

          <section className={sectionClass}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">权限与技能</h3>
              <span className="text-xs text-muted-foreground tabular-nums">
                工具与资料 {grantedCapabilitiesCount} · 技能 {assignedSkills.length}
              </span>
            </div>
            <div className="space-y-2.5">
              <PermissionSection
                title="高级权限"
                icon={<Shield className="size-4 shrink-0 text-brand-ink" aria-hidden="true" />}
                count={grantedCapabilitiesCount}
                defaultOpen={initialSection === 'capabilities'}
              >
                <p className="px-2 py-1 text-xs text-muted-foreground">
                  {botId
                    ? '按需开启工具和资料，修改仅作用于当前 Bot 且仍受账户权限限制。'
                    : '新建 Bot 已默认预选日常常用能力，可按需增减；启用后仍受账户权限限制。'}
                </p>
                {visibleToolGroups.map(({ title, options }) => (
                  <PermissionSection
                    key={title}
                    title={title}
                    nested
                    count={options.filter(({ id }) => draft.tool_ids.includes(id)).length}
                  >
                    <ScopeChoices
                      title={title}
                      options={options.map((opt) =>
                        opt.id === CONTEXTUAL_PUBLIC_WEB_SEARCH_GRANT
                          ? {
                              ...opt,
                              description:
                                legacyWebSearchCount > 0 && !contextualWebSearch
                                  ? `${webSearchDisclosure} ${webSearchReauthorizationHint}`
                                  : webSearchDisclosure,
                            }
                          : opt,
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
                  <PermissionSection title="已保存的其他工具" nested count={unknownTools.length}>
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
                <PermissionSection title="已登记资料" nested count={draft.workspace_ids.length}>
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
                icon={<Server className="size-4 shrink-0 text-brand-ink" aria-hidden="true" />}
                count={mcpCount}
              >
                <McpBindingChoices
                  bindings={draft.mcp_bindings ?? []}
                  onChange={(b) => setValue('mcp_bindings', b)}
                />
              </PermissionSection>

              <PermissionSection
                title="技能"
                icon={<Sparkles className="size-4 shrink-0 text-brand-ink" aria-hidden="true" />}
                count={assignedSkills.length}
                countLabel="已分配"
              >
                <div className="flex items-center justify-between gap-2 px-2 py-0.5">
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
                      className="along-control inline-flex h-7 items-center gap-1 rounded-lg border border-separator/80 bg-surface/80 px-2.5 text-xs font-medium text-brand-ink"
                    >
                      管理技能
                      <ArrowUpRight className="size-3" aria-hidden="true" />
                    </Link>
                  </div>
                </div>
                {skills.state.error ? <ErrorNotice message={skills.state.error} /> : null}
                {!skills.state.loaded && skills.state.reading ? (
                  <p
                    role="status"
                    aria-label="正在加载技能"
                    className="px-2 text-xs text-muted-foreground"
                  >
                    正在加载技能…
                  </p>
                ) : null}
                <ScopeChoices
                  title="分配给此 Bot 的技能"
                  options={[
                    ...skillOptions.map((s) => ({
                      id: s.id,
                      label: `${s.name}${s.disabled_at ? '（已停用）' : ''}`,
                      description: s.description,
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
                  <p className="px-2 py-2 text-center text-xs text-muted-foreground">
                    还没有可分配的技能，前往{' '}
                    <Link
                      href="/skills"
                      className="font-medium text-brand-ink underline underline-offset-4"
                    >
                      技能
                    </Link>{' '}
                    创建后即可勾选。
                  </p>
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
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="clear"
            color="default"
            className="rounded-full px-4"
            disabled={saving}
            onClick={() => !request.current && (inDialog ? setDialogOpen(false) : onClose())}
          >
            取消
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="solid"
            className="along-primary-action rounded-full px-5"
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
      onOpenChange={(o) => !o && !request.current && setDialogOpen(false)}
      onOpenChangeComplete={(o) => !o && onClose()}
    >
      <Dialog.Content
        material="panel"
        data-testid="bot-settings-panel"
        className="along-dialog-surface along-dialog-form flex max-h-[88dvh] w-[min(44rem,calc(100vw-2rem))] max-w-2xl flex-col gap-0 overflow-clip rounded-3xl border border-separator/90 p-0 shadow-2xl"
      >
        <Dialog.Header className="along-account-hero shrink-0 border-b border-separator/70 px-6 py-4.5">
          <div className="flex items-center gap-3.5 pr-7">
            <BotAvatar
              id={bot?.id ?? 'new-bot'}
              avatar={draft.avatar}
              className="size-11 shrink-0 shadow-2xs"
            />
            <div className="min-w-0 flex-1">
              <Dialog.Title className="truncate text-base font-semibold tracking-tight">
                {bot ? draft.name.trim() || bot.config.name : '创建新 Bot'}
              </Dialog.Title>
              <Dialog.Description className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                {draft.introduction.trim() ||
                  (bot
                    ? '定制此 Bot 的形象、角色、默认模型与能力范围。'
                    : '通用助理配置已预填，可直接使用或按需调整。')}
              </Dialog.Description>
            </div>
          </div>
        </Dialog.Header>
        {form}
      </Dialog.Content>
    </Dialog>
  );
}
