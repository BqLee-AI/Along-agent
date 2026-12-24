'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ApiReadError } from '@/shared/http/client';
import { ErrorNotice } from '@/shared/ui/page';
import {
  foldChoices,
  saveStandingTask,
  standingError,
  type StandingDefinition,
  type StandingOptions,
  type StandingPrefill,
  type StandingTask,
} from '../model/standing-task';
import {
  createDefinition,
  initialDraft,
  sourceKey,
  useStandingWrite,
  type StandingDraft,
} from '../viewmodel/use-standing-task';
import {
  cadenceLabel,
  controlFocus,
  deliveryLabels,
  editorPanel,
  muted,
  sourceLabels,
} from './standing-task-presentation';
import { StandingDraftForm } from './standing-draft-form';

export function StandingTaskEditor({
  options,
  task,
  prefill,
  scheduleDetails,
  embedded,
  onCancel,
  onSaved,
}: {
  options: StandingOptions;
  task?: StandingTask;
  prefill?: StandingPrefill;
  scheduleDetails?: unknown;
  embedded?: boolean;
  onCancel: () => void;
  onSaved: (task: StandingTask) => void;
}) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [edit] = useState(() => (task ? { id: task.id, revision: task.revision } : undefined));
  const [draft, setDraft] = useState(() => initialDraft(options, task, prefill));
  const [review, setReview] = useState<StandingDefinition | null>(null);
  const [validation, setValidation] = useState<string | null>(null);
  const [choices, setChoices] = useState(() =>
    foldChoices(scheduleDetails ?? task?.scheduleError?.details),
  );
  const write = useStandingWrite();
  useEffect(() => {
    heading.current?.focus();
  }, [review]);
  const botName = options.bots.find((bot) => bot.id === draft.botId)?.name ?? task?.botName;
  const selectedSources = new Set(draft.sources.map(sourceKey));
  function change(update: Partial<StandingDraft>) {
    write.reset();
    setValidation(null);
    if ('cadence' in update || 'timezone' in update) {
      setChoices([]);
      update.fold = 'none';
    }
    setDraft({ ...draft, ...update });
  }
  async function confirm(input: StandingDefinition) {
    const result = await write.submit('save', (requestId) =>
      saveStandingTask(input, requestId, edit),
    );
    if (result.ok) onSaved(result.value);
  }
  const candidates = write.error instanceof ApiReadError ? foldChoices(write.error.details) : [];
  function reviseSchedule() {
    if (candidates.length) setChoices(candidates);
    // Going back clears the notice, but only changing the draft invalidates a lost-response retry.
    write.clearError();
    setReview(null);
  }
  const editSchedule =
    candidates.length > 0 ||
    (write.error instanceof ApiReadError &&
      (write.error.code === 'NONEXISTENT_LOCAL_TIME' || write.error.code === 'UNKNOWN_TIMEZONE'));
  return (
    <section className={editorPanel(embedded)} aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`} ref={heading} tabIndex={-1} className="type-title-md">
        {review ? '审阅常事委托' : task ? '编辑常事' : '新建常事草稿'}
      </h3>
      {review ? (
        <>
          <p className={muted}>
            明确确认后才会保存委托。Bot
            只可使用下列来源进行只读核对和生成私人草稿，不修改原稿、不代发第三方消息，也不继续旧批准。
          </p>
          <dl className="type-body-sm grid gap-3 @lg:grid-cols-2">
            <ReviewField label="常事名称" value={review.title} />
            <ReviewField label="负责 Bot" value={botName ?? review.botId} />
            <ReviewField label="适用范围" value={review.scope} />
            <ReviewField label="期望产出" value={review.output} />
            <ReviewField
              label="允许使用的来源"
              value={options.sources
                .filter((source) => selectedSources.has(sourceKey(source)))
                .map((source) => `${sourceLabels[source.kind]}：${source.label}`)
                .join('；')}
            />
            <ReviewField label="允许使用的工具" value="选定来源的只读查询，不启用 Bot 的其他工具" />
            <div className="min-w-0">
              <dt className={muted}>模型目的地</dt>
              <dd>
                {review.destination.model_id}
                {options.destination?.providerName
                  ? ` · ${options.destination.providerName}`
                  : null}
                <details className={`mt-1 ${muted}`}>
                  <summary className={`w-fit cursor-pointer ${controlFocus}`}>查看技术标识</summary>
                  <p>提供方 ID：{review.destination.provider_id}</p>
                  <p>版本 ID：{review.destination.version_id}</p>
                </details>
              </dd>
            </div>
            <ReviewField
              label="固定节律与时区"
              value={`${cadenceLabel(review.cadence)} · ${review.timezone}${review.fold === 'none' ? '' : ` · 重复时选择${review.fold === 'first' ? '第一次' : '第二次'}`}`}
            />
            <ReviewField
              label="交付"
              value={`${deliveryLabels[review.delivery]} · ${review.deliverOnlyOnChange ? '仅有实质变化时交付' : '每次成功核对交付私人草稿'}`}
            />
            <ReviewField
              label="外部行动提案"
              value={
                review.actionProposalPolicy?.enabled
                  ? `已启用（仅建待批提案，不自动执行）：${review.actionProposalPolicy.allowedActions
                      .map((a) => (a === 'email_send' ? '发送邮件' : '新建飞书日程'))
                      .join('、')}`
                  : '已关闭（仅只读核对与私人草稿）'
              }
            />
          </dl>
          <p className={muted}>
            下一触发点由服务端裁决；未通过校验不会启用或更改常事。
            {task?.status === 'paused' ? '这条常事将保持暂停，需另行恢复。' : ''}
          </p>
          {write.error ? (
            <ErrorNotice message={standingError(write.error)}>
              {candidates.length ? (
                <ul className="type-body-sm list-disc pl-5">
                  {candidates.map((candidate) => (
                    <li key={candidate.fold_choice}>{candidate.display}</li>
                  ))}
                </ul>
              ) : null}
            </ErrorNotice>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {editSchedule ? null : (
              <Button type="button" disabled={write.busy} onClick={() => void confirm(review)}>
                {write.busy ? '正在确认…' : task ? '确认更新常事' : '确认启用常事'}
              </Button>
            )}
            <Button
              type="button"
              variant="glass"
              color="default"
              disabled={write.busy}
              onClick={reviseSchedule}
            >
              {editSchedule ? '返回调整节律' : '返回编辑'}
            </Button>
            <Button
              type="button"
              variant="clear"
              color="default"
              disabled={write.busy}
              onClick={onCancel}
            >
              放弃草稿
            </Button>
          </div>
        </>
      ) : (
        <StandingDraftForm
          id={id}
          draft={draft}
          choices={choices}
          options={options}
          botName={botName}
          prefilled={Boolean(prefill)}
          validation={validation}
          change={change}
          onCancel={onCancel}
          onReview={() => {
            const definition = createDefinition(draft, options);
            if (typeof definition === 'string') {
              setValidation(definition);
              return;
            }
            if (choices.length && draft.fold === 'none') {
              setValidation('请选择重复时刻的第一次或第二次。');
              return;
            }
            setValidation(null);
            setReview(definition);
          }}
        />
      )}
    </section>
  );
}

function ReviewField({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className={muted}>{label}</dt>
      <dd className="whitespace-pre-wrap">{value}</dd>
    </div>
  );
}
