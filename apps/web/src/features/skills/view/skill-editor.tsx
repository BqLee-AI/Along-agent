'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DragEvent, FormEvent, ReactNode } from 'react';
import { X } from 'lucide-react';
import {
  SKILL_BODY_MAX_BYTES,
  SkillInputSchema,
  type SkillInput,
  type SkillToolsDetail,
  type SkillToolsImportPreview,
} from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Input } from '@lorelum/lumen-ui/components/input';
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

const blank: SkillInput = { name: '', description: '', body: '', allowed_tools: null };
const SKILL_DESCRIPTION_MAX_CHARS = 1024;
const opLabels: Record<Operation, string> = {
  reading: '正在读取技能…',
  previewing: '正在解析文件…',
  saving: '正在保存…',
  disabling: '正在停用…',
  enabling: '正在重新启用…',
  deleting: '正在删除…',
};
const confirmMeta = {
  disable: {
    ariaLabel: '确认停用',
    verb: '停用',
    body: '停用后将暂停在新消息中使用；你可以随时重新启用，或直接删除此技能。',
    cancel: '暂不停用',
    confirm: '确认停用',
    band: 'border-amber-500/30 bg-amber-500/8',
    btn: 'bg-amber-600 hover:bg-amber-700',
  },
  delete: {
    ariaLabel: '确认删除',
    verb: '删除',
    body: '删除后将从技能列表移除且不可恢复；已发送的历史消息仍会保留当时的版本记录。',
    cancel: '保留技能',
    confirm: '确认删除',
    band: 'border-red-500/30 bg-red-500/6',
    btn: 'bg-red-600 hover:bg-red-700',
  },
} as const;

const textareaCls =
  'along-skill-textarea w-full resize-y rounded-[14px] border border-border/75 bg-muted/40 px-3.5 py-2.5 text-foreground placeholder:text-muted-foreground/70 focus-visible:border-brand focus-visible:bg-surface focus-visible:outline-none';
const secBtn =
  'along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-50';

const draftOf = ({ name, description, body, allowed_tools }: SkillInput): SkillInput => ({
  name,
  description,
  body,
  allowed_tools: allowed_tools ?? null,
});
const formatUtf8Size = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;

function FieldShell({
  id,
  label,
  hint,
  error,
  counter,
  overLimit,
  children,
}: {
  id: string;
  label: string;
  hint: string;
  error?: string;
  counter?: string;
  overLimit?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="type-label-md text-foreground">
          {label}
        </label>
        {counter && (
          <span
            className={`text-[11px] tabular-nums ${overLimit ? 'font-medium text-red-600' : 'text-muted-foreground'}`}
          >
            {counter}
          </span>
        )}
      </div>
      {children}
      <p id={`${id}-hint`} className="text-[11px] text-muted-foreground">
        {hint}
      </p>
      {error && (
        <p id={`${id}-error`} className="text-xs font-medium text-red-600">
          {error}
        </p>
      )}
    </div>
  );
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
  const [pendingCreate, setPendingCreate] = useState<{ input: SkillInput; key: string } | null>(
    null,
  );
  const request = useRef<AbortController | null>(null);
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
          action !== 'reading' &&
          action !== 'previewing' &&
          failure instanceof ApiReadError &&
          failure.status === 409
        ) {
          setConflict(true);
        }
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
    const file = !operation && !pendingCreate ? event.dataTransfer.files?.[0] : undefined;
    if (file) preview(file);
  }

  const visible = id ? Boolean(base) : !importing || Boolean(imported);
  const canSave = visible && !base?.disabled_at && !operation && !conflict && !confirmAction;
  const locked = Boolean(operation || pendingCreate);
  const readOnly = Boolean(base?.disabled_at || pendingCreate);

  function updateField(field: 'name' | 'description' | 'body', value: string) {
    setDraft((prev) => ({ ...prev, [field]: value }));
    setFields((prev) => ({ ...prev, [field]: '' }));
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || request.current) return;
    const parsed = SkillInputSchema.safeParse({
      ...draft,
      allowed_tools: toolText.trim() ? toolText.trim().split(/\s+/) : null,
    });
    if (!parsed.success) {
      const errors = Object.fromEntries(
        parsed.error.issues.map((i) => [i.path.join('.'), i.message]),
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
          if (failure instanceof ApiReadError && failure.status === 422 && failure.code)
            setPendingCreate(null);
          throw failure;
        }
      }
      if (!signal.aborted) onSaved(saved, 'saved');
    });
  }

  function runLifecycle(kind: 'disable' | 'enable' | 'delete') {
    if (!base || conflict) return;
    if ((kind === 'disable' && base.disabled_at) || (kind === 'enable' && !base.disabled_at))
      return;
    setConfirmAction(null);
    const op: Operation =
      kind === 'disable' ? 'disabling' : kind === 'enable' ? 'enabling' : 'deleting';
    void run(op, async (signal) => {
      if (kind === 'delete') {
        await deleteSkill(base.id, base.revision, signal);
        if (!signal.aborted) onDeleted?.({ id: base.id, name: base.name, revision: base.revision });
      } else {
        const saved = await (kind === 'disable' ? disableSkill : enableSkill)(
          base.id,
          base.revision,
          signal,
        );
        if (!signal.aborted) onSaved(saved, kind === 'disable' ? 'disabled' : 'enabled');
      }
    });
  }

  const confirm = confirmAction ? confirmMeta[confirmAction] : null;
  const fieldProps = (name: 'name' | 'description' | 'body', placeholder: string) => ({
    id: `${formId}-${name}`,
    value: draft[name],
    placeholder,
    readOnly,
    required: true,
    'aria-invalid': Boolean(fields[name]),
    'aria-describedby': `${formId}-${name}-hint${fields[name] ? ` ${formId}-${name}-error` : ''}`,
    onChange: (e: { currentTarget: { value: string } }) => updateField(name, e.currentTarget.value),
  });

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
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-separator/80 px-6 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Dialog.Title className="type-title-md text-foreground">
                {base?.name ?? (id ? '技能详情' : importing ? '导入 SKILL.md' : '新建技能')}
              </Dialog.Title>
              {base && (
                <span className="rounded-full bg-muted/60 px-2.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {base.disabled_at ? '已停用' : '已启用'} · v{base.revision}
                </span>
              )}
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
          <button
            type="button"
            disabled={locked}
            aria-label="关闭窗口"
            onClick={onClose}
            className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted disabled:opacity-45"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={save} noValidate className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-5 [overflow-wrap:anywhere]">
            {operation && (
              <p
                role="status"
                aria-label={operation === 'reading' && !base ? '正在读取技能' : undefined}
                className="text-xs font-medium text-muted-foreground"
              >
                {opLabels[operation]}
              </p>
            )}
            {error && <ErrorNotice message={error} />}
            {pendingCreate && !operation && (
              <p
                role="status"
                className="rounded-2xl border border-amber-500/35 bg-amber-500/8 px-4 py-3 text-xs text-amber-800 dark:text-amber-200"
              >
                保存结果未确认。请重试本次保存，以确认技能是否已创建。
              </p>
            )}
            {id && (!base || conflict) && !operation && (
              <div className="space-y-2 rounded-2xl border border-amber-500/35 bg-amber-500/8 p-4">
                {conflict && (
                  <p className="text-xs leading-5 text-amber-800 dark:text-amber-200">
                    当前版本或状态已变化，你未保存的内容仍保留在下方。请先读取最新版本核对差异，再决定是否提交。
                  </p>
                )}
                <button type="button" onClick={() => void load(Boolean(base))} className={secBtn}>
                  {conflict ? '读取最新版本并保留草稿' : '重新读取技能'}
                </button>
              </div>
            )}

            {importing && (
              <div className="space-y-3">
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (!locked) setDraggingFile(true);
                  }}
                  onDragLeave={() => setDraggingFile(false)}
                  onDrop={handleDrop}
                  className={`rounded-2xl border p-4 ${
                    draggingFile
                      ? 'border-brand bg-(--along-selection)/55'
                      : imported
                        ? 'border-brand/35 bg-(--along-selection)/30'
                        : 'border-dashed border-border bg-muted/25'
                  }`}
                >
                  <input
                    id={`${formId}-file`}
                    type="file"
                    aria-label="选择本地 SKILL.md 文件"
                    accept=".md,text/markdown"
                    disabled={locked}
                    className="sr-only"
                    onChange={(e) => {
                      const file = e.currentTarget.files?.[0];
                      e.currentTarget.value = '';
                      if (file) preview(file);
                    }}
                  />
                  {imported ? (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-foreground">
                          {imported.filename}
                        </p>
                        <p className="text-[11px] text-brand-ink">已解析，请核对下方字段后保存</p>
                      </div>
                      <label
                        htmlFor={`${formId}-file`}
                        className={`${secBtn} ${locked ? 'pointer-events-none opacity-50' : ''}`}
                      >
                        重新选择文件
                      </label>
                    </div>
                  ) : (
                    <label
                      htmlFor={`${formId}-file`}
                      className={`block py-2 text-center ${locked ? 'pointer-events-none opacity-50' : 'cursor-pointer'}`}
                    >
                      <span className="block text-sm font-medium text-foreground">
                        选择或拖拽本地 SKILL.md
                      </span>
                      <span className="mt-0.5 block text-xs text-muted-foreground">
                        支持 UTF-8 编码的 Markdown 文件，大小不超过 64 KiB
                      </span>
                    </label>
                  )}
                </div>
                {Object.keys(importFields).length > 0 && (
                  <ul className="space-y-1 rounded-2xl border border-red-500/30 bg-red-500/6 px-4 py-3 text-xs text-red-700">
                    {Object.entries(importFields).map(([f, msg]) => (
                      <li key={f}>
                        <span className="font-mono font-medium">{f}</span>：{msg}
                      </li>
                    ))}
                  </ul>
                )}
                {imported && Object.keys(imported.value.extras).length > 0 && (
                  <div className="space-y-1 rounded-2xl border border-separator/85 bg-muted/35 px-4 py-3 text-xs text-secondary-foreground">
                    <p className="font-medium text-foreground">
                      其他附加字段仅供预览，不会保存或改变授权。
                    </p>
                    {Object.entries(imported.value.extras).map(([k, v]) => (
                      <p key={k} className="text-muted-foreground">
                        <code className="font-mono text-foreground">{k}</code>：
                        {typeof v === 'string' ? v : JSON.stringify(v)}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            )}

            {reloaded && base && (
              <details className="rounded-2xl border border-separator/85 bg-muted/35 px-4 py-3 text-xs">
                <summary className="cursor-pointer font-medium text-foreground">
                  查看服务器最新版本 v{base.revision}，与下方保留的草稿比较
                </summary>
                <div className="mt-3 space-y-2 border-t border-separator/70 pt-3">
                  <p className="font-mono font-semibold text-foreground">{base.name}</p>
                  <p className="whitespace-pre-wrap text-secondary-foreground">
                    {base.description}
                  </p>
                  <pre className="max-h-44 overflow-auto rounded-xl border border-separator/70 bg-surface p-3 whitespace-pre-wrap text-[11px] leading-5">
                    {base.body}
                  </pre>
                </div>
              </details>
            )}

            {visible && (
              <fieldset
                disabled={Boolean(operation) || Boolean(confirmAction)}
                className="space-y-4 rounded-2xl border border-separator/85 bg-surface p-4.5 shadow-2xs"
              >
                <FieldShell
                  id={`${formId}-name`}
                  label="名称"
                  hint="1–64 个小写字母、数字或单个连字符，连字符不能位于首尾。"
                  error={fields.name}
                >
                  <Input
                    {...fieldProps('name', '例如 weekly-report')}
                    variant="flat"
                    className="font-mono"
                  />
                </FieldShell>
                <FieldShell
                  id={`${formId}-description`}
                  label="用途"
                  hint="说明适用场景与预期产出，方便 Bot 识别与调用。"
                  error={fields.description}
                  counter={`${draft.description.length} / ${SKILL_DESCRIPTION_MAX_CHARS}`}
                  overLimit={draft.description.length > SKILL_DESCRIPTION_MAX_CHARS}
                >
                  <textarea
                    {...fieldProps('description', '简要说明何时应调用这个技能…')}
                    rows={2}
                    className={`${textareaCls} text-sm leading-5 ${readOnly ? 'opacity-80' : ''}`}
                  />
                </FieldShell>
                <FieldShell
                  id={`${formId}-body`}
                  label="正文"
                  hint="仅保存纯文本步骤（UTF-8 Markdown），路径、链接和代码均视为文本。"
                  error={fields.body}
                  counter={`${formatUtf8Size(bodyBytes)} / ${formatUtf8Size(SKILL_BODY_MAX_BYTES)}`}
                  overLimit={bodyBytes > SKILL_BODY_MAX_BYTES}
                >
                  <textarea
                    {...fieldProps('body', '以 Markdown 编写具体步骤、格式要求与边界说明…')}
                    rows={8}
                    className={`${textareaCls} min-h-[168px] font-mono text-[13px] leading-6 ${readOnly ? 'opacity-80' : ''}`}
                  />
                </FieldShell>
                <FieldShell
                  id={`${formId}-allowed_tools`}
                  label="允许的工具（可选）"
                  hint="每行一个精确工具名。非空声明只缩小 Bot 已授权的工具范围，不新增授权；留空或清空即继承 Bot 权限。"
                  error={Object.entries(fields).find(([k]) => k.startsWith('allowed_tools'))?.[1]}
                >
                  <textarea
                    id={`${formId}-allowed_tools`}
                    value={toolText}
                    onChange={(e) => setToolText(e.currentTarget.value)}
                    readOnly={readOnly}
                    rows={3}
                    className={`${textareaCls} font-mono text-sm`}
                    aria-describedby={`${formId}-allowed_tools-hint`}
                  />
                </FieldShell>
              </fieldset>
            )}
          </div>

          {confirm ? (
            <section
              aria-label={confirm.ariaLabel}
              className={`shrink-0 space-y-3 border-t px-6 py-4 text-xs ${confirm.band}`}
            >
              <p className="font-semibold text-foreground">
                确定{confirm.verb}「{base?.name}」？
              </p>
              <p role="status" className="leading-5 text-secondary-foreground">
                {confirm.body}
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" onClick={() => setConfirmAction(null)} className={secBtn}>
                  {confirm.cancel}
                </button>
                <button
                  type="button"
                  onClick={() => runLifecycle(confirmAction!)}
                  className={`inline-flex h-8 cursor-pointer items-center rounded-full px-3.5 text-xs font-medium text-white shadow-2xs ${confirm.btn}`}
                >
                  {confirm.confirm}
                </button>
              </div>
            </section>
          ) : (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-separator/80 bg-muted/20 px-6 py-3.5">
              <div className="flex flex-wrap items-center gap-1">
                {base && !base.disabled_at && (
                  <button
                    type="button"
                    disabled={Boolean(operation) || conflict}
                    onClick={() => setConfirmAction('disable')}
                    className="inline-flex h-9 cursor-pointer items-center rounded-full px-3 text-xs font-medium text-amber-700 hover:bg-amber-500/10 disabled:opacity-45"
                  >
                    停用
                  </button>
                )}
                {base && (
                  <button
                    type="button"
                    disabled={Boolean(operation) || conflict}
                    onClick={() => setConfirmAction('delete')}
                    className="inline-flex h-9 cursor-pointer items-center rounded-full px-3 text-xs font-medium text-red-600 hover:bg-red-500/10 disabled:opacity-45"
                  >
                    删除
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" disabled={locked} onClick={onClose} className={secBtn}>
                  {base?.disabled_at ? '关闭' : '取消'}
                </button>
                {base?.disabled_at ? (
                  <Button
                    type="button"
                    color="primary"
                    disabled={Boolean(operation) || conflict}
                    onClick={() => runLifecycle('enable')}
                    className="along-account-cta rounded-full shadow-xs"
                  >
                    重新启用
                  </Button>
                ) : visible ? (
                  <Button
                    type="submit"
                    color="primary"
                    disabled={!canSave}
                    className="along-account-cta rounded-full shadow-xs"
                  >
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
