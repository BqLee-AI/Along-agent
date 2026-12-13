'use client';

import { useId, useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { Select } from '@lorelum/lumen-ui/components/select';
import { Textarea } from '@lorelum/lumen-ui/components/textarea';
import { accountCategories, type AccountMemoryFields } from '../model/account-memory';

const categories = Object.entries(accountCategories).map(([value, label]) => ({
  value: value as AccountMemoryFields['category'],
  label,
}));
const blank: AccountMemoryFields = { category: 'preference', title: '', summary: '', scope: '' };

export function AccountMemoryFieldsForm({
  initial,
  busy,
  onSave,
}: {
  initial?: AccountMemoryFields;
  busy: boolean;
  onSave(fields: AccountMemoryFields): void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(initial ?? blank);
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
      <Button type="submit" disabled={blocked}>
        {busy ? '正在保存…' : '保存共享记忆'}
      </Button>
    </form>
  );
}
