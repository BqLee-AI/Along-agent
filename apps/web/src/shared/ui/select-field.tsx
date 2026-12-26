'use client';

import { Select } from '@lorelum/lumen-ui/components/select';

export interface SelectFieldOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/**
 * Shared opaque Lumen Select wrapper used across settings, capabilities, desktop,
 * and reminder screens so popover layering and trigger styling stay consistent.
 */
export function SelectField({
  items,
  value,
  onValueChange,
  placeholder,
  ariaLabel,
  id,
  disabled,
  variant = 'flat',
  triggerClassName = 'w-full',
  contentClassName = 'z-[60] border border-separator bg-popover! shadow-lg',
}: {
  items: readonly SelectFieldOption[];
  value: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  id?: string;
  disabled?: boolean;
  variant?: 'flat' | 'glass';
  triggerClassName?: string;
  contentClassName?: string;
}) {
  return (
    <Select
      items={items.map((item) => ({ value: item.value, label: item.label }))}
      value={value}
      disabled={disabled}
      onValueChange={(next) => onValueChange(next ?? '')}
    >
      <Select.Trigger id={id} aria-label={ariaLabel} variant={variant} className={triggerClassName}>
        <Select.Value placeholder={placeholder} />
      </Select.Trigger>
      <Select.Content className={contentClassName}>
        {items.map((item) => (
          <Select.Item key={item.value} value={item.value} disabled={item.disabled}>
            {item.label}
          </Select.Item>
        ))}
      </Select.Content>
    </Select>
  );
}
