'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import Image from 'next/image';
import {
  ArrowLeft,
  Ban,
  Check,
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  LoaderCircle,
  ShieldCheck,
} from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, usePresenceData } from 'motion/react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { instant, useReducedContentMotion } from '@/shared/ui/content-motion';
import { ErrorNotice } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import type { TencentDocsConnection } from '../model/tencent-docs';
import { useTencentDocs } from '../viewmodel/use-tencent-docs';

type TencentStep = 'intro' | 'token' | 'space' | 'done';

const STEP_ORDER: ReadonlyArray<{
  id: Exclude<TencentStep, 'done'>;
  num: number;
  label: string;
}> = [
  { id: 'intro', num: 1, label: '约定边界' },
  { id: 'token', num: 2, label: '验证令牌' },
  { id: 'space', num: 3, label: '选定空间' },
];

const STEP_INDEX: Record<TencentStep, number> = {
  intro: 0,
  token: 1,
  space: 2,
  done: 3,
};

const stepArrive = [0.22, 0.75, 0.25, 1] as const;
const stepDepart = [0.32, 0, 0.67, 0] as const;

const alongInput =
  'h-11 w-full rounded-control border border-border bg-surface px-3.5 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus-visible:border-brand focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50';

const brandCta =
  'along-brand-action min-h-11! h-11! w-full rounded-control! type-label-md justify-center';

function StepStage({ reduced, children }: { reduced: boolean; children: React.ReactNode }) {
  const present = useIsPresent();
  const customDirection = usePresenceData();
  const direction = typeof customDirection === 'number' ? customDirection : 1;
  const enterX = direction >= 0 ? 24 : -24;
  const exitX = direction >= 0 ? -18 : 18;

  return (
    <motion.div
      inert={!present}
      aria-hidden={!present || undefined}
      className={
        present ? 'relative z-[1] min-w-0' : 'pointer-events-none absolute inset-x-0 top-0 min-w-0'
      }
      initial={reduced ? false : { opacity: 0, x: enterX }}
      animate={{
        opacity: 1,
        x: 0,
        transition: reduced ? instant : { duration: 0.22, ease: stepArrive },
      }}
      exit={
        reduced
          ? undefined
          : {
              opacity: 0,
              x: exitX,
              transition: { duration: 0.14, ease: stepDepart },
            }
      }
    >
      {children}
    </motion.div>
  );
}

function StepBar({ step, reduced }: { step: Exclude<TencentStep, 'done'>; reduced: boolean }) {
  const activeIdx = STEP_ORDER.findIndex((item) => item.id === step);
  return (
    <ol
      aria-label="腾讯文档接入步骤"
      className="grid grid-cols-3 gap-2 border-b border-separator pr-7 pb-3.5"
    >
      {STEP_ORDER.map((item, idx) => {
        const done = idx < activeIdx;
        const active = idx === activeIdx;
        const filled = done || active;
        return (
          <li key={item.id} className="space-y-1.5">
            <div className="h-1 overflow-hidden rounded-full bg-separator">
              <motion.div
                className="h-full w-full origin-left rounded-full bg-(--brand)"
                initial={false}
                animate={{ scaleX: filled ? 1 : 0 }}
                transition={reduced ? instant : { duration: 0.26, ease: stepArrive }}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <motion.span
                key={done ? 'done' : 'pending'}
                initial={done && !reduced ? { scale: 0.82 } : false}
                animate={{ scale: 1 }}
                transition={reduced ? instant : { duration: 0.2, ease: stepArrive }}
                className={`grid size-4 shrink-0 place-items-center rounded-full text-[10px] font-semibold transition-colors ${
                  done
                    ? 'bg-(--brand) text-(--primary-foreground)'
                    : active
                      ? 'bg-(--along-selection) text-brand-ink'
                      : 'bg-muted text-muted-foreground'
                }`}
              >
                {done ? (
                  <Check className="size-2.5" strokeWidth={3} aria-hidden="true" />
                ) : (
                  item.num
                )}
              </motion.span>
              <span
                className={`truncate text-xs transition-colors ${
                  active ? 'font-semibold text-foreground' : 'text-muted-foreground'
                }`}
              >
                {item.label}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function TencentDocsOnboardingDialog({
  open,
  finalFocus,
  onOpenChange,
  onConnected,
}: {
  open: boolean;
  finalFocus?: () => HTMLElement | null | undefined;
  onOpenChange: (open: boolean) => void;
  onConnected?: (connection: Extract<TencentDocsConnection, { connected: true }>) => void;
}) {
  const reduced = useReducedContentMotion();
  const id = useId();
  const vm = useTencentDocs();
  const tokenInput = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<TencentStep>('intro');
  const [stepDirection, setStepDirection] = useState(1);
  const [showToken, setShowToken] = useState(false);

  const busy = vm.pending !== null;

  function goToStep(next: TencentStep) {
    setStepDirection(STEP_INDEX[next] >= STEP_INDEX[step] ? 1 : -1);
    setStep(next);
  }

  useEffect(() => {
    if (open) {
      setStep('intro');
      setStepDirection(1);
      setShowToken(false);
    } else {
      if (tokenInput.current) tokenInput.current.value = '';
      // Clear cached in-memory personal token and listed spaces when the dialog closes so
      // reopening always requires a fresh token rather than resuming a prior credential.
      vm.editToken();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    function clearTokenInput() {
      if (tokenInput.current) tokenInput.current.value = '';
    }
    window.addEventListener('pagehide', clearTokenInput);
    return () => window.removeEventListener('pagehide', clearTokenInput);
  }, []);

  // Automatically advance to space picker only after token verification succeeds and
  // the first spaces response has populated vm.spaces (never while verification is pending).
  useEffect(() => {
    if (step === 'token' && vm.spaces !== null && !vm.error) {
      setStepDirection(1);
      setStep('space');
    }
  }, [step, vm.error, vm.spaces]);

  // Automatically advance to completion screen once connection succeeds.
  useEffect(() => {
    if (open && vm.connection?.connected && step !== 'intro' && step !== 'done') {
      setStepDirection(1);
      setStep('done');
      onConnected?.(vm.connection);
    }
  }, [onConnected, open, step, vm.connection]);

  function handleSubmitToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const token = tokenInput.current?.value ?? '';
    event.currentTarget.reset();
    setShowToken(false);
    vm.loadSpaces(token);
  }

  function handleBackToToken() {
    vm.editToken();
    goToStep('token');
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && busy) return;
        onOpenChange(nextOpen);
      }}
    >
      <Dialog.Content
        data-testid="tencent-docs-onboarding-dialog"
        finalFocus={finalFocus}
        className="max-h-[88dvh] max-w-[468px] overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6"
      >
        {step !== 'done' && <StepBar step={step} reduced={reduced} />}

        <div className={`relative overflow-hidden ${step !== 'done' ? 'pt-4' : ''}`}>
          <AnimatePresence initial={false} custom={stepDirection}>
            {step === 'intro' && (
              <StepStage key="intro" reduced={reduced}>
                <div className="space-y-5">
                  <div className="flex items-center gap-3.5">
                    <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-8">
                      <Image src="/tencent-docs.ico" alt="" width={32} height={32} unoptimized />
                    </span>
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <Dialog.Title className="type-title-md">接入腾讯文档</Dialog.Title>
                        <span className="inline-flex items-center rounded-md bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                          按空间授权
                        </span>
                      </div>
                      <Dialog.Description className="type-body-sm text-muted-foreground">
                        接入前先约定空间边界，后续随时可断开连接并清除凭据。
                      </Dialog.Description>
                    </div>
                  </div>

                  <div
                    className="grid gap-3 sm:grid-cols-2"
                    data-testid="tencent-docs-boundary-contract"
                  >
                    <div className="space-y-2.5 rounded-xl border border-brand/25 bg-(--along-selection)/45 p-3.5">
                      <p className="type-label-sm flex items-center gap-1.5 text-brand-ink">
                        <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
                        Along 会做
                      </p>
                      <ul className="space-y-2 text-xs/5 text-foreground">
                        <li className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                          <span>仅在你选定的单个文档空间内搜索并查看会议原文</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                          <span>经你核对纪要草稿并提交后，在同一空间创建在线纪要</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                          <span>加密保存个人令牌，随时支持一键断开并清除</span>
                        </li>
                      </ul>
                    </div>

                    <div className="space-y-2.5 rounded-xl border border-separator bg-muted/50 p-3.5">
                      <p className="type-label-sm flex items-center gap-1.5 text-muted-foreground">
                        <Ban className="size-3.5 shrink-0" aria-hidden="true" />
                        Along 绝不做
                      </p>
                      <ul className="space-y-2 text-xs/5 text-secondary-foreground">
                        <li className="flex items-start gap-2">
                          <Ban
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span>绝不越过绑定空间访问或索引其他团队与私人文档</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Ban
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span>绝不未经你明确提交就自动创建、改写或删除在线文档</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Ban
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span>绝不明文回显令牌或与其他账号共享凭据</span>
                        </li>
                      </ul>
                    </div>
                  </div>

                  <Button
                    type="button"
                    variant="solid"
                    className={brandCta}
                    onClick={() => {
                      if (vm.connection?.connected) {
                        goToStep('done');
                      } else {
                        goToStep('token');
                      }
                    }}
                  >
                    同意边界并继续
                  </Button>
                </div>
              </StepStage>
            )}

            {step === 'token' && (
              <StepStage key="token" reduced={reduced}>
                <form method="post" onSubmit={handleSubmitToken} className="space-y-4">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => goToStep('intro')}
                    className="along-control inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-45"
                  >
                    <ArrowLeft className="size-3.5" aria-hidden="true" />
                    返回边界说明
                  </button>

                  <div className="space-y-1">
                    <Dialog.Title className="type-title-sm text-foreground">
                      输入腾讯文档个人令牌
                    </Dialog.Title>
                    <p className="type-body-sm text-muted-foreground" id={`${id}-token-help`}>
                      验证通过后将列出你有权访问的文档空间供挑选。
                      <a
                        className="ml-1 inline-flex items-center gap-0.5 font-medium text-brand-ink underline underline-offset-4"
                        href="https://docs.qq.com/open/auth/mcp.html"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        获取个人令牌
                        <ExternalLink className="size-3" aria-hidden="true" />
                      </a>
                    </p>
                  </div>

                  {vm.error && <ErrorNotice message={vm.error} />}

                  {vm.connection === null && !busy && (
                    <Button
                      type="button"
                      variant="glass"
                      size="sm"
                      onClick={() => void vm.loadStatus()}
                    >
                      重新查看连接状态
                    </Button>
                  )}

                  <div className="space-y-1.5">
                    <label htmlFor={`${id}-token`} className="type-label-md block text-foreground">
                      个人令牌
                    </label>
                    <div className="relative">
                      <input
                        id={`${id}-token`}
                        ref={tokenInput}
                        type={showToken ? 'text' : 'password'}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        required
                        maxLength={8192}
                        disabled={busy || vm.connection === null}
                        aria-describedby={`${id}-token-help`}
                        placeholder="粘贴腾讯文档个人令牌…"
                        className={`${alongInput} pe-10`}
                      />
                      <button
                        type="button"
                        aria-label={showToken ? '隐藏个人令牌' : '显示个人令牌'}
                        aria-pressed={showToken}
                        onClick={() => setShowToken((visible) => !visible)}
                        className="along-control absolute end-1.5 top-1/2 inline-flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
                      >
                        {showToken ? (
                          <EyeOff className="size-4" aria-hidden="true" />
                        ) : (
                          <Eye className="size-4" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>

                  <Button
                    type="submit"
                    variant="solid"
                    disabled={busy || vm.connection === null}
                    className={brandCta}
                  >
                    {vm.pending === 'spaces' || vm.pending === 'status' ? (
                      <>
                        <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                        {vm.pending === 'status' ? '正在检查连接状态…' : '正在列出可访问的空间…'}
                      </>
                    ) : (
                      '验证并列出空间'
                    )}
                  </Button>
                </form>
              </StepStage>
            )}

            {step === 'space' && (
              <StepStage key="space" reduced={reduced}>
                <div className="space-y-4">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleBackToToken}
                    className="along-control inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground disabled:opacity-45"
                  >
                    <ArrowLeft className="size-3.5" aria-hidden="true" />
                    修改令牌
                  </button>

                  <div className="space-y-1">
                    <Dialog.Title className="type-title-sm text-foreground">
                      选择要绑定的腾讯文档空间
                    </Dialog.Title>
                    <p className="type-body-sm text-muted-foreground">
                      每次绑定限定单个空间，避免越界读取其他文档。
                    </p>
                  </div>

                  {vm.error && <ErrorNotice message={vm.error} />}

                  {vm.spaces && vm.spaces.options.length === 0 && (
                    <p
                      role="status"
                      className="rounded-xl border border-separator bg-muted/35 px-4 py-3 text-xs text-muted-foreground"
                    >
                      {vm.spaces.nextPage === null
                        ? '没有找到可访问的空间。请检查令牌或腾讯文档空间权限。'
                        : '当前页暂无可访问的空间，可点击加载下一页。'}
                    </p>
                  )}

                  {!!vm.spaces?.options.length && (
                    <fieldset
                      disabled={busy}
                      className="max-h-56 min-w-0 space-y-2 overflow-y-auto pr-0.5"
                    >
                      <legend className="sr-only">可访问的腾讯文档空间</legend>
                      {vm.spaces.options.map((space) => {
                        const checked = vm.selectedSpace?.id === space.id;
                        return (
                          <label
                            key={space.id}
                            className={`along-control flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 text-sm transition-colors ${
                              checked
                                ? 'border-brand/55 bg-(--along-selection)/45 text-foreground'
                                : 'border-separator bg-surface text-foreground hover:border-brand/35 hover:bg-muted/30'
                            }`}
                          >
                            <input
                              type="radio"
                              name={`${id}-space`}
                              className="size-4 shrink-0 accent-(--brand)"
                              checked={checked}
                              onChange={() => vm.setSpaceId(space.id)}
                            />
                            <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                              {space.title}
                            </span>
                          </label>
                        );
                      })}
                    </fieldset>
                  )}

                  <div className="space-y-2">
                    {!!vm.spaces?.options.length && (
                      <Button
                        type="button"
                        variant="solid"
                        disabled={busy || !vm.selectedSpace}
                        className={brandCta}
                        onClick={vm.connect}
                      >
                        {vm.pending === 'connect' ? (
                          <>
                            <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                            正在验证并连接空间…
                          </>
                        ) : (
                          '确认并连接空间'
                        )}
                      </Button>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      {vm.spaces?.nextPage != null && (
                        <Button
                          type="button"
                          variant="glass"
                          size="sm"
                          disabled={busy}
                          onClick={() => vm.loadSpaces(undefined, true)}
                        >
                          加载下一页
                        </Button>
                      )}
                      {(!vm.spaces || vm.spaces.nextPage === null || !!vm.error) && (
                        <Button
                          type="button"
                          variant="glass"
                          size="sm"
                          disabled={busy}
                          onClick={() => vm.loadSpaces()}
                        >
                          重新列出空间
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              </StepStage>
            )}

            {step === 'done' && vm.connection?.connected && (
              <StepStage key="done" reduced={reduced}>
                <div className="space-y-5 py-1">
                  <div className="flex items-start gap-3">
                    <span
                      className="grid size-11 shrink-0 place-items-center rounded-2xl bg-(--along-selection) text-brand-ink"
                      aria-hidden="true"
                    >
                      <CheckCircle2 className="size-6" />
                    </span>
                    <div className="min-w-0 space-y-1">
                      <Dialog.Title className="type-title-md">腾讯文档已连接</Dialog.Title>
                      <Dialog.Description className="type-body-sm text-muted-foreground">
                        已绑定空间「{vm.connection.space.title}
                        」，现在可以查找会议原文并整理在线纪要。
                      </Dialog.Description>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2">
                    <WorkspaceLink
                      href="/connectors?app=tencent-docs"
                      onClick={() => onOpenChange(false)}
                      className="along-brand-action along-control inline-flex h-11 w-full items-center justify-center gap-1.5 rounded-control text-sm font-medium"
                    >
                      前往查找文档与整理纪要
                      <ChevronRight className="size-4" aria-hidden="true" />
                    </WorkspaceLink>
                    <Button
                      type="button"
                      variant="glass"
                      className="min-h-10 w-full justify-center"
                      onClick={() => onOpenChange(false)}
                    >
                      完成
                    </Button>
                  </div>
                </div>
              </StepStage>
            )}
          </AnimatePresence>
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
