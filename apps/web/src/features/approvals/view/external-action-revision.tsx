'use client';

import { useEffect, useRef, useState } from 'react';
import type { ExternalAction } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';

function Field({
  id,
  label,
  value,
  change,
  multiline = false,
}: {
  id: string;
  label: string;
  value: string;
  change: (value: string) => void;
  multiline?: boolean;
}) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      {multiline ? (
        <Textarea
          id={id}
          variant="glass"
          rows={5}
          value={value}
          onChange={(event) => change(event.target.value)}
        />
      ) : (
        <Input
          id={id}
          variant="glass"
          value={value}
          onChange={(event) => change(event.target.value)}
        />
      )}
    </div>
  );
}

function ListField({
  id,
  label,
  value,
  change,
}: {
  id: string;
  label: string;
  value: string[];
  change: (value: string[]) => void;
}) {
  const [text, setText] = useState(value.join('\n'));
  return (
    <Field
      id={id}
      label={`${label}（每行一项）`}
      multiline
      value={text}
      change={(next) => {
        setText(next);
        change(next.split('\n').filter((line) => line.length > 0));
      }}
    />
  );
}

export function ExternalActionRevision({
  action,
  submit,
  cancel,
}: {
  action: ExternalAction;
  submit: (replacement: ExternalAction) => void;
  cancel: () => void;
}) {
  const [draft, setDraft] = useState(action);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <form
      className="space-y-5 border-t border-border pt-6"
      aria-labelledby="revision-heading"
      onSubmit={(event) => {
        event.preventDefault();
        submit(draft);
      }}
    >
      <h2 id="revision-heading" ref={title} tabIndex={-1} className="type-title-sm">
        修改待批方案
      </h2>
      <p className="text-muted-foreground">
        只编辑此次动作的可修改字段。提交修改会保留原批准并生成新的待批项；不会授权或执行此次动作。
      </p>
      {draft.kind === 'email_send' ? (
        <>
          <p className="whitespace-pre-wrap">发件身份（保持不变）：{draft.sender}</p>
          <ListField
            id="revision-envelope"
            label="信封实际收件人"
            value={draft.envelope_recipients}
            change={(envelope_recipients) => setDraft({ ...draft, envelope_recipients })}
          />
          <ListField
            id="revision-to"
            label="To"
            value={draft.to}
            change={(to) => setDraft({ ...draft, to })}
          />
          <ListField
            id="revision-cc"
            label="Cc"
            value={draft.cc}
            change={(cc) => setDraft({ ...draft, cc })}
          />
          <ListField
            id="revision-bcc"
            label="Bcc"
            value={draft.bcc}
            change={(bcc) => setDraft({ ...draft, bcc })}
          />
          <Field
            id="revision-subject"
            label="主题"
            value={draft.subject}
            change={(subject) => setDraft({ ...draft, subject })}
          />
          <Field
            id="revision-body"
            label="正文"
            value={draft.body}
            change={(body) => setDraft({ ...draft, body })}
            multiline
          />
        </>
      ) : draft.kind === 'feishu_calendar_upsert' ? (
        <>
          <p className="whitespace-pre-wrap">
            {draft.mode === 'create' ? '新建' : '更新'}日程 · 日历：{draft.calendar_id}
            {draft.event_id && ` · 事件：${draft.event_id}`}
          </p>
          <p className="whitespace-pre-wrap">
            冻结时间（保持不变）：{draft.start.display} — {draft.end.display}；邀请影响：
            {draft.invitation_effect}
          </p>
          <Field
            id="revision-title"
            label="日程标题"
            value={draft.title}
            change={(title) => setDraft({ ...draft, title })}
          />
          <Field
            id="revision-description"
            label="日程描述"
            value={draft.description}
            change={(description) => setDraft({ ...draft, description })}
            multiline
          />
          <ListField
            id="revision-participants"
            label="参与人"
            value={draft.participants}
            change={(participants) => setDraft({ ...draft, participants })}
          />
        </>
      ) : (
        <>
          <p className="whitespace-pre-wrap">
            目标文档：{draft.document_id} · 位置：{draft.position} · 基线版本：{draft.base_version}
          </p>
          <p className="whitespace-pre-wrap">可见影响（保持不变）：{draft.visibility_effect}</p>
          <section className="space-y-2">
            <h3 className="font-medium">变更前内容（保持不变）</h3>
            <pre className="whitespace-pre-wrap font-mono [overflow-wrap:anywhere]">
              {draft.before}
            </pre>
          </section>
          <Field
            id="revision-after"
            label="变更后内容"
            value={draft.after}
            change={(after) => setDraft({ ...draft, after })}
            multiline
          />
        </>
      )}
      <div className="flex flex-wrap gap-3">
        <Button type="submit">生成新的待批项</Button>
        <Button type="button" variant="clear" color="default" onClick={cancel}>
          取消修改
        </Button>
      </div>
    </form>
  );
}
