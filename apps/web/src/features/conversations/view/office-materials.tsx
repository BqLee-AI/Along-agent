'use client';

import { useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from 'react';
import Link from 'next/link';
import { useOptionalModelCatalog } from '@/features/model-settings/viewmodel/model-catalog-context';
import { resolveModelReadiness } from '@/features/model-settings/model/model-readiness';
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ClipboardList,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  GitCompareArrows,
  LoaderCircle,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { z } from 'zod';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { formatBytes } from '@/shared/format/bytes';
import { readEnvelope } from '@/shared/http/client';
import { api, writeOptions } from '@/shared/http/eden';
import { MeSchema } from '@/shared/session/identity';
import {
  analyzeOfficeCsv,
  compareOfficeCsv,
  officeReport,
  OFFICE_CSV_BYTES,
  OFFICE_NOTES_BYTES,
  readOfficeFile,
  type OfficeAnalysis,
  type OfficeComparison,
} from '@along/office-materials';

const summaryResult = z.object({ summary: z.string() });
const downloadBtnClass =
  'along-control inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-surface px-3.5 text-xs font-medium text-foreground shadow-2xs hover:border-brand/40';
const errorAlertClass =
  'along-feedback rounded-xl border border-destructive/30 bg-destructive/6 px-3.5 py-2.5 text-xs font-medium text-destructive';

type Report = { analysis: OfficeAnalysis | null; notes: string };
type ToolDialogKind = keyof typeof TOOL_META | null;

function download(filename: string, type: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function useAbortable() {
  const ref = useRef<AbortController | null>(null);
  useEffect(() => () => ref.current?.abort(), []);
  return {
    abort: () => ref.current?.abort(),
    start: () => {
      ref.current?.abort();
      return (ref.current = new AbortController());
    },
  };
}

const StatGrid = ({
  items,
  cols = 'grid-cols-2',
}: {
  items: [string, string | number, string][];
  cols?: string;
}) => (
  <dl className={`grid gap-2.5 ${cols}`}>
    {items.map(([label, value, tone]) => (
      <div key={label} className="rounded-xl border border-separator/80 bg-surface px-3 py-2.5">
        <dt className="text-[11px] text-muted-foreground">{label}</dt>
        <dd className={`mt-1 text-xl font-semibold tabular-nums ${tone}`}>{value}</dd>
      </div>
    ))}
  </dl>
);

const FormFooter = ({
  resetLabel,
  submitLabel,
  pendingLabel,
  pending,
  resetDisabled,
  submitDisabled,
  onReset,
}: {
  resetLabel: string;
  submitLabel: string;
  pendingLabel: string;
  pending: boolean;
  resetDisabled: boolean;
  submitDisabled: boolean;
  onReset: () => void;
}) => (
  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-separator/75 pt-4">
    <button
      type="button"
      disabled={resetDisabled}
      onClick={onReset}
      className="along-control inline-flex h-9 cursor-pointer items-center rounded-full px-3.5 text-xs font-medium text-secondary-foreground hover:bg-muted hover:text-foreground disabled:opacity-45"
    >
      {resetLabel}
    </button>
    <Button
      type="submit"
      color="primary"
      className="along-account-cta rounded-full px-5"
      disabled={submitDisabled}
    >
      {pending ? <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> : null}
      {pending ? pendingLabel : submitLabel}
    </Button>
  </div>
);

function FileDropCard({
  label,
  hint,
  accept,
  file,
  icon: Icon,
  disabled,
  onChange,
}: {
  label: string;
  hint: string;
  accept: string;
  file: File | null;
  icon: typeof FileText;
  disabled?: boolean;
  onChange: (next: File | null) => void;
}) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (!disabled && e.dataTransfer.files?.[0]) onChange(e.dataTransfer.files[0]);
  };

  return (
    <div className="min-w-0 space-y-1.5">
      <label htmlFor={id} className="type-label-md block text-foreground">
        {label}
      </label>
      <div
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`along-control relative flex min-h-[104px] flex-col justify-center rounded-2xl border p-3.5 transition-colors has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-ring ${
          dragging
            ? 'border-brand bg-(--along-selection)/55'
            : file
              ? 'border-brand/35 bg-(--along-selection)/30'
              : 'border-dashed border-border bg-muted/25 hover:border-brand/45 hover:bg-muted/45'
        }`}
      >
        <input
          ref={inputRef}
          id={id}
          type="file"
          aria-label={label}
          accept={accept}
          disabled={disabled}
          className="sr-only"
          onChange={(e) => {
            onChange(e.currentTarget.files?.[0] ?? null);
            e.currentTarget.value = '';
          }}
        />
        {file ? (
          <div className="flex items-center justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <Icon className="size-5 shrink-0 text-brand-ink" aria-hidden="true" />
              <div className="min-w-0">
                <p className="truncate text-xs font-medium text-foreground" title={file.name}>
                  {file.name}
                </p>
                <p className="text-[11px] tabular-nums text-muted-foreground">
                  {formatBytes(file.size)}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={disabled}
              aria-label={`移除 ${label}`}
              onClick={() => {
                if (inputRef.current) inputRef.current.value = '';
                onChange(null);
              }}
              className="along-control inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-surface hover:text-foreground disabled:opacity-50"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        ) : (
          <label
            htmlFor={id}
            className="flex cursor-pointer flex-col items-center gap-1.5 text-center"
          >
            <Upload className="size-4 text-muted-foreground" aria-hidden="true" />
            <span className="text-xs font-medium text-foreground">点击或拖拽选择文件</span>
            <span className="text-[11px] text-muted-foreground">{hint}</span>
          </label>
        )}
      </div>
    </div>
  );
}

async function readComparisonFile(file: File | null, label: string): Promise<string> {
  try {
    if (!file?.name) throw new Error('请选择任务 CSV。');
    return await readOfficeFile(file, OFFICE_CSV_BYTES);
  } catch (e) {
    throw new Error(`${label}：${e instanceof Error ? e.message : '文件读取失败。'}`);
  }
}

function TaskComparisonForm() {
  const [previousFile, setPreviousFile] = useState<File | null>(null);
  const [currentFile, setCurrentFile] = useState<File | null>(null);
  const [result, setResult] = useState<OfficeComparison | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const req = useAbortable();

  const clearResult = () => {
    req.abort();
    setResult(null);
    setError('');
    setPending(false);
  };

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearResult();
    const { signal } = req.start();
    setPending(true);
    try {
      const [before, after] = await Promise.all([
        readComparisonFile(previousFile, '旧版'),
        readComparisonFile(currentFile, '新版'),
      ]);
      if (!signal.aborted) setResult(compareOfficeCsv(before, after));
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : '任务表比较失败。');
    } finally {
      if (!signal.aborted) setPending(false);
    }
  }

  return (
    <form className="space-y-5" onSubmit={compare}>
      <div className="grid gap-3.5 sm:grid-cols-2">
        {(
          [
            ['旧版任务表', 'UTF-8 CSV · 作为对比基准', previousFile, setPreviousFile],
            ['新版任务表', 'UTF-8 CSV · 最新任务快照', currentFile, setCurrentFile],
          ] as const
        ).map(([label, hint, file, setter]) => (
          <FileDropCard
            key={label}
            label={label}
            hint={hint}
            accept=".csv,text/csv"
            file={file}
            icon={FileSpreadsheet}
            disabled={pending}
            onChange={(next) => {
              clearResult();
              setter(next);
            }}
          />
        ))}
      </div>
      <p className="rounded-xl border border-separator/75 bg-muted/30 px-3.5 py-2.5 text-xs leading-5 text-muted-foreground">
        CSV 须包含{' '}
        <code className="font-mono text-foreground">task_id, title, owner, due_date, status</code>{' '}
        五列（顺序不限）。文件仅在当前浏览器本地读取，不上传或修改原件。
      </p>
      {error ? (
        <p role="alert" className={errorAlertClass}>
          {error}
        </p>
      ) : null}
      {result ? (
        <div className="space-y-4 rounded-2xl border border-brand/25 bg-(--along-selection)/25 p-4">
          <p role="status" className="text-xs font-medium text-brand-ink">
            {`对比完成：新增 ${result.counts.added} 项，延期 ${result.counts.postponed} 项，本次完成 ${result.counts.completed} 项，新版缺失 ${result.counts.missing} 项。`}
          </p>
          <StatGrid
            cols="grid-cols-2 sm:grid-cols-4"
            items={[
              ['新增任务', result.counts.added, 'text-brand-ink'],
              ['日期延期', result.counts.postponed, 'text-amber-600 dark:text-amber-400'],
              ['本次完成', result.counts.completed, 'text-brand-ink'],
              ['新版缺失', result.counts.missing, 'text-secondary-foreground'],
            ]}
          />
          <div className="flex justify-end">
            <Button
              type="button"
              variant="solid"
              color="primary"
              className="along-account-cta rounded-full px-4"
              onClick={() => download('task-list-changes.md', 'text/markdown', result.markdown)}
            >
              <Download className="size-4" aria-hidden="true" />
              下载变更报告
            </Button>
          </div>
        </div>
      ) : null}
      <FormFooter
        resetLabel="清空材料"
        submitLabel="开始对比"
        pendingLabel="正在对比…"
        pending={pending}
        resetDisabled={pending || (!previousFile && !currentFile && !result)}
        submitDisabled={pending || !previousFile || !currentFile}
        onReset={() => {
          clearResult();
          setPreviousFile(null);
          setCurrentFile(null);
        }}
      />
    </form>
  );
}

function CopySummaryButton({ summary }: { summary: string }) {
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const attempt = useRef(0);
  useEffect(
    () => () => {
      attempt.current++;
      window.clearTimeout(timer.current);
    },
    [],
  );

  async function copy() {
    const id = ++attempt.current;
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(summary);
      if (id === attempt.current) setFeedback('copied');
    } catch {
      if (id === attempt.current) setFeedback('failed');
    }
    if (id === attempt.current) timer.current = window.setTimeout(() => setFeedback(null), 1800);
  }

  return (
    <button
      type="button"
      onClick={() => void copy()}
      aria-live="polite"
      className="along-control inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      {feedback === 'copied' ? (
        <Check className="size-3 text-brand-ink" aria-hidden="true" />
      ) : (
        <Copy className="size-3" aria-hidden="true" />
      )}
      {feedback === 'copied' ? '已复制' : feedback === 'failed' ? '复制失败，请手动复制' : '复制'}
    </button>
  );
}

function OfficeForm() {
  const modelCatalog = useOptionalModelCatalog();
  const modelReady =
    !modelCatalog ||
    modelCatalog.state !== 'ready' ||
    resolveModelReadiness(modelCatalog.snapshot).status === 'ready';
  const [notesFile, setNotesFile] = useState<File | null>(null);
  const [tasksFile, setTasksFile] = useState<File | null>(null);
  const [cutoff, setCutoff] = useState('');
  const [report, setReport] = useState<Report | null>(null);
  const [summary, setSummary] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'files' | 'summary' | null>(null);
  const req = useAbortable();

  const clearResult = () => {
    req.abort();
    setReport(null);
    setSummary('');
    setError('');
    setPending(null);
  };

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearResult();
    const { signal } = req.start();
    setPending('files');
    try {
      if (!tasksFile && !notesFile) throw new Error('请至少选择一份纪要或任务表。');
      if (tasksFile && !/\.csv$/iu.test(tasksFile.name)) throw new Error('任务表须为 .csv 文件。');
      if (notesFile && !/\.(txt|md|markdown)$/iu.test(notesFile.name))
        throw new Error('纪要须为 TXT 或 Markdown 文件。');
      const [taskText, notesText] = await Promise.all([
        tasksFile ? readOfficeFile(tasksFile, OFFICE_CSV_BYTES) : null,
        notesFile ? readOfficeFile(notesFile, OFFICE_NOTES_BYTES) : '',
      ]);
      if (!signal.aborted)
        setReport({
          analysis: taskText !== null ? analyzeOfficeCsv(taskText, cutoff) : null,
          notes: notesText,
        });
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : '资料处理失败。');
    } finally {
      if (!signal.aborted) setPending(null);
    }
  }

  async function summarize(notes: string) {
    if (!modelReady) return;
    const { signal } = req.start();
    setError('');
    setPending('summary');
    try {
      const me = MeSchema.parse(await readEnvelope(await api.api.v1.me.get({ fetch: { signal } })));
      const result = await api.api.v1['model-providers'].actions['summarize-notes'].post(
        { notes },
        writeOptions(me.csrf_token, signal),
      );
      const { summary: text } = summaryResult.parse(await readEnvelope(result));
      if (!signal.aborted) setSummary(text);
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : '纪要摘要失败。');
    } finally {
      if (!signal.aborted) setPending(null);
    }
  }

  const dropFields = [
    [
      '会议纪要（可选）',
      'TXT / Markdown 文件',
      '.txt,.md,.markdown',
      notesFile,
      FileText,
      setNotesFile,
    ],
    [
      '任务表（可选）',
      'UTF-8 CSV · 最多 5000 条',
      '.csv,text/csv',
      tasksFile,
      FileSpreadsheet,
      setTasksFile,
    ],
  ] as const;

  return (
    <form className="space-y-5" onSubmit={generate}>
      <div className="grid gap-3.5 sm:grid-cols-2">
        {dropFields.map(([label, hint, accept, file, icon, setter]) => (
          <FileDropCard
            key={label}
            label={label}
            hint={hint}
            accept={accept}
            file={file}
            icon={icon}
            disabled={pending !== null}
            onChange={(next) => {
              clearResult();
              setter(next);
            }}
          />
        ))}
      </div>
      <div className="space-y-1.5 rounded-2xl border border-separator/75 bg-muted/20 p-4">
        <Label htmlFor="office-cutoff-date" className="type-label-md text-foreground">
          逾期统计截至日{tasksFile ? '（导入任务表时必填）' : '（导入任务表时使用）'}
        </Label>
        <Input
          id="office-cutoff-date"
          type="date"
          variant="flat"
          value={cutoff}
          disabled={pending !== null}
          onChange={(e) => {
            clearResult();
            setCutoff(e.target.value);
          }}
        />
        <p className="text-[11px] leading-5 text-muted-foreground">
          任务表须包含{' '}
          <code className="font-mono text-secondary-foreground">
            task_id, title, owner, due_date, status
          </code>{' '}
          五列，早于截至日且未完成的任务计为逾期。
        </p>
      </div>
      {error ? (
        <p role="alert" className={errorAlertClass}>
          {error}
        </p>
      ) : null}
      {report ? (
        <div className="space-y-4 rounded-2xl border border-brand/25 bg-(--along-selection)/25 p-4">
          {report.analysis ? (
            <StatGrid
              items={[
                ['已检查任务', `${report.analysis.total} 条`, 'text-foreground'],
                [
                  '逾期未完成',
                  `${report.analysis.overdue} 条`,
                  report.analysis.overdue > 0
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-brand-ink',
                ],
              ]}
            />
          ) : (
            <p role="status" className="text-xs font-medium text-brand-ink">
              纪要已在本地载入，可直接下载报告。
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                download(
                  'office-report.md',
                  'text/markdown',
                  officeReport(report.analysis?.markdown ?? '', report.notes, summary),
                )
              }
              className={downloadBtnClass}
            >
              <Download className="size-3.5 text-brand-ink" aria-hidden="true" />
              下载 Markdown 报告
            </button>
            {report.analysis ? (
              <button
                type="button"
                onClick={() => download('task-summary.csv', 'text/csv', report.analysis!.csv)}
                className={downloadBtnClass}
              >
                <Download className="size-3.5 text-brand-ink" aria-hidden="true" />
                下载 CSV 汇总
              </button>
            ) : null}
            <Link
              href="/conversations?intent=reminder"
              className="along-control inline-flex h-9 items-center gap-1 rounded-full px-3 text-xs font-medium text-brand-ink hover:bg-surface/80"
            >
              去对话设提醒
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </Link>
          </div>
          {report.notes ? (
            <div className="space-y-3 border-t border-separator/70 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-secondary-foreground">
                  {modelReady ? (
                    '需要提炼要点？可显式发送给默认模型生成摘要。'
                  ) : (
                    <>
                      默认模型不可用，请先配置模型再生成 AI 纪要摘要。{' '}
                      <Link
                        href="/models"
                        className="font-medium text-brand-ink underline underline-offset-4"
                      >
                        前往配置模型
                      </Link>
                    </>
                  )}
                </p>
                <button
                  type="button"
                  disabled={pending !== 'summary' && (!modelReady || !!summary)}
                  onClick={() =>
                    pending === 'summary'
                      ? (req.abort(), setPending(null))
                      : void summarize(report.notes)
                  }
                  className={
                    pending === 'summary'
                      ? 'along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-destructive/30 bg-surface px-3 text-xs font-medium text-destructive'
                      : 'along-control inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-brand px-3.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50'
                  }
                >
                  {pending === 'summary' ? (
                    <LoaderCircle className="along-spinner size-3.5" aria-hidden="true" />
                  ) : (
                    <Sparkles className="size-3.5" aria-hidden="true" />
                  )}
                  {pending === 'summary' ? '停止等待' : summary ? '已生成摘要' : '生成 AI 纪要摘要'}
                </button>
              </div>
              {summary ? (
                <div className="space-y-2 rounded-xl border border-separator/80 bg-surface p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-muted-foreground">模型摘要</span>
                    <CopySummaryButton summary={summary} />
                  </div>
                  <p
                    role="status"
                    className="text-xs leading-6 whitespace-pre-wrap text-foreground"
                  >
                    {summary}
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <FormFooter
        resetLabel="清空"
        submitLabel="生成汇总报告"
        pendingLabel="正在处理…"
        pending={pending === 'files'}
        resetDisabled={pending !== null || (!notesFile && !tasksFile && !cutoff && !report)}
        submitDisabled={pending !== null || (!notesFile && !tasksFile)}
        onReset={() => {
          clearResult();
          setNotesFile(null);
          setTasksFile(null);
          setCutoff('');
        }}
      />
    </form>
  );
}

const TOOL_META = {
  'office-summary': {
    title: '纪要与任务汇总',
    subtitle: '本地解析会议纪要或 CSV 任务表，统计逾期并导出汇总报告',
    description:
      '导入会议纪要或 CSV 任务表，自动统计逾期项、导出汇总报告，也可选调用模型提炼纪要摘要。',
    icon: ClipboardList,
    widthClass: 'max-w-[600px]!',
    tags: ['TXT / MD 纪要', 'CSV 逾期统计', '可选 AI 摘要'],
  },
  'task-compare': {
    title: '任务表版本对比',
    subtitle: '纯离线比对两版 CSV 任务清单，自动识别新增、延期与完成项',
    description:
      '对比旧版与新版两份任务 CSV，按任务 ID 找出新增、延期、本次完成与缺失项并导出变更周报。',
    icon: GitCompareArrows,
    widthClass: 'max-w-[580px]!',
    tags: ['旧版 vs 新版', '延期与完成追踪', '导出 Markdown'],
  },
} as const;

export function OfficeMaterials() {
  const [activeTool, setActiveTool] = useState<ToolDialogKind>(null);
  const meta = activeTool ? TOOL_META[activeTool] : null;
  const ActiveIcon = meta?.icon ?? ClipboardList;

  return (
    <section aria-labelledby="local-office-tools-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <h2
          id="local-office-tools-heading"
          className="type-label-sm tracking-wide text-muted-foreground"
        >
          本地办公工具箱
        </h2>
        <span className="text-[11px] text-muted-foreground">
          文件仅在浏览器本地处理，不自动上传
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3.5 @xl/workspace:grid-cols-2">
        {(
          Object.entries(TOOL_META) as [
            keyof typeof TOOL_META,
            (typeof TOOL_META)[keyof typeof TOOL_META],
          ][]
        ).map(([key, tool]) => {
          const Icon = tool.icon;
          return (
            <button
              key={key}
              type="button"
              onClick={() => setActiveTool(key)}
              className="along-card-interactive group flex min-w-0 cursor-pointer flex-col justify-between gap-4 rounded-2xl border border-separator/90 bg-surface p-5 text-left focus-visible:outline-2 focus-visible:outline-ring"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <span
                    className="grid size-11 shrink-0 place-items-center rounded-2xl bg-(--along-selection)/80 text-brand-ink"
                    aria-hidden="true"
                  >
                    <Icon className="size-5" strokeWidth={1.9} />
                  </span>
                  <ArrowUpRight
                    className="size-4 shrink-0 text-muted-foreground/70 group-hover:text-brand-ink"
                    aria-hidden="true"
                  />
                </div>
                <h3 className="type-title-sm text-foreground">{tool.title}</h3>
                <p className="text-xs leading-5 text-muted-foreground">{tool.description}</p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-secondary-foreground">
                {tool.tags.map((tag) => (
                  <span key={tag} className="rounded-full bg-muted/75 px-2.5 py-0.5">
                    {tag}
                  </span>
                ))}
              </div>
            </button>
          );
        })}
      </div>

      <Dialog open={activeTool !== null} onOpenChange={(open) => !open && setActiveTool(null)}>
        <Dialog.Content
          material="panel"
          data-testid="materials-tool-dialog"
          initialFocus={false}
          showCloseButton={false}
          className={`along-dialog-surface along-dialog-form max-h-[86dvh] w-[calc(100vw-2rem)] ${meta?.widthClass ?? 'max-w-[580px]!'} flex-col gap-0 overflow-hidden! rounded-[24px] border border-border/85 p-0 shadow-2xl`}
        >
          {meta && activeTool ? (
            <>
              <header className="flex shrink-0 items-center justify-between gap-4 border-b border-separator/80 bg-(--along-sidebar)/60 px-6 py-4.5">
                <div className="flex min-w-0 items-center gap-3.5">
                  <ActiveIcon
                    className="size-5 shrink-0 text-brand-ink"
                    strokeWidth={1.9}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <Dialog.Title className="type-title-md truncate text-foreground">
                      {meta.title}
                    </Dialog.Title>
                    <Dialog.Description className="mt-0.5 truncate text-xs text-muted-foreground">
                      {meta.subtitle}
                    </Dialog.Description>
                  </div>
                </div>
                <Dialog.Close
                  render={
                    <button
                      type="button"
                      aria-label={`关闭${meta.title}`}
                      className="along-control inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    />
                  }
                >
                  <X className="size-4" aria-hidden="true" />
                </Dialog.Close>
              </header>
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5">
                {activeTool === 'office-summary' ? <OfficeForm /> : <TaskComparisonForm />}
              </div>
            </>
          ) : null}
        </Dialog.Content>
      </Dialog>
    </section>
  );
}
