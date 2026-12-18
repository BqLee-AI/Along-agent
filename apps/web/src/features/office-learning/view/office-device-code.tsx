'use client';

import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { ErrorNotice } from '@/shared/ui/page';
import type { DeviceAttempt } from '../model/office-learning';

const minute = 60_000;

export function OfficeDeviceCode({
  attempt,
  deadline,
}: {
  attempt: DeviceAttempt;
  deadline: number;
}) {
  const [minutes, setMinutes] = useState(() => Math.ceil(attempt.remainingMs / minute));
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  useEffect(() => {
    let next: ReturnType<typeof setTimeout>;
    function update() {
      const remaining = Math.max(0, deadline - performance.now());
      const shown = Math.ceil(remaining / minute);
      setMinutes(shown);
      if (shown > 1) next = setTimeout(update, remaining - (shown - 1) * minute);
    }
    update();
    return () => clearTimeout(next);
  }, [deadline]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(attempt.userCode);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
  }

  return (
    <div className="space-y-3 rounded-2xl border border-separator bg-muted/20 p-4">
      {attempt.qrDataUrl ? (
        <div className="flex flex-col items-center gap-2.5 text-center">
          <div className="rounded-2xl border border-separator bg-white p-3 shadow-2xs">
            {/* Locally generated PNG data URL from our API; never fetched from a third party. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={attempt.qrDataUrl}
              alt="飞书本人授权二维码"
              width={184}
              height={184}
              className="block size-[184px]"
            />
          </div>
          <p className="text-xs font-medium text-foreground">
            打开飞书扫码确认，授权后将自动发现资料并开始生成记忆
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-center gap-2 type-body-sm">
        <p>
          验证码：<code className="select-all font-medium">{attempt.userCode}</code>
        </p>
        <Button type="button" size="sm" variant="glass" onClick={() => void copy()}>
          <Copy className="size-4" aria-hidden="true" /> 复制验证码
        </Button>
      </div>
      {copyState === 'copied' && (
        <p className="text-center type-body-sm" role="status">
          已复制验证码。
        </p>
      )}
      {copyState === 'error' && <ErrorNotice message="无法自动复制，请选中上方验证码手动复制。" />}
      <p className="text-center type-body-sm text-muted-foreground">
        有效期还剩约 <time dateTime={attempt.expiresAt}>{minutes} 分钟</time>。
        {attempt.qrDataUrl
          ? '也可以直接打开验证页输入验证码，授权完成后此处自动更新。'
          : '请在飞书输入验证码并确认授权，此处将自动更新。'}
      </p>
      <div className="flex justify-center">
        <Button
          render={<a href={attempt.verificationUrl} target="_blank" rel="noopener noreferrer" />}
          nativeButton={false}
          role="link"
          size="sm"
          variant="glass"
        >
          打开飞书验证页（新标签页）
        </Button>
      </div>
    </div>
  );
}
