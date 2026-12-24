import { Button } from '@lorelum/lumen-ui/components/button';
import { Checkbox } from '@lorelum/lumen-ui/components/checkbox';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import Link from '@/shell/view/workspace-link';
import { ErrorNotice } from '@/shared/ui/page';
import type { FoldChoice, StandingOptions } from '../model/standing-task';
import { sourceKey, type StandingDraft } from '../viewmodel/use-standing-task';
import {
  choiceLabel,
  controlFocus,
  Field,
  deliveryLabels,
  linkClass,
  muted,
  sourceLabels,
  StandingSelect,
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
  const unavailableBot = draft.botId && !options.bots.some((bot) => bot.id === draft.botId);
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
      <div className="grid min-w-0 gap-4 @lg:grid-cols-2">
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
          <StandingSelect
            id={`${id}-bot`}
            required
            value={draft.botId}
            onChange={(botId) => change({ botId })}
            items={[
              { value: '', label: '请选择 Bot' },
              ...(unavailableBot
                ? [
                    {
                      value: draft.botId,
                      label: `${botName ?? '原回复的 Bot'}（不可用）`,
                      disabled: true,
                    },
                  ]
                : []),
              ...options.bots.map((bot) => ({ value: bot.id, label: bot.name })),
            ]}
          />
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
        <legend className="type-label-md">允许使用的来源（1–12 项）</legend>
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
          const inputId = `${id}-source-${key}`;
          return (
            <label key={key} htmlFor={inputId} className={choiceLabel}>
              <Checkbox
                id={inputId}
                className={`shrink-0 ${controlFocus}`}
                checked={checked}
                onCheckedChange={(next) =>
                  change({
                    sources: next
                      ? [...draft.sources, { kind: option.kind, id: option.id }]
                      : draft.sources.filter((item) => sourceKey(item) !== key),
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
        <StandingSelect
          id={`${id}-delivery`}
          value={draft.delivery}
          onChange={(value) => change({ delivery: value as StandingDraft['delivery'] })}
          items={[
            { value: 'conversation', label: deliveryLabels.conversation },
            { value: 'brief', label: deliveryLabels.brief },
            {
              value: 'wechat',
              label: options.wechatAvailable
                ? deliveryLabels.wechat
                : `${deliveryLabels.wechat}（当前不可用）`,
              disabled: !options.wechatAvailable,
            },
          ]}
        />
      </Field>
      <label htmlFor={`${id}-on-change`} className={choiceLabel}>
        <Checkbox
          id={`${id}-on-change`}
          className={`shrink-0 ${controlFocus}`}
          checked={draft.deliverOnlyOnChange}
          onCheckedChange={(deliverOnlyOnChange) => change({ deliverOnlyOnChange })}
        />
        仅有实质变化时交付（取消后，每次成功核对交付私人草稿）
      </label>
      <fieldset className="min-w-0 space-y-2 rounded-lg border border-separator p-3">
        <legend className="type-label-md px-1">外部行动提案（默认关闭，仅建待批提案）</legend>
        <label htmlFor={`${id}-action-policy-enabled`} className={choiceLabel}>
          <Checkbox
            id={`${id}-action-policy-enabled`}
            className={`shrink-0 ${controlFocus}`}
            checked={Boolean(draft.actionProposalPolicy?.enabled)}
            onCheckedChange={(enabled) =>
              change({
                actionProposalPolicy: enabled
                  ? {
                      enabled: true,
                      allowedActions: draft.actionProposalPolicy?.allowedActions ?? [],
                      ...(draft.actionProposalPolicy?.emailWriteConnectionId
                        ? {
                            emailWriteConnectionId:
                              draft.actionProposalPolicy.emailWriteConnectionId,
                          }
                        : {}),
                      ...(draft.actionProposalPolicy?.emailWriteGrantRevision
                        ? {
                            emailWriteGrantRevision:
                              draft.actionProposalPolicy.emailWriteGrantRevision,
                          }
                        : {}),
                      ...(draft.actionProposalPolicy?.calendarWriteConnectionId
                        ? {
                            calendarWriteConnectionId:
                              draft.actionProposalPolicy.calendarWriteConnectionId,
                          }
                        : {}),
                      ...(draft.actionProposalPolicy?.calendarWriteGrantRevision
                        ? {
                            calendarWriteGrantRevision:
                              draft.actionProposalPolicy.calendarWriteGrantRevision,
                          }
                        : {}),
                    }
                  : { enabled: false, allowedActions: [] },
              })
            }
          />
          允许此常事提交外部行动待批提案（不自动发送或写入，仍需本人逐项确认）
        </label>
        {draft.actionProposalPolicy?.enabled ? (
          <div className="space-y-2 pl-6 text-sm">
            <label htmlFor={`${id}-action-email`} className={choiceLabel}>
              <Checkbox
                id={`${id}-action-email`}
                className={`shrink-0 ${controlFocus}`}
                checked={draft.actionProposalPolicy.allowedActions.includes('email_send')}
                disabled={!options.writeGrants?.emailSend.length}
                onCheckedChange={(checked) => {
                  const prev = draft.actionProposalPolicy!;
                  const nextActions = checked
                    ? [...new Set([...prev.allowedActions, 'email_send' as const])]
                    : prev.allowedActions.filter((a) => a !== 'email_send');
                  const first = options.writeGrants?.emailSend[0];
                  const nextPolicy = {
                    enabled: true,
                    allowedActions: nextActions,
                    ...(checked && first
                      ? {
                          emailWriteConnectionId: prev.emailWriteConnectionId ?? first.connectionId,
                          emailWriteGrantRevision:
                            prev.emailWriteGrantRevision ?? first.grantRevision,
                        }
                      : {}),
                    ...(prev.calendarWriteConnectionId && prev.calendarWriteGrantRevision
                      ? {
                          calendarWriteConnectionId: prev.calendarWriteConnectionId,
                          calendarWriteGrantRevision: prev.calendarWriteGrantRevision,
                        }
                      : {}),
                  };
                  change({ actionProposalPolicy: nextPolicy });
                }}
              />
              <span>
                发送邮件提案
                {options.writeGrants?.emailSend.length
                  ? `（${
                      options.writeGrants.emailSend.find(
                        (g) =>
                          g.connectionId === draft.actionProposalPolicy?.emailWriteConnectionId,
                      )?.senderAddress ?? options.writeGrants.emailSend[0]!.senderAddress
                    }）`
                  : '（未连接 SMTP 发信授权）'}
              </span>
            </label>
            {draft.actionProposalPolicy.allowedActions.includes('email_send') &&
            (options.writeGrants?.emailSend.length ?? 0) > 1 ? (
              <div className="pl-6">
                <StandingSelect
                  id={`${id}-action-email-grant`}
                  value={draft.actionProposalPolicy.emailWriteConnectionId ?? ''}
                  onChange={(connectionId) => {
                    const grant = options.writeGrants?.emailSend.find(
                      (g) => g.connectionId === connectionId,
                    );
                    if (!grant || !draft.actionProposalPolicy) return;
                    change({
                      actionProposalPolicy: {
                        ...draft.actionProposalPolicy,
                        emailWriteConnectionId: grant.connectionId,
                        emailWriteGrantRevision: grant.grantRevision,
                      },
                    });
                  }}
                  items={options.writeGrants!.emailSend.map((g) => ({
                    value: g.connectionId,
                    label: g.senderAddress,
                  }))}
                />
              </div>
            ) : null}
            <label htmlFor={`${id}-action-calendar`} className={choiceLabel}>
              <Checkbox
                id={`${id}-action-calendar`}
                className={`shrink-0 ${controlFocus}`}
                checked={draft.actionProposalPolicy.allowedActions.includes(
                  'feishu_calendar_upsert',
                )}
                disabled={!options.writeGrants?.calendarWrite}
                onCheckedChange={(checked) => {
                  const prev = draft.actionProposalPolicy!;
                  const nextActions = checked
                    ? [...new Set([...prev.allowedActions, 'feishu_calendar_upsert' as const])]
                    : prev.allowedActions.filter((a) => a !== 'feishu_calendar_upsert');
                  const grant = options.writeGrants?.calendarWrite;
                  const nextPolicy = {
                    enabled: true,
                    allowedActions: nextActions,
                    ...(prev.emailWriteConnectionId && prev.emailWriteGrantRevision
                      ? {
                          emailWriteConnectionId: prev.emailWriteConnectionId,
                          emailWriteGrantRevision: prev.emailWriteGrantRevision,
                        }
                      : {}),
                    ...(checked && grant
                      ? {
                          calendarWriteConnectionId: grant.connectionId,
                          calendarWriteGrantRevision: grant.grantRevision,
                        }
                      : {}),
                  };
                  change({ actionProposalPolicy: nextPolicy });
                }}
              />
              <span>
                飞书日程新建提案（仅新建、无参与人、不发邀请）
                {options.writeGrants?.calendarWrite ? '' : '（未连接飞书日历写授权）'}
              </span>
            </label>
            <p className={muted}>
              暂不开放飞书文档写入提案：上游接口尚未提供严格版本相等前置条件。
            </p>
          </div>
        ) : null}
      </fieldset>
      <p className={muted}>
        {options.destination ? (
          <>模型目的地：{options.destination.model_id}。只读使用所选来源，不使用额外工具。</>
        ) : (
          <>
            暂无可用模型。
            <Link href="/models" className={linkClass}>
              前往模型设置
            </Link>
          </>
        )}
      </p>
      {validation ? <ErrorNotice message={validation} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit">审阅委托</Button>
        <Button type="button" variant="clear" color="default" onClick={onCancel}>
          放弃草稿
        </Button>
      </div>
    </form>
  );
}
