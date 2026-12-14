import { Mail } from 'lucide-react';
import type { EmailProviderPresetId } from '../model/email-connector';

export function EmailProviderIcon({
  presetId,
  size = 'md',
}: {
  presetId: EmailProviderPresetId;
  size?: 'sm' | 'md' | 'lg';
}) {
  const frame =
    size === 'lg'
      ? 'size-14 rounded-2xl'
      : size === 'sm'
        ? 'size-9 rounded-xl'
        : 'size-11 rounded-xl';

  if (presetId === 'qq') {
    return (
      <span
        aria-hidden="true"
        className={`grid shrink-0 place-items-center bg-gradient-to-br from-[#ffd447] via-[#f7b519] to-[#ef8e13] text-white shadow-xs ${frame}`}
      >
        <svg viewBox="0 0 32 32" className={size === 'lg' ? 'size-8' : 'size-6'} fill="none">
          <rect
            x="4.5"
            y="7.5"
            width="23"
            height="17"
            rx="3.5"
            stroke="currentColor"
            strokeWidth="2.4"
          />
          <path
            d="M6.5 9.5L16 17.2L25.5 9.5"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }

  if (presetId === '163') {
    return (
      <span
        aria-hidden="true"
        className={`grid shrink-0 place-items-center bg-gradient-to-br from-[#ef3b2d] to-[#c91c1c] text-white shadow-xs ${frame}`}
      >
        <svg viewBox="0 0 32 32" className={size === 'lg' ? 'size-8' : 'size-6'} fill="none">
          <rect
            x="4.5"
            y="7.5"
            width="23"
            height="17"
            rx="3.5"
            stroke="currentColor"
            strokeWidth="2.4"
          />
          <path
            d="M7 10.5L16 17.5L25 10.5"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="24" cy="22" r="2.2" fill="currentColor" />
        </svg>
      </span>
    );
  }

  if (presetId === 'gmail') {
    return (
      <span
        aria-hidden="true"
        className={`grid shrink-0 place-items-center border border-separator bg-white shadow-xs ${frame}`}
      >
        <svg viewBox="0 0 32 32" className={size === 'lg' ? 'size-8' : 'size-6'} fill="none">
          <path
            d="M6 23V11.2L16 18.2L26 11.2V23"
            stroke="#EA4335"
            strokeWidth="2.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M6 23V14.2L11 17.8V23H6Z" fill="#4285F4" />
          <path d="M26 23V14.2L21 17.8V23H26Z" fill="#34A853" />
          <path
            d="M6 11.2C6 9.8 7.6 9 8.7 9.8L16 15.2L23.3 9.8C24.4 9 26 9.8 26 11.2V14.2L16 21.4L6 14.2V11.2Z"
            fill="#EA4335"
          />
        </svg>
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`grid shrink-0 place-items-center border border-separator bg-muted text-foreground ${frame}`}
    >
      <Mail className={size === 'lg' ? 'size-7' : 'size-5'} strokeWidth={1.9} />
    </span>
  );
}
