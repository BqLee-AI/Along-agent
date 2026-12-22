'use client';

import { useId, useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import { LockKeyhole, Zap } from 'lucide-react';
import {
  accountCategories,
  disclosureDescriptions,
  disclosureLabels,
  type AccountMemoryDetail,
  type AccountMemoryDisclosureScope,
  type AccountMemoryDraft,
  type AccountMemoryFields,
} from '../model/account-memory';

const disclosureChoices = [
  { value: 'private_readonly', icon: LockKeyhole },
  { value: 'work_preference', icon: Zap },
] as const;

export function DisclosureBadge({
  disclosureScope,
}: {
  disclosureScope: AccountMemoryDisclosureScope;
}) {
  const work = disclosureScope === 'work_preference';
  const Icon = work ? Zap : LockKeyhole;
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-(--along-selection) px-2 py-0.5 text-xs font-medium text-brand-ink">
      <Icon className="size-3" aria-hidden="true" />
      {work ? '可用于工具' : '仅聊天参考'}
    </span>
  );
}

const categories = Object.entries(accountCategories).map(([value, label]) => ({
  value: value as AccountMemoryFields['category'],
  label,
}));
const blank: AccountMemoryFields = { category: 'preference', title: '', summary: '', scope: '' };

export function AccountMemoryFieldsForm({
  initial,
  revision,
  busy,
  onSave,
}: {
  initial?: AccountMemoryFields;
  revision?: AccountMemoryDetail['revisions'][number];
  busy: boolean;
  onSave(fields: AccountMemoryDraft): void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(initial ?? blank);
  const [choice, setChoice] = useState(revision?.disclosureScope ?? 'private_readonly');
  // Mixed evidence is private too. Enforce it on submit, not just on the disabled choice.
  const officeEvidence = revision?.evidence.some((source) => source.kind === 'office');
  const disclosureScope = officeEvidence ? 'private_readonly' : choice;
  const blocked = busy || !draft.title.trim() || !draft.summary.trim();
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked)
          onSave({
            category: draft.category,
            title: draft.title.trim(),
            summary: draft.summary.trim(),
            scope: draft.scope.trim(),
            disclosureScope,
          });
      }}
    >
      <fieldset disabled={busy} className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div className="grid min-w-0 gap-2">
          <Label htmlFor={`${id}-title`}>主题</Label>
          <Input
            id={`${id}-title`}
            value={draft.title}
            required
            maxLength={120}
            onChange={(event) => setDraft({ ...draft, title: event.target.value })}
          />
        </div>
        <div className="grid min-w-0 gap-2">
          <Label htmlFor={`${id}-category`}>类别</Label>
          <Select
            items={categories}
            value={draft.category}
            disabled={busy}
            onValueChange={(category) => category && setDraft({ ...draft, category })}
          >
            <Select.Trigger id={`${id}-category`} className="w-full">
              <Select.Value />
            </Select.Trigger>
            <Select.Content className="!bg-popover">
              {categories.map(({ value, label }) => (
                <Select.Item key={value} value={value}>
                  {label}
                </Select.Item>
              ))}
            </Select.Content>
          </Select>
        </div>
        <div className="grid gap-2 sm:col-span-2">
          <Label htmlFor={`${id}-summary`}>认识摘要</Label>
          <Textarea
            id={`${id}-summary`}
            className="w-full"
            value={draft.summary}
            required
            maxLength={700}
            rows={3}
            onChange={(event) => setDraft({ ...draft, summary: event.target.value })}
          />
        </div>
        <div className="grid gap-2 sm:col-span-2">
          <Label htmlFor={`${id}-scope`}>适用范围（选填）</Label>
          <Input
            id={`${id}-scope`}
            value={draft.scope}
            maxLength={160}
            onChange={(event) => setDraft({ ...draft, scope: event.target.value })}
          />
        </div>
      </fieldset>
      <fieldset disabled={busy} className="min-w-0 space-y-2">
        <legend className="type-label-sm text-foreground">使用范围</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {disclosureChoices.map(({ value, icon: Icon }) => (
            <label
              key={value}
              className="along-control flex cursor-pointer items-start gap-2 rounded-2xl border border-separator bg-surface p-3 has-checked:border-brand/60 has-checked:bg-(--along-selection)/55 has-focus-visible:outline-2 has-focus-visible:outline-ring has-disabled:cursor-not-allowed has-disabled:opacity-60"
            >
              <input
                type="radio"
                name={`${id}-disclosure`}
                className="mt-0.5 shrink-0 accent-brand"
                value={value}
                checked={disclosureScope === value}
                disabled={value === 'work_preference' && officeEvidence}
                onChange={() => setChoice(value)}
              />
              <span className="min-w-0">
                <span className="type-label-sm flex items-center gap-1 text-foreground">
                  <Icon className="size-3.5 shrink-0 text-brand-ink" aria-hidden="true" />
                  {disclosureLabels[value]}
                </span>
                <span className="mt-1 block text-xs leading-5 text-muted-foreground">
                  {disclosureDescriptions[value]}
                </span>
              </span>
            </label>
          ))}
        </div>
        {officeEvidence ? (
          <p
            role="status"
            className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs leading-5 text-amber-800 dark:text-amber-200"
          >
            这条记忆来自飞书或其他办公文档，为防止工作资料外泄，只能设为「仅聊天参考」。
          </p>
        ) : null}
      </fieldset>
      <Button type="submit" disabled={blocked}>
        {busy ? '正在保存…' : '保存记忆'}
      </Button>
    </form>
  );
}
