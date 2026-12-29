'use client';

import { useEffect, useRef, useState, type ComponentPropsWithoutRef, type RefObject } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Input } from '@lorelum/lumen-ui/components/input';

export interface SecretInputProps extends Omit<
  ComponentPropsWithoutRef<typeof Input>,
  'type' | 'value' | 'onChange'
> {
  value: string;
  onValueChange: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  clearOnPageHide?: boolean;
  onPageHideClear?: () => void;
  showLabel?: string;
  hideLabel?: string;
  toggleClassName?: string;
}

/**
 * Write-only secret/password input with show/hide toggle and optional `pagehide` wipe.
 */
export function SecretInput({
  value,
  onValueChange,
  inputRef,
  clearOnPageHide = false,
  onPageHideClear,
  showLabel = '显示密码',
  hideLabel = '隐藏密码',
  className,
  toggleClassName,
  disabled,
  ...rest
}: SecretInputProps) {
  const internalRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? internalRef;
  const [visible, setVisible] = useState(false);
  const clearRef = useRef(onPageHideClear);
  clearRef.current = onPageHideClear;
  const changeRef = useRef(onValueChange);
  changeRef.current = onValueChange;

  useEffect(() => {
    if (!clearOnPageHide) return;
    function handlePageHide() {
      if (ref.current) ref.current.value = '';
      setVisible(false);
      changeRef.current('');
      clearRef.current?.();
    }
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, [clearOnPageHide, ref]);

  return (
    <div className="relative">
      <Input
        ref={ref}
        type={visible ? 'text' : 'password'}
        value={value}
        disabled={disabled}
        onChange={(event) => onValueChange(event.target.value)}
        className={`pr-10 ${className ?? ''}`.trim()}
        {...rest}
      />
      <button
        type="button"
        aria-label={visible ? hideLabel : showLabel}
        aria-pressed={visible}
        disabled={disabled}
        onClick={() => setVisible((prev) => !prev)}
        className={
          toggleClassName ??
          'along-control absolute inset-y-0 right-0 grid w-10 place-items-center text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40'
        }
      >
        {visible ? (
          <EyeOff className="size-4" aria-hidden="true" />
        ) : (
          <Eye className="size-4" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
