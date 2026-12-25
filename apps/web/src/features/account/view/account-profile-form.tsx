'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Check, Copy, Globe, LoaderCircle, UserRound } from 'lucide-react';
import { authAccountProfileSchema, authAccountProfileUpdateSchema } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { Label } from '@lorelum/lumen-ui/components/label';
import { prepareAvatar } from '@/shared/media/avatar-image';
import { AvatarPicker } from '@/shared/ui/avatar-picker';
import { UserAvatar } from '@/shared/ui/workspace-icons';
import { submitAccountAction } from '../model/account-actions';

export function AccountProfileForm({
  displayName,
  avatar,
  timezone,
  csrfToken,
  userId,
}: {
  displayName: string;
  avatar: string | null;
  timezone: string | null;
  csrfToken: string;
  userId?: string;
}) {
  const router = useRouter();
  const [saved, setSaved] = useState({ name: displayName, zone: timezone ?? '', avatar });
  const [draft, setDraft] = useState(saved);
  const [pending, setPending] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const name = draft.name.trim();
  const zone = draft.zone.trim();
  const changed = name !== saved.name || zone !== saved.zone || draft.avatar !== saved.avatar;

  async function chooseAvatar(file: File) {
    setPreparing(true);
    setMessage(null);
    try {
      const nextAvatar = await prepareAvatar(file);
      setDraft((current) => ({ ...current, avatar: nextAvatar }));
    } catch (error) {
      setMessage({
        text: error instanceof Error ? error.message : '无法读取这张图片。',
        error: true,
      });
    } finally {
      setPreparing(false);
    }
  }

  async function copyUserId() {
    if (!userId || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(userId);
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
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
      setMessage({ text: '资料已保存', error: false });
      router.refresh();
    } else if (result.kind === 'failure') {
      setMessage({ text: result.message, error: true });
    }
  }

  const initial = (draft.name.trim() || displayName || 'A').slice(0, 1).toUpperCase();

  return (
    <section id="profile-settings" className="min-w-0 scroll-mt-4">
      <form onSubmit={submit} aria-busy={pending} className="space-y-5">
        {/* Avatar showcase strip */}
        <div className="flex flex-wrap items-center gap-4 rounded-2xl border border-separator/80 bg-muted/45 p-4">
          {draft.avatar ? (
            <UserAvatar
              avatar={draft.avatar}
              className="size-16 rounded-full! ring-2 ring-surface shadow-xs"
            />
          ) : (
            <span
              className="grid size-16 shrink-0 place-items-center rounded-full bg-brand text-xl font-semibold text-primary-foreground ring-2 ring-surface shadow-xs"
              aria-hidden="true"
            >
              {initial}
            </span>
          )}
          <div className="min-w-0 flex-1 space-y-2">
            <div>
              <p className="type-title-sm text-foreground">个人头像</p>
              <p className="text-xs leading-5 text-muted-foreground">
                支持 JPG、PNG 或 WebP，不超过 8 MB
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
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
          </div>
        </div>

        {/* Core profile fields */}
        <div className="space-y-4 rounded-2xl border border-separator/80 bg-muted/20 p-5">
          <div className="min-w-0 space-y-1.5">
            <Label className="type-label-md text-foreground" htmlFor="account-display-name">
              显示名称
            </Label>
            <div className="relative">
              <UserRound
                className="pointer-events-none absolute start-3.5 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                id="account-display-name"
                autoComplete="name"
                placeholder="输入显示名称"
                required
                maxLength={128}
                disabled={pending}
                variant="flat"
                className="ps-10"
                value={draft.name}
                onChange={(event) => {
                  setDraft({ ...draft, name: event.target.value });
                  setMessage(null);
                }}
              />
            </div>
          </div>

          <div className="min-w-0 space-y-1.5">
            <Label className="type-label-md text-foreground" htmlFor="account-timezone">
              默认时区
            </Label>
            <div className="relative">
              <Globe
                className="pointer-events-none absolute start-3.5 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                id="account-timezone"
                aria-describedby="account-timezone-help"
                autoComplete="off"
                spellCheck={false}
                placeholder="例如 Asia/Shanghai"
                maxLength={100}
                disabled={pending}
                variant="flat"
                className="ps-10"
                value={draft.zone}
                onChange={(event) => {
                  setDraft({ ...draft, zone: event.target.value });
                  setMessage(null);
                }}
              />
            </div>
            <p id="account-timezone-help" className="text-xs leading-5 text-muted-foreground">
              新建提醒时默认采用此时区，留空可清除。
            </p>
          </div>
        </div>

        {userId ? (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-separator/70 bg-muted/35 px-3.5 py-2.5">
            <div className="min-w-0">
              <p className="text-[11px] font-medium text-muted-foreground">账户编号</p>
              <p className="truncate font-mono text-xs text-secondary-foreground select-text">
                {userId}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void copyUserId()}
              className="along-control inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              aria-label="复制账户编号"
              title="复制账户编号"
            >
              {copiedId ? (
                <Check className="size-3.5 text-brand-ink" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
            </button>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-separator/80 pt-4">
          <div className="min-w-0 flex-1">
            {message ? (
              <p
                role={message.error ? 'alert' : 'status'}
                className={
                  message.error
                    ? 'along-feedback text-xs font-medium text-destructive'
                    : 'along-feedback inline-flex items-center gap-1.5 text-xs font-medium text-brand-ink'
                }
              >
                {!message.error ? <Check className="size-3.5" aria-hidden="true" /> : null}
                {message.text}
              </p>
            ) : null}
          </div>
          <Button
            type="submit"
            variant="solid"
            color="primary"
            className="along-account-cta rounded-full px-5"
            disabled={pending || preparing || !changed}
          >
            {pending ? <LoaderCircle className="along-spinner size-4" aria-hidden="true" /> : null}
            {pending ? '正在保存…' : '保存更改'}
          </Button>
        </div>
      </form>
    </section>
  );
}
