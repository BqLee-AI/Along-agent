'use client';

import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { defineTheme, LumenProvider } from '@lorelum/lumen-ui/themes';
import { domAnimation, LazyMotion, MotionConfig } from 'motion/react';
import { THEME_COOKIE, type ThemeMode } from './theme-mode';

interface ThemeControl {
  mode: ThemeMode;
  toggle: (anchor: HTMLElement) => void;
}

const ThemeControlContext = createContext<ThemeControl | null>(null);

const alongTheme = defineTheme({
  materials: {
    clear: { transmission: 88, blur: 6, highlight: 37, edgeSoftness: 1.25 },
    balanced: {
      transmission: 28,
      blur: 12,
      highlight: 48,
      edgeSoftness: 1.75,
      shadow: 18,
      dark: { transmission: 22, highlight: 42 },
    },
    panel: {
      transmission: 24,
      blur: 28,
      highlight: 51,
      edgeSoftness: 2.5,
      dark: { transmission: 18, highlight: 45 },
    },
  },
});

export function useThemeMode(): ThemeControl {
  const value = useContext(ThemeControlContext);
  if (!value) throw new Error('useThemeMode 必须在 AppTheme 内使用');
  return value;
}

export function AppTheme({
  children,
  initialMode,
}: {
  children: ReactNode;
  initialMode: ThemeMode;
}) {
  const [mode, setMode] = useState(initialMode);
  const switching = useRef(false);
  const toggle = useCallback(
    async (anchor: HTMLElement) => {
      if (switching.current) return;
      const next: ThemeMode = mode === 'dark' ? 'light' : 'dark';
      const root = document.documentElement;
      const apply = () => {
        root.classList.toggle('dark', next === 'dark');
        document.cookie = `${THEME_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
        flushSync(() => setMode(next));
      };
      if (
        window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
        !Element.prototype.animate
      ) {
        apply();
        return;
      }

      const box = anchor.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      const radius = Math.hypot(
        Math.max(x, window.innerWidth - x),
        Math.max(y, window.innerHeight - y),
      );
      const cover = document.createElement('div');
      cover.className = 'along-theme-cover';
      cover.setAttribute('aria-hidden', 'true');
      const disc = document.createElement('div');
      Object.assign(disc.style, {
        left: `${x - radius}px`,
        top: `${y - radius}px`,
        width: `${radius * 2}px`,
        height: `${radius * 2}px`,
        background: next === 'dark' ? '#151517' : '#fafafb',
      });
      cover.append(disc);
      switching.current = true;
      document.body.append(cover);
      try {
        await disc.animate(
          { transform: ['scale(0)', 'scale(1)'] },
          {
            duration: next === 'dark' ? 560 : 480,
            easing:
              next === 'dark' ? 'cubic-bezier(0.65, 0, 0.35, 1)' : 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'forwards',
          },
        ).finished;
        root.classList.add('theme-switching');
        apply();
        const { promise, resolve } = Promise.withResolvers<void>();
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        await promise;
        root.classList.remove('theme-switching');
        await cover.animate(
          { opacity: [1, 0] },
          { duration: 420, easing: 'ease-out', fill: 'forwards' },
        ).finished;
      } finally {
        root.classList.remove('theme-switching');
        cover.remove();
        switching.current = false;
      }
    },
    [mode],
  );
  const control = useMemo(() => ({ mode, toggle }), [mode, toggle]);
  return (
    <ThemeControlContext value={control}>
      <LumenProvider
        theme={alongTheme}
        mode={mode}
        className="min-h-dvh bg-background text-foreground"
      >
        <LazyMotion features={domAnimation}>
          <MotionConfig reducedMotion="user">{children}</MotionConfig>
        </LazyMotion>
      </LumenProvider>
    </ThemeControlContext>
  );
}
