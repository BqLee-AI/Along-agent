'use client';

import Image from 'next/image';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { LoaderCircle, ScanLine } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Card } from '@lorelum/lumen-ui/components/card';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { ErrorNotice, PageHeading } from '@/shared/ui/page';
import {
  pairWechat,
  pollWechat,
  readNewsCsrf,
  readWechat,
  testWechat,
  unbindWechat,
  type WechatPair,
  type WechatPoll,
  type WechatTestStatus,
} from '@/features/news/model/news-api';

type Pairing = WechatPair & { csrf: string };
type PairStatus = Exclude<WechatPoll['status'], 'bound'>;

const pairLabels: Record<PairStatus, string> = {
  waiting: '请用微信扫描二维码。',
  scanned: '已扫码，请在微信中确认绑定。',
  pin_required: '请输入微信中显示的验证码。',
  activation_required: '请在刚连接的微信助手会话里发送一次「绑定」。',
  expired: '此二维码已过期，请重新获取。',
};
const testLabels: Record<WechatTestStatus, string> = {
  accepted: '微信已受理测试消息，请在微信中查看。',
  failed: '微信未受理测试消息。',
  unknown: '无法确认微信是否受理，请先在微信中查看。',
};
const failureMessage = (failure: unknown) =>
  failure instanceof Error ? failure.message : '操作失败，请重新读取连接状态。';

export function WechatConnectionScreen() {
  const [bindingId, setBindingId] = useState<string | null>();
  const [revision, setRevision] = useState(0);
  const [scanOpen, setScanOpen] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [pairStatus, setPairStatus] = useState<PairStatus>('waiting');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    void readWechat(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setBindingId(value.binding_id);
      },
      (failure) => {
        if (!controller.signal.aborted) setError(failureMessage(failure));
      },
    );
    return () => controller.abort();
  }, [revision]);

  const applyPoll = useCallback((result: WechatPoll) => {
    if (result.status === 'bound') {
      if (result.binding_id) setBindingId(result.binding_id);
      else {
        setBindingId(undefined);
        setRevision((value) => value + 1);
      }
      setScanOpen(false);
      setPairing(null);
      setPin('');
      setMessage('微信已绑定。');
    } else {
      setPairStatus(result.status);
    }
  }, []);

  const polling = Boolean(
    scanOpen && pairing && !pollError && pairStatus !== 'expired' && pairStatus !== 'pin_required',
  );
  useEffect(() => {
    if (!pairing || !polling) return;
    const { pair_id, csrf } = pairing;
    const controller = new AbortController();
    let timer = window.setTimeout(tick, 2000);
    async function tick() {
      try {
        const result = await pollWechat(pair_id, csrf, controller.signal);
        if (controller.signal.aborted) return;
        applyPoll(result);
        if (
          result.status !== 'bound' &&
          result.status !== 'expired' &&
          result.status !== 'pin_required'
        ) {
          timer = window.setTimeout(tick, 2000);
        }
      } catch (failure) {
        if (!controller.signal.aborted) setPollError(failureMessage(failure));
      }
    }
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [applyPoll, pairing, polling]);

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await action(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failureMessage(failure));
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  function startPairing() {
    void perform(async (signal) => {
      const csrf = await readNewsCsrf(signal);
      const result = await pairWechat(csrf, signal);
      if (signal.aborted) return;
      setPollError('');
      setPin('');
      setPairStatus('waiting');
      setPairing({ ...result, csrf });
    });
  }

  function changeScanOpen(open: boolean) {
    setScanOpen(open);
    if (open) {
      startPairing();
      return;
    }
    request.current?.abort();
    request.current = null;
    setBusy(false);
    setPairing(null);
    setPin('');
    setPollError('');
    setError('');
    setRevision((value) => value + 1);
  }

  function submitPin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pairing) return;
    void perform(async (signal) => {
      const result = await pollWechat(pairing.pair_id, pairing.csrf, signal, pin);
      if (signal.aborted) return;
      setPin('');
      applyPoll(result);
      if (result.status === 'pin_required') setError('验证码未通过验证，请检查后重试。');
    });
  }

  function sendTest() {
    void perform(async (signal) => {
      const { status } = await testWechat(await readNewsCsrf(signal), signal);
      if (!signal.aborted) setMessage(testLabels[status]);
    });
  }

  function unbind() {
    void perform(async (signal) => {
      const result = await unbindWechat(await readNewsCsrf(signal), signal);
      if (signal.aborted) return;
      setBindingId(result.binding_id);
      setConfirmUnbind(false);
      setMessage('微信已解绑。');
    });
  }

  function readStatusAgain() {
    setBindingId(undefined);
    setError('');
    setRevision((value) => value + 1);
  }

  return (
    <div className="w-full min-w-0">
      <PageHeading title="聊天工具" />
      <Dialog open={scanOpen} onOpenChange={changeScanOpen}>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),13rem))] gap-3">
          <Card
            variant="soft"
            className="flex-row items-center justify-between gap-3 rounded-2xl p-3"
          >
            <div className="flex min-w-0 items-center gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand">
                {/* WeChat mark from Simple Icons. */}
                <svg viewBox="0 0 24 24" fill="currentColor" className="size-5" aria-hidden="true">
                  <path d="M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213 0 .163.13.295.29.295a.326.326 0 0 0 .167-.054l1.903-1.114a.864.864 0 0 1 .717-.098 10.16 10.16 0 0 0 2.837.403c.276 0 .543-.027.811-.05-.857-2.578.157-4.972 1.932-6.446 1.703-1.415 3.882-1.98 5.853-1.838-.576-3.583-4.196-6.348-8.596-6.348zM5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178 1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18zm5.34 2.867c-1.797-.052-3.746.512-5.28 1.786-1.72 1.428-2.687 3.72-1.78 6.22.942 2.453 3.666 4.229 6.884 4.229.826 0 1.622-.12 2.361-.336a.722.722 0 0 1 .598.082l1.584.926a.272.272 0 0 0 .14.047c.134 0 .24-.111.24-.247 0-.06-.023-.12-.038-.177l-.327-1.233a.582.582 0 0 1-.023-.156.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088V8.89c-.135-.01-.27-.027-.407-.03zm-2.53 3.274c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.97-.982zm4.844 0c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982z" />
                </svg>
              </span>
              <span className="text-sm font-medium">微信</span>
            </div>
            {bindingId === null ? (
              <Dialog.Trigger
                render={
                  <Button variant="glass" color="primary" size="sm" className="rounded-full" />
                }
                aria-label="连接微信"
              >
                连接
                <ScanLine className="size-3.5" aria-hidden="true" />
              </Dialog.Trigger>
            ) : bindingId ? (
              <span role="status" className="text-xs text-secondary-foreground">
                已连接
              </span>
            ) : !error ? (
              <span role="status" className="text-xs text-secondary-foreground">
                读取中…
              </span>
            ) : null}
          </Card>
        </div>
        <Dialog.Content className="along-wechat-dialog max-h-[85dvh] max-w-sm overflow-y-auto rounded-3xl p-5 sm:p-6">
          <Dialog.Header className="items-center text-center">
            <div className="mx-auto grid size-11 place-items-center rounded-full bg-(--along-selection) text-brand-ink">
              <ScanLine className="size-5" aria-hidden="true" />
            </div>
            <Dialog.Title>扫码连接微信</Dialog.Title>
            {pairing || busy ? (
              <p role="status" className="text-sm text-secondary-foreground">
                {busy ? (pairing ? '正在处理…' : '正在获取二维码…') : pairLabels[pairStatus]}
              </p>
            ) : null}
          </Dialog.Header>
          {(!pairing && busy) ||
          (pairing && pairStatus !== 'expired' && pairStatus !== 'activation_required') ? (
            <div className="mx-auto my-4 grid aspect-square w-full max-w-56 place-items-center rounded-2xl border border-separator bg-muted p-3">
              {pairing ? (
                <Image
                  src={pairing.qr_data_url}
                  alt="微信绑定二维码"
                  width={196}
                  height={196}
                  unoptimized
                  className="along-feedback h-auto w-full rounded-lg border-8 border-white bg-white"
                />
              ) : (
                <LoaderCircle className="along-spinner size-6 text-brand-ink" aria-hidden="true" />
              )}
            </div>
          ) : null}
          {pairing && pairStatus === 'pin_required' ? (
            <form onSubmit={submitPin} className="grid gap-2">
              <label className="grid gap-1 text-sm">
                微信验证码
                <input
                  name="pin"
                  required
                  pattern="[0-9]{1,16}"
                  maxLength={16}
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  value={pin}
                  onChange={(event) => setPin(event.target.value)}
                  className="min-h-11 min-w-0 rounded-control border border-separator bg-background px-3 focus-visible:outline-2 focus-visible:outline-ring"
                />
              </label>
              <Button type="submit" color="primary" disabled={busy}>
                提交验证码
              </Button>
            </form>
          ) : null}
          {error && <ErrorNotice message={error} />}
          {pollError && (
            <ErrorNotice message={pollError}>
              <Button
                type="button"
                variant="glass"
                color="default"
                onClick={() => setPollError('')}
              >
                继续检查扫码状态
              </Button>
            </ErrorNotice>
          )}
          {!busy && (pairStatus === 'expired' || (!pairing && error)) ? (
            <Dialog.Footer className="mt-4">
              <Button type="button" color="primary" onClick={startPairing}>
                重新获取二维码
              </Button>
            </Dialog.Footer>
          ) : null}
        </Dialog.Content>
      </Dialog>
      <div className="space-y-3 pt-3">
        {!scanOpen && error ? <ErrorNotice message={error} /> : null}
        {!scanOpen && (message || busy) ? (
          <p role="status" className="text-sm text-secondary-foreground">
            {busy ? '正在处理…' : message}
          </p>
        ) : null}
        {bindingId === undefined && error && !scanOpen ? (
          <Button type="button" variant="glass" color="default" onClick={readStatusAgain}>
            重新读取
          </Button>
        ) : null}
        {bindingId ? (
          confirmUnbind ? (
            <div className="space-y-2">
              <p className="text-sm">解绑后，尚未取得发送许可的简报将不会发送到这个微信。</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" color="danger" disabled={busy} onClick={unbind}>
                  确认解绑
                </Button>
                <Button
                  type="button"
                  variant="glass"
                  color="default"
                  disabled={busy}
                  onClick={() => setConfirmUnbind(false)}
                >
                  取消解绑
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <Button type="button" color="primary" disabled={busy} onClick={sendTest}>
                发送测试消息
              </Button>
              <Button
                type="button"
                variant="glass"
                color="default"
                disabled={busy}
                onClick={() => setConfirmUnbind(true)}
              >
                解绑微信
              </Button>
            </div>
          )
        ) : null}
      </div>
    </div>
  );
}
