import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import type { FoldChoice, StandingOptions } from '../model/standing-task';
import { sourceKey, type StandingDraft } from '../viewmodel/use-standing-task';
import {
  Field,
  deliveryLabels,
  muted,
  selectClass,
  sourceLabels,
} from './standing-task-presentation';

import { StandingScheduleFields } from './standing-schedule-fields';

export function StandingDraftForm({
  id,
  draft,
  choices,
  options,
  botName,
  prefilled,
  validation,
  change,
  onReview,
  onCancel,
}: {
  id: string;
  draft: StandingDraft;
  choices: FoldChoice[];
  options: StandingOptions;
  botName?: string;
  prefilled: boolean;
  validation: string | null;
  change: (update: Partial<StandingDraft>) => void;
  onReview: () => void;
  onCancel: () => void;
}) {
  const availableSources = new Set(options.sources.map(sourceKey));
  const selectedSources = new Set(draft.sources.map(sourceKey));
  return (
    <form
      className="space-y-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onReview();
      }}
    >
      <p className={muted}>
        {prefilled
          ? '这条回复只用于预填草稿。请核对并补齐缺项；放弃不会开启任何后台任务。'
          : '先填写委托，再审阅并明确确认。'}
      </p>
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Field label="常事名称" id={`${id}-title`}>
          <Input
            id={`${id}-title`}
            required
            variant="glass"
            maxLength={120}
            value={draft.title}
            onChange={(event) => change({ title: event.target.value })}
          />
        </Field>
        <Field label="负责 Bot" id={`${id}-bot`}>
          <select
            id={`${id}-bot`}
            required
            className={selectClass}
            value={draft.botId}
            onChange={(event) => change({ botId: event.target.value })}
          >
            <option value="">请选择 Bot</option>
            {draft.botId && !options.bots.some((bot) => bot.id === draft.botId) ? (
              <option value={draft.botId} disabled>
                {botName ?? '原回复的 Bot'}（不可用）
              </option>
            ) : null}
            {options.bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="适用范围" id={`${id}-scope`}>
          <Textarea
            id={`${id}-scope`}
            required
            variant="glass"
            rows={3}
            maxLength={2000}
            value={draft.scope}
            onChange={(event) => change({ scope: event.target.value })}
          />
        </Field>
        <Field label="期望产出" id={`${id}-output`}>
          <Textarea
            id={`${id}-output`}
            required
            variant="glass"
            rows={3}
            maxLength={2000}
            value={draft.output}
            onChange={(event) => change({ output: event.target.value })}
          />
        </Field>
      </div>
      <fieldset className="min-w-0 space-y-2">
        <legend className="font-medium">允许使用的来源（1–12 项）</legend>
        {!options.sources.length ? (
          <p className={muted}>暂无可选来源。请先连接或授权所需来源。</p>
        ) : null}
        {[
          ...options.sources,
          ...draft.sources
            .filter((item) => !availableSources.has(sourceKey(item)))
            .map((item) => ({ ...item, label: `${item.id}（不可用，请移除）` })),
        ].map((option) => {
          const key = sourceKey(option);
          const checked = selectedSources.has(key);
          return (
            <label key={key} className="flex min-h-8 cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4 shrink-0 accent-current focus-visible:outline-ring"
                checked={checked}
                onChange={() =>
                  change({
                    sources: checked
                      ? draft.sources.filter((item) => sourceKey(item) !== key)
                      : [...draft.sources, { kind: option.kind, id: option.id }],
                  })
                }
              />
              <span>
                {sourceLabels[option.kind]}：{option.label}
              </span>
            </label>
          );
        })}
      </fieldset>
      <StandingScheduleFields
        id={id}
        draft={draft}
        options={options}
        choices={choices}
        change={change}
      />
      <Field label="交付方式" id={`${id}-delivery`}>
        <select
          id={`${id}-delivery`}
          className={selectClass}
          value={draft.delivery}
          onChange={(event) =>
            change({ delivery: event.target.value as StandingDraft['delivery'] })
          }
        >
          <option value="conversation">{deliveryLabels.conversation}</option>
          <option value="brief">{deliveryLabels.brief}</option>
          <option value="wechat" disabled={!options.wechatAvailable}>
            {deliveryLabels.wechat}
            {options.wechatAvailable ? '' : '（当前不可用）'}
          </option>
        </select>
      </Field>
      <label className="flex min-h-8 items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 shrink-0 accent-current"
          checked={draft.deliverOnlyOnChange}
          onChange={(event) => change({ deliverOnlyOnChange: event.target.checked })}
        />
        仅有实质变化时交付（取消后，每次成功核对交付私人草稿）
      </label>
      <p className={muted}>
        模型目的地：{options.destination?.model_id ?? '当前不可用'}
        。只读使用所选来源，不使用额外工具。
      </p>
      {validation ? <p role="alert">{validation}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit">审阅委托</Button>
        <Button type="button" variant="clear" color="default" onClick={onCancel}>
          放弃草稿
        </Button>
      </div>
    </form>
  );
}
