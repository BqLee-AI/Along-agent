'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { authAccountProfileSchema, authAccountProfileUpdateSchema } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { prepareAvatar } from '@/shared/ui/avatar-image';
import { AvatarPicker } from '@/shared/ui/avatar-picker';
import { UserAvatar } from '@/shared/ui/workspace-icons';
import { submitAccountAction } from '../model/account-actions';

export function AccountProfileForm({
  displayName,
  avatar,
  timezone,
  csrfToken,
}: {
  displayName: string;
  avatar: string | null;
  timezone: string | null;
  csrfToken: string;
}) {
  const router = useRouter();
  const [saved, setSaved] = useState({ name: displayName, zone: timezone ?? '', avatar });
  const [draft, setDraft] = useState(saved);
  const [pending, setPending] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const name = draft.name.trim();
  const zone = draft.zone.trim();
  const changed = name !== saved.name || zone !== saved.zone || draft.avatar !== saved.avatar;

  async function chooseAvatar(file: File) {
    setPreparing(true);
    setMessage(null);
    try {
      const avatar = await prepareAvatar(file);
      setDraft((current) => ({ ...current, avatar }));
    } catch (error) {
      setMessage({
        text: error instanceof Error ? error.message : '无法读取这张图片。',
        error: true,
      });
    } finally {
      setPreparing(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || preparing || !changed) return;
    const input = authAccountProfileUpdateSchema.safeParse({
      ...(name !== saved.name ? { display_name: name } : {}),
      ...(zone !== saved.zone ? { timezone_id: zone || null } : {}),
      ...(draft.avatar !== saved.avatar ? { avatar: draft.avatar } : {}),
    });
    if (!input.success) {
      setMessage({ text: '请填写显示名称，时区最多 100 个字符。', error: true });
      return;
    }
    setPending(true);
    setMessage(null);
    const result = await submitAccountAction(
      'account/profile',
      input.data,
      csrfToken,
      authAccountProfileSchema,
    );
    setPending(false);
    if (result.kind === 'success') {
      const next = {
        name: result.data.display_name,
        zone: result.data.timezone_id ?? '',
        avatar: result.data.avatar === undefined ? saved.avatar : result.data.avatar,
      };
      setSaved(next);
      setDraft(next);
      setMessage({ text: '已保存', error: false });
      router.refresh();
    } else if (result.kind === 'failure') {
      setMessage({ text: result.message, error: true });
    }
  }

  return (
    <section id="profile-settings" className="along-settings-surface scroll-mt-4 p-4">
      <form onSubmit={submit} aria-busy={pending} className="space-y-4">
        <div className="space-y-2">
          <p className="type-label-md">头像</p>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <UserAvatar avatar={draft.avatar} className="size-11" />
            <AvatarPicker
              hasAvatar={Boolean(draft.avatar)}
              disabled={pending || preparing}
              onSelect={(file) => void chooseAvatar(file)}
              onRemove={() => {
                setDraft((current) => ({ ...current, avatar: null }));
                setMessage(null);
              }}
            />
          </div>
          <p className="type-body-sm text-muted-foreground">
            JPG、PNG 或 WebP，最多 8 MB。保存后显示在你的聊天消息旁。
          </p>
        </div>
        <div className="grid gap-4 @xl/workspace:grid-cols-2">
          <div className="min-w-0 space-y-2">
            <Label className="type-label-md" htmlFor="account-display-name">
              显示名称
            </Label>
            <Input
              id="account-display-name"
              autoComplete="name"
              required
              maxLength={128}
              disabled={pending}
              value={draft.name}
              onChange={(event) => {
                setDraft({ ...draft, name: event.target.value });
                setMessage(null);
              }}
            />
          </div>
          <div className="min-w-0 space-y-2">
            <Label className="type-label-md" htmlFor="account-timezone">
              默认时区
            </Label>
            <Input
              id="account-timezone"
              aria-describedby="account-timezone-help"
              autoComplete="off"
              spellCheck={false}
              placeholder="未设置"
              maxLength={100}
              disabled={pending}
              value={draft.zone}
              onChange={(event) => {
                setDraft({ ...draft, zone: event.target.value });
                setMessage(null);
              }}
            />
            <p id="account-timezone-help" className="type-body-sm text-muted-foreground">
              用于新提醒，例如 Asia/Shanghai 或北京时间。留空可清除。
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-separator pt-3">
          <Button type="submit" variant="solid" disabled={pending || preparing || !changed}>
            {pending ? '正在保存…' : '保存资料'}
          </Button>
          {message ? (
            <p
              role={message.error ? 'alert' : 'status'}
              className={
                message.error
                  ? 'along-feedback text-sm text-destructive'
                  : 'along-feedback text-sm text-muted-foreground'
              }
            >
              {message.text}
            </p>
          ) : null}
        </div>
      </form>
    </section>
  );
}
