'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

/** Copies the reply's original Markdown text; it never sends or changes anything. */
export function CopyReplyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const label = copied ? '已复制' : '复制回复';
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      data-testid="copy-reply"
      className="along-control inline-flex size-7.5 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted/85 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-lg:size-11"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1600);
        });
      }}
    >
      {copied ? (
        <Check className="along-feedback size-3.5" aria-hidden="true" />
      ) : (
        <Copy className="size-3.5" aria-hidden="true" />
      )}
    </button>
  );
}
