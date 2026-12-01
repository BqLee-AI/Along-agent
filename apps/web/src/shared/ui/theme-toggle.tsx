'use client';

import { Moon, Sun } from 'lucide-react';
import { headerIconClass } from './header-icon';
import { useThemeMode } from './app-theme';

export function ThemeToggle({ className }: { className?: string }) {
  const { mode, toggle } = useThemeMode();
  const label = mode === 'dark' ? '切换到浅色模式' : '切换到深色模式';
  return (
    <button
      type="button"
      className={`${headerIconClass} ${className ?? ''}`}
      aria-label={label}
      title={label}
      onClick={(event) => void toggle(event.currentTarget)}
    >
      <span className="along-theme-icon" aria-hidden="true">
        <Sun className="size-4" data-visible={mode === 'dark'} />
        <Moon className="size-4" data-visible={mode === 'light'} />
      </span>
    </button>
  );
}
