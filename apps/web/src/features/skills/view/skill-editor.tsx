'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DragEvent, FormEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  Ban,
  CheckCircle2,
  FileCode2,
  FileUp,
  Hash,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  SKILL_BODY_MAX_BYTES,
  SkillInputSchema,
  type SkillToolsDetail,
  type SkillToolsImportPreview,
  type SkillInput,
} from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Skeleton } from '@lorelum/lumen-ui/components/skeleton';
import { ApiReadError } from '@/shared/http/client';
import { ErrorNotice } from '@/shared/ui/page';
import {
  createSkill,
  deleteSkill,
  disableSkill,
  enableSkill,
  previewSkillImport,
  readSkill,
  skillFieldErrors,
  updateSkill,
} from '../model/skill';

export type SkillEditorTarget =
  | { kind: 'create' | 'import' }
  | { kind: 'existing'; id: string; initialConfirm?: 'delete' };
type Operation = 'reading' | 'previewing' | 'saving' | 'disabling' | 'enabling' | 'deleting';
type ConfirmAction = 'disable' | 'delete' | null;
const blank = {
  name: '',
  description: '',
  body: '',
  allowed_tools: null,
} as const satisfies SkillInput;
const SKILL_DESCRIPTION_MAX_CHARS = 1024;
const fieldCopy = {
  name: {
    label: '名称',
    placeholder: '例如 weekly-report',
    hint: '1–64 个小写字母、数字或单个连字符，连字符不能位于首尾。',
  },
  description: {
    label: '用途',
    placeholder: '简要说明何时应调用这个技能…',
    hint: '说明适用场景与预期产出，方便 Bot 识别与调用。',
  },
  body: {
    label: '正文',
    placeholder: '以 Markdown 编写具体步骤、格式要求与边界说明…',
    hint: '仅保存纯文本步骤（UTF-8 Markdown），路径、链接和代码均视为文本。',
  },
};

function draftOf({ name, description, body, allowed_tools }: SkillInput): SkillInput {
  return { name, description, body, allowed_tools: allowed_tools ?? null };
}

function formatUtf8Size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function SkillEditor({
  target,
  onClose,
  onSaved,
  onDeleted,
}: {
  target: SkillEditorTarget;
  onClose: () => void;
  onSaved: (skill: SkillToolsDetail, action?: 'saved' | 'disabled' | 'enabled') => void;
  onDeleted?: (skill: Pick<SkillToolsDetail, 'id' | 'name' | 'revision'>) => void;
}) {
  const formId = useId();
  const id = target.kind === 'existing' ? target.id : null;
  const initialConfirm = target.kind === 'existing' ? (target.initialConfirm ?? null) : null;
  const importing = target.kind === 'import';
  const [base, setBase] = useState<SkillToolsDetail | null>(null);
  const [draft, setDraft] = useState<SkillInput>(blank);
  const [toolText, setToolText] = useState('');
  const [imported, setImported] = useState<{
    filename: string;
    value: SkillToolsImportPreview;
  } | null>(null);
  const [draggingFile, setDraggingFile] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(id ? 'reading' : null);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [importFields, setImportFields] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null);
  const request = useRef<AbortController | null>(null);
  const [pendingCreate, setPendingCreate] = useState<{ input: SkillInput; key: string } | null>(
    null,
  );

  const bodyBytes = useMemo(() => new TextEncoder().encode(draft.body).length, [draft.body]);

  const run = useCallback(
    async (action: Operation, work: (signal: AbortSignal) => Promise<void>) => {
      if (request.current) return;
      const controller = new AbortController();
      request.current = controller;
      setOperation(action);
      setError(null);
      setFields({});
      setImportFields({});
      try {
        await work(controller.signal);
      } catch (failure) {
        if (controller.signal.aborted) return;
        const errors = skillFieldErrors(failure);
        if (action === 'previewing') setImportFields(errors);
        else setFields(errors);
        setError(failure instanceof Error ? failure.message : '请求失败。');
        if (
          id &&
          (action === 'saving' ||
            action === 'disabling' ||
            action === 'enabling' ||
            action === 'deleting') &&
          failure instanceof ApiReadError &&
          failure.status === 409
        )
          setConflict(true);
      } finally {
        if (request.current === controller) {
          request.current = null;
          setOperation(null);
        }
      }
    },
    [id],
  );

  const load = useCallback(
    (preserveDraft: boolean) =>
      run('reading', async (signal) => {
        if (!id) return;
        const latest = await readSkill(id, signal);
        if (signal.aborted) return;
        setBase(latest);
        setConflict(false);
        setReloaded(preserveDraft);
        if (!preserveDraft) {
          setDraft(draftOf(latest));
          setToolText(latest.allowed_tools?.join('\n') ?? '');
          if (initialConfirm === 'delete') setConfirmAction('delete');
        }
      }),
    [id, initialConfirm, run],
  );

  useEffect(() => {
    if (id) void load(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [id, load]);

  function preview(file: File) {
    void run('previewing', async (signal) => {
      const value = await previewSkillImport(file, signal);
      if (signal.aborted) return;
      setImported({ filename: file.name, value });
      setDraft(draftOf(value));
      setToolText(value.allowed_tools?.join('\n') ?? '');
    });
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDraggingFile(false);
    if (operation || pendingCreate) return;
    const file = event.dataTransfer.files?.[0];
    if (file) preview(file);
  }

  const visible = id ? Boolean(base) : !importing || Boolean(imported);
  const canSave = visible && !base?.disabled_at && !operation && !conflict && !confirmAction;
  const locked = Boolean(operation || pendingCreate);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || request.current) return;
    // Empty declaration explicitly restores inherited Bot scope; unknown exact names
    // are retained (filtering them would incorrectly broaden the restriction).
    const parsed = SkillInputSchema.safeParse({
      ...draft,
      allowed_tools: toolText.trim() ? toolText.trim().split(/\s+/) : null,
    });
    if (!parsed.success) {
      const errors = Object.fromEntries(
        parsed.error.issues.map((issue) => [issue.path.join('.'), issue.message]),
      );
      setFields(errors);
      setError('请检查下方标出的字段。');
      document.getElementById(`${formId}-${Object.keys(errors)[0]}`)?.focus();
      return;
    }
    void run('saving', async (signal) => {
      let saved;
      if (base) {
        saved = await updateSkill(base.id, base.revision, parsed.data, signal);
      } else {
        const attempt = pendingCreate ?? { input: parsed.data, key: crypto.randomUUID() };
        setPendingCreate(attempt);
        try {
          saved = await createSkill(attempt.input, attempt.key, signal);
        } catch (failure) {
          // A validated rejection did not create a skill. Network or response failures may
          // have occurred after commit, so the only safe retry replays the same request.
          if (failure instanceof ApiReadError && failure.status === 422 && failure.code)
            setPendingCreate(null);
          throw failure;
        }
      }
      if (!signal.aborted) onSaved(saved, 'saved');
    });
  }

  function disable() {
    if (!base || base.disabled_at || conflict) return;
    setConfirmAction(null);
    void run('disabling', async (signal) => {
      const saved = await disableSkill(base.id, base.revision, signal);
      if (!signal.aborted) onSaved(saved, 'disabled');
    });
  }

  function enable() {
    if (!base || !base.disabled_at || conflict) return;
    setConfirmAction(null);
    void run('enabling', async (signal) => {
      const saved = await enableSkill(base.id, base.revision, signal);
      if (!signal.aborted) onSaved(saved, 'enabled');
    });
  }

  function remove() {
    if (!base || conflict) return;
    setConfirmAction(null);
    void run('deleting', async (signal) => {
      await deleteSkill(base.id, base.revision, signal);
      if (!signal.aborted) {
        onDeleted?.({ id: base.id, name: base.name, revision: base.revision });
      }
    });
  }

  const HeaderIcon = base?.disabled_at ? Archive : importing ? FileUp : Sparkles;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !request.current && !pendingCreate) onClose();
      }}
    >
      <Dialog.Content
        data-testid="skill-editor-dialog"
        material="panel"
        initialFocus={false}
        showCloseButton={false}
        className="along-dialog-surface along-dialog-form flex max-h-[86dvh] w-[min(94vw,620px)] max-w-[620px]! flex-col gap-0 overflow-hidden rounded-[24px] border border-border/85 p-0 shadow-2xl"
      >
        {/* Unified modal header */}
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-separator/80 px-6 py-4.5">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className={`grid size-10 shrink-0 place-items-center rounded-xl ${
                base?.disabled_at
                  ? 'bg-muted text-muted-foreground'
                  : 'bg-(--along-selection) text-brand-ink'
              }`}
              aria-hidden="true"
            >
              <HeaderIcon className="size-5" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Dialog.Title className="type-title-md text-foreground">
                  {base?.name ?? (id ? '技能详情' : importing ? '导入 SKILL.md' : '新建技能')}
                </Dialog.Title>
                {base ? (
                  <>
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                        base.disabled_at
                          ? 'border border-separator/80 bg-muted/60 text-muted-foreground'
                          : 'bg-(--along-selection) text-brand-ink'
                      }`}
                    >
                      <span
                        className={`size-1.5 rounded-full ${
                          base.disabled_at ? 'bg-muted-foreground/50' : 'bg-brand'
                        }`}
                        aria-hidden="true"
                      />
                      {base.disabled_at ? '已停用' : '已启用'}
                    </span>
                    <span className="rounded-full border border-separator/80 bg-muted/50 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
                      v{base.revision}
                    </span>
                  </>
                ) : null}
              </div>
              <Dialog.Description className="mt-0.5 text-xs text-muted-foreground">
                {base
                  ? base.disabled_at
                    ? '此技能当前已停用；你可以随时重新启用，或直接删除。'
                    : '保存正文或元数据修改后将自动递增版本号。'
                  : importing
                    ? '拖入或选择 UTF-8 Markdown 文件（最大 64 KiB），核对预览后保存。'
                    : '技能仅保存纯文本步骤，不会安装脚本、附件或扩大授权。'}
              </Dialog.Description>
            </div>
          </div>
          <button
            type="button"
            disabled={locked}
            aria-label="关闭窗口"
            onClick={onClose}
            className="along-control inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        {/* Form wraps scrollable body and sticky footer */}
        <form onSubmit={save} noValidate className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-5 [overflow-wrap:anywhere]">
            {/* Reading skeleton for initial existing skill load */}
            {operation === 'reading' && !base ? (
              <div role="status" aria-label="正在读取技能" className="along-pulse space-y-3">
                <p className="text-xs text-muted-foreground">正在读取技能…</p>
                <Skeleton animate={false} className="h-12 w-full rounded-2xl" />
                <Skeleton animate={false} className="h-20 w-full rounded-2xl" />
                <Skeleton animate={false} className="h-44 w-full rounded-2xl" />
              </div>
            ) : operation ? (
              <p
                role="status"
                className="inline-flex items-center gap-2 rounded-full border border-separator/80 bg-muted/45 px-3 py-1 text-xs font-medium text-muted-foreground"
              >
                <LoaderCircle
                  className="along-spinner size-3.5 text-brand-ink"
                  aria-hidden="true"
                />
                {
                  {
                    reading: '正在读取技能…',
                    previewing: '正在解析文件…',
                    saving: '正在保存…',
                    disabling: '正在停用…',
                    enabling: '正在重新启用…',
                    deleting: '正在删除…',
                  }[operation]
                }
              </p>
            ) : null}

            {error ? <ErrorNotice message={error} /> : null}

            {pendingCreate && !operation ? (
              <div
                role="status"
                className="flex items-start gap-2.5 rounded-2xl border border-amber-500/35 bg-amber-500/8 px-4 py-3 text-xs leading-5 text-amber-800 dark:text-amber-200"
              >
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span>保存结果未确认。请重试本次保存，以确认技能是否已创建。</span>
              </div>
            ) : null}

            {id && (!base || conflict) && !operation ? (
              <div className="space-y-2.5 rounded-2xl border border-amber-500/35 bg-amber-500/8 p-4">
                {conflict ? (
                  <p className="text-xs leading-5 text-amber-800 dark:text-amber-200">
                    当前版本或状态已变化，你未保存的内容仍保留在下方。请先读取最新版本核对差异，再决定是否提交。
                  </p>
                ) : null}
                <button
                  type="button"
                  onClick={() => void load(Boolean(base))}
                  className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground shadow-2xs hover:border-brand/45"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  {conflict ? '读取最新版本并保留草稿' : '重新读取技能'}
                </button>
              </div>
            ) : null}

            {/* Drag-and-drop SKILL.md import zone */}
            {importing ? (
              <div className="space-y-3">
                <div
                  onDragOver={(event) => {
                    event.preventDefault();
                    if (!locked) setDraggingFile(true);
                  }}
                  onDragLeave={() => setDraggingFile(false)}
                  onDrop={handleDrop}
                  className={`along-control relative rounded-2xl border p-4 transition-colors has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-ring ${
                    draggingFile
                      ? 'border-brand bg-(--along-selection)/55'
                      : imported
                        ? 'border-brand/35 bg-(--along-selection)/30'
                        : 'border-dashed border-border bg-muted/25 hover:border-brand/45 hover:bg-muted/45'
                  }`}
                >
                  <input
                    id={`${formId}-file`}
                    type="file"
                    aria-label="选择本地 SKILL.md 文件"
                    accept=".md,text/markdown"
                    disabled={locked}
                    className="sr-only"
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = '';
                      if (file) preview(file);
                    }}
                  />
                  {imported ? (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <span
                          className="grid size-9 shrink-0 place-items-center rounded-xl bg-brand text-primary-foreground"
                          aria-hidden="true"
                        >
                          <FileCode2 className="size-4" />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-foreground">
                            {imported.filename}
                          </p>
                          <p className="inline-flex items-center gap-1 text-[11px] text-brand-ink">
                            <CheckCircle2 className="size-3" aria-hidden="true" />
                            已解析，请核对下方字段后保存
                          </p>
                        </div>
                      </div>
                      <label
                        htmlFor={`${formId}-file`}
                        className={`along-control inline-flex h-8 items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3 text-xs font-medium text-foreground shadow-2xs hover:border-brand/45 ${
                          locked ? 'pointer-events-none opacity-50' : 'cursor-pointer'
                        }`}
                      >
                        重新选择文件
                      </label>
                    </div>
                  ) : (
                    <label
                      htmlFor={`${formId}-file`}
                      className={`flex flex-col items-center gap-2 py-4 text-center ${
                        locked ? 'pointer-events-none opacity-50' : 'cursor-pointer'
                      }`}
                    >
                      <span
                        className="grid size-10 place-items-center rounded-2xl bg-surface text-brand-ink shadow-2xs"
                        aria-hidden="true"
                      >
                        <Upload className="size-4.5" />
                      </span>
                      <div className="space-y-0.5">
                        <span className="block text-sm font-medium text-foreground">
                          选择或拖拽本地 SKILL.md
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          支持 UTF-8 编码的 Markdown 文件，大小不超过 64 KiB
                        </span>
                      </div>
                    </label>
                  )}
                </div>

                {Object.keys(importFields).length > 0 ? (
                  <ul className="space-y-1 rounded-2xl border border-red-500/30 bg-red-500/6 px-4 py-3 text-xs text-red-700 dark:text-red-300">
                    {Object.entries(importFields).map(([field, message]) => (
                      <li key={field}>
                        <span className="font-mono font-medium">{field}</span>：{message}
                      </li>
                    ))}
                  </ul>
                ) : null}

                {imported && Object.keys(imported.value.extras).length > 0 ? (
                  <div className="space-y-1.5 rounded-2xl border border-separator/85 bg-muted/35 px-4 py-3 text-xs text-secondary-foreground">
                    <p className="font-medium text-foreground">
                      其他附加字段仅供预览，不会保存或改变授权。
                    </p>
                    <div className="space-y-1">
                      {Object.entries(imported.value.extras).map(([key, value]) => (
                        <p key={key} className="text-muted-foreground">
                          <code className="font-mono text-foreground">{key}</code>：
                          {typeof value === 'string' ? value : JSON.stringify(value)}
                        </p>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Conflict comparison drawer */}
            {reloaded && base ? (
              <details className="rounded-2xl border border-separator/85 bg-muted/35 px-4 py-3 text-xs">
                <summary className="cursor-pointer font-medium text-foreground">
                  查看服务器最新版本 v{base.revision}，与下方保留的草稿比较
                </summary>
                <div className="mt-3 space-y-2 border-t border-separator/70 pt-3">
                  <p className="font-mono font-semibold text-foreground">{base.name}</p>
                  <p className="whitespace-pre-wrap text-secondary-foreground">
                    {base.description}
                  </p>
                  <pre className="max-h-44 overflow-auto rounded-xl border border-separator/70 bg-surface p-3 whitespace-pre-wrap text-[11px] leading-5 text-foreground">
                    {base.body}
                  </pre>
                </div>
              </details>
            ) : null}

            {/* Main editable fields card */}
            {visible ? (
              <fieldset
                disabled={Boolean(operation) || Boolean(confirmAction)}
                className="space-y-4 rounded-2xl border border-separator/85 bg-surface p-4.5 shadow-2xs"
              >
                {(Object.keys(fieldCopy) as (keyof typeof fieldCopy)[]).map((field) => {
                  const { label, placeholder, hint } = fieldCopy[field];
                  const fieldId = `${formId}-${field}`;
                  const readOnly = Boolean(base?.disabled_at || pendingCreate);
                  const counter =
                    field === 'description'
                      ? `${draft.description.length} / ${SKILL_DESCRIPTION_MAX_CHARS}`
                      : field === 'body'
                        ? `${formatUtf8Size(bodyBytes)} / ${formatUtf8Size(SKILL_BODY_MAX_BYTES)}`
                        : null;
                  const overLimit =
                    (field === 'description' &&
                      draft.description.length > SKILL_DESCRIPTION_MAX_CHARS) ||
                    (field === 'body' && bodyBytes > SKILL_BODY_MAX_BYTES);
                  const commonProps = {
                    id: fieldId,
                    value: draft[field],
                    placeholder,
                    readOnly,
                    required: true,
                    'aria-invalid': Boolean(fields[field]),
                    'aria-describedby': `${fieldId}-hint${fields[field] ? ` ${fieldId}-error` : ''}`,
                    onChange: (event: { currentTarget: { value: string } }) => {
                      const value = event.currentTarget.value;
                      setDraft((previous) => ({ ...previous, [field]: value }));
                      setFields((previous) => ({ ...previous, [field]: '' }));
                    },
                  };

                  return (
                    <div key={field} className="space-y-1.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <label htmlFor={fieldId} className="type-label-md text-foreground">
                          {label}
                        </label>
                        {counter ? (
                          <span
                            className={`text-[11px] tabular-nums ${
                              overLimit
                                ? 'font-medium text-red-600 dark:text-red-400'
                                : 'text-muted-foreground'
                            }`}
                          >
                            {counter}
                          </span>
                        ) : null}
                      </div>

                      {field === 'name' ? (
                        <div className="relative">
                          <span
                            className="pointer-events-none absolute start-3.5 top-1/2 z-10 -translate-y-1/2 text-muted-foreground/80"
                            aria-hidden="true"
                          >
                            <Hash className="size-4" />
                          </span>
                          <Input {...commonProps} variant="flat" className="ps-10 font-mono" />
                        </div>
                      ) : (
                        <textarea
                          {...commonProps}
                          rows={field === 'body' ? 8 : 2}
                          className={`along-skill-textarea w-full rounded-[14px] border border-border/75 bg-muted/40 px-3.5 py-2.5 text-foreground placeholder:text-muted-foreground/70 focus-visible:border-brand focus-visible:bg-surface focus-visible:outline-none ${
                            field === 'body'
                              ? 'min-h-[168px] resize-y font-mono text-[13px] leading-6'
                              : 'resize-y text-sm leading-5'
                          } ${readOnly ? 'cursor-default opacity-80' : ''}`}
                        />
                      )}

                      <p
                        id={`${fieldId}-hint`}
                        className="text-[11px] leading-4 text-muted-foreground"
                      >
                        {hint}
                      </p>
                      {fields[field] ? (
                        <p
                          id={`${fieldId}-error`}
                          className="text-xs font-medium text-red-600 dark:text-red-400"
                        >
                          {fields[field]}
                        </p>
                      ) : null}
                    </div>
                  );
                })}
                <div className="space-y-1.5">
                  <label
                    htmlFor={`${formId}-allowed_tools`}
                    className="type-label-md text-foreground"
                  >
                    允许的工具（可选）
                  </label>
                  <textarea
                    id={`${formId}-allowed_tools`}
                    value={toolText}
                    onChange={(event) => setToolText(event.currentTarget.value)}
                    readOnly={Boolean(base?.disabled_at || pendingCreate)}
                    rows={3}
                    className="along-skill-textarea w-full rounded-[14px] border border-border/75 bg-muted/40 px-3.5 py-2.5 font-mono text-sm"
                    aria-describedby={`${formId}-allowed_tools-hint`}
                  />
                  <p id={`${formId}-allowed_tools-hint`} className="text-xs text-muted-foreground">
                    每行一个精确工具名。非空声明只缩小 Bot
                    已授权的工具范围，不新增授权；留空或清空即继承 Bot 权限。
                  </p>
                  {Object.entries(fields)
                    .filter(([field]) => field.startsWith('allowed_tools'))
                    .map(([field, message]) => (
                      <p key={field} className="text-xs text-red-600 dark:text-red-400">
                        {message}
                      </p>
                    ))}
                </div>
              </fieldset>
            ) : null}
          </div>

          {/* Pinned confirmation bands (never clipped by scrolling) */}
          {confirmAction === 'disable' ? (
            <section
              aria-label="确认停用"
              className="shrink-0 space-y-3 border-t border-amber-500/30 bg-amber-500/8 px-6 py-4 text-xs"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="font-semibold text-foreground">确定停用「{base?.name}」？</p>
                  <p role="status" className="leading-5 text-secondary-foreground">
                    停用后将暂停在新消息中使用；你可以随时重新启用，或直接删除此技能。
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmAction(null)}
                  className="along-control inline-flex h-8 cursor-pointer items-center rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground hover:bg-muted/50"
                >
                  暂不停用
                </button>
                <button
                  type="button"
                  onClick={disable}
                  className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-amber-600 px-3.5 text-xs font-medium text-white shadow-2xs hover:bg-amber-700"
                >
                  <Ban className="size-3.5" aria-hidden="true" />
                  确认停用
                </button>
              </div>
            </section>
          ) : confirmAction === 'delete' ? (
            <section
              aria-label="确认删除"
              className="shrink-0 space-y-3 border-t border-red-500/30 bg-red-500/6 px-6 py-4 text-xs"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle
                  className="mt-0.5 size-4 shrink-0 text-red-600 dark:text-red-400"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="font-semibold text-foreground">确定删除「{base?.name}」？</p>
                  <p role="status" className="leading-5 text-secondary-foreground">
                    删除后将从技能列表移除且不可恢复；已发送的历史消息仍会保留当时的版本记录。
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmAction(null)}
                  className="along-control inline-flex h-8 cursor-pointer items-center rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground hover:bg-muted/50"
                >
                  保留技能
                </button>
                <button
                  type="button"
                  onClick={remove}
                  className="along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-red-600 px-3.5 text-xs font-medium text-white shadow-2xs hover:bg-red-700"
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  确认删除
                </button>
              </div>
            </section>
          ) : (
            /* Sticky footer */
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-separator/80 bg-muted/20 px-6 py-3.5">
              <div className="flex flex-wrap items-center gap-1">
                {base && !base.disabled_at ? (
                  <button
                    type="button"
                    disabled={Boolean(operation) || conflict}
                    onClick={() => setConfirmAction('disable')}
                    className="along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium text-amber-700 hover:bg-amber-500/10 disabled:cursor-not-allowed disabled:opacity-45 dark:text-amber-300"
                  >
                    <Ban className="size-3.5" aria-hidden="true" />
                    停用
                  </button>
                ) : null}
                {base ? (
                  <button
                    type="button"
                    disabled={Boolean(operation) || conflict}
                    onClick={() => setConfirmAction('delete')}
                    className="along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium text-red-600 hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-45 dark:text-red-400"
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    删除
                  </button>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={locked}
                  onClick={onClose}
                  className="along-control inline-flex h-9 cursor-pointer items-center rounded-full border border-border/80 bg-surface px-4 text-xs font-medium text-foreground hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {base?.disabled_at ? '关闭' : '取消'}
                </button>
                {base?.disabled_at ? (
                  <Button
                    type="button"
                    color="primary"
                    disabled={Boolean(operation) || conflict}
                    onClick={enable}
                    className="along-account-cta rounded-full shadow-xs"
                  >
                    {operation === 'enabling' ? (
                      <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                    ) : (
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                    )}
                    重新启用
                  </Button>
                ) : visible ? (
                  <Button
                    type="submit"
                    color="primary"
                    disabled={!canSave}
                    className="along-account-cta rounded-full shadow-xs"
                  >
                    {operation === 'saving' ? (
                      <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                    ) : null}
                    {pendingCreate ? '重试本次保存' : '保存技能'}
                  </Button>
                ) : null}
              </div>
            </div>
          )}
        </form>
      </Dialog.Content>
    </Dialog>
  );
}
