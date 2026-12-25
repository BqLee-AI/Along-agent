'use client';

import { useRef } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ImagePlus } from 'lucide-react';
import { avatarImageTypes } from '../media/avatar-image';

export function AvatarPicker({
  hasAvatar,
  disabled,
  onSelect,
  onRemove,
}: {
  hasAvatar: boolean;
  disabled?: boolean;
  onSelect: (file: File) => void;
  onRemove: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input
        ref={input}
        type="file"
        accept={avatarImageTypes}
        hidden
        disabled={disabled}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) onSelect(file);
        }}
      />
      <Button
        type="button"
        variant="glass"
        color="default"
        disabled={disabled}
        onClick={() => input.current?.click()}
      >
        <ImagePlus className="size-4" aria-hidden="true" />
        {hasAvatar ? '更换头像' : '选择头像'}
      </Button>
      {hasAvatar ? (
        <Button
          type="button"
          variant="clear"
          color="default"
          disabled={disabled}
          onClick={onRemove}
        >
          移除头像
        </Button>
      ) : null}
    </div>
  );
}
