'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import Image from 'next/image';
import { ArrowLeft, ChevronRight, ExternalLink, LoaderCircle } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { ErrorNotice } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import type { TencentDocsConnection } from '../model/tencent-docs';
import { useTencentDocs } from '../viewmodel/use-tencent-docs';
import {
  BoundaryContractCard,
  OnboardingWizardDialog,
  SecretPasswordInput,
  WIZARD_BRAND_CTA_CLASS as brandCta,
  WizardDoneStage,
  WizardHeader,
} from './connector-shell';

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

const STEP_INDEX: Record<TencentStep, number> = { intro: 0, token: 1, space: 2, done: 3 };

const WILL_DO = [
  '仅在你选定的单个文档空间内搜索并查看会议原文',
  '经你核对纪要草稿并提交后，在同一空间创建在线纪要',
  '加密保存个人令牌，随时支持一键断开并清除',
] as const;

const WONT_DO = [
  '绝不越过绑定空间访问或索引其他团队与私人文档',
  '绝不未经你明确提交就自动创建、改写或删除在线文档',
  '绝不明文回显令牌或与其他账号共享凭据',
] as const;

export function TencentSpacePicker({
  idPrefix,
  vm,
  mode,
}: {
  idPrefix: string;
  vm: ReturnType<typeof useTencentDocs>;
  mode: 'wizard' | 'page';
}) {
  const busy = vm.pending !== null;
  const isWizard = mode === 'wizard';
  const btnClass = isWizard ? undefined : 'min-h-11';

  return (
    <>
      {vm.spaces && vm.spaces.options.length === 0 && (
        <p
          role="status"
          className={
            isWizard
              ? 'rounded-xl border border-separator bg-muted/35 px-4 py-3 text-xs text-muted-foreground'
              : 'type-body-sm text-muted-foreground'
          }
        >
          {vm.spaces.nextPage === null
            ? '没有找到可访问的空间。请检查令牌或腾讯文档空间权限。'
            : isWizard
              ? '当前页暂无可访问的空间，可点击加载下一页。'
              : '已加载的页面中暂无可访问的空间，还有下一页。'}
        </p>
      )}

      {!!vm.spaces?.options.length && (
        <fieldset
          disabled={busy}
          className={
            isWizard ? 'max-h-56 min-w-0 space-y-2 overflow-y-auto pr-0.5' : 'min-w-0 space-y-2'
          }
        >
          <legend className="sr-only">可访问的腾讯文档空间</legend>
          {vm.spaces.options.map((space) => {
            const checked = vm.selectedSpace?.id === space.id;
            return (
              <label
                key={space.id}
                className={
                  isWizard
                    ? `along-control flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 text-sm transition-colors ${
                        checked
                          ? 'border-brand/55 bg-(--along-selection)/45 text-foreground'
                          : 'border-separator bg-surface text-foreground hover:border-brand/35 hover:bg-muted/30'
                      }`
                    : 'flex min-h-11 items-center gap-3 rounded-lg border border-separator px-3 py-2 text-sm'
                }
              >
                <input
                  type="radio"
                  name={`${idPrefix}-space`}
                  className={`size-4 shrink-0 ${isWizard ? 'accent-(--brand)' : ''}`}
                  checked={checked}
                  onChange={() => vm.setSpaceId(space.id)}
                />
                <span
                  className={`min-w-0 [overflow-wrap:anywhere] ${isWizard ? 'font-medium' : ''}`}
                >
                  {space.title}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}

      <div className={isWizard ? 'space-y-2' : 'flex flex-wrap gap-2'}>
        {!!vm.spaces?.options.length && (
          <Button
            type="button"
            variant="solid"
            disabled={busy || !vm.selectedSpace}
            className={isWizard ? brandCta : btnClass}
            onClick={vm.connect}
          >
            {isWizard && vm.pending === 'connect' ? (
              <>
                <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                正在验证并连接空间…
              </>
            ) : isWizard ? (
              '确认并连接空间'
            ) : (
              '确认连接'
            )}
          </Button>
        )}

        <div className={isWizard ? 'flex flex-wrap items-center gap-2' : 'contents'}>
          {vm.spaces?.nextPage != null && (
            <Button
              type="button"
              variant="glass"
              size={isWizard ? 'sm' : undefined}
              className={btnClass}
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
              size={isWizard ? 'sm' : undefined}
              className={btnClass}
              disabled={busy}
              onClick={() => vm.loadSpaces()}
            >
              重新列出空间
            </Button>
          )}
          {!isWizard && (
            <Button
              type="button"
              variant="clear"
              className={btnClass}
              disabled={busy}
              onClick={vm.editToken}
            >
              修改令牌
            </Button>
          )}
        </div>
      </div>
    </>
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
  const id = useId();
  const vm = useTencentDocs();
  const tokenInput = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<TencentStep>('intro');
  const [stepDirection, setStepDirection] = useState(1);

  const busy = vm.pending !== null;

  function goToStep(next: TencentStep) {
    setStepDirection(STEP_INDEX[next] >= STEP_INDEX[step] ? 1 : -1);
    setStep(next);
  }

  useEffect(() => {
    if (open) {
      setStep('intro');
      setStepDirection(1);
    } else {
      if (tokenInput.current) tokenInput.current.value = '';
      vm.editToken();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (step === 'token' && vm.spaces !== null && !vm.error) {
      setStepDirection(1);
      setStep('space');
    }
  }, [step, vm.error, vm.spaces]);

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
    vm.loadSpaces(token);
  }

  return (
    <OnboardingWizardDialog
      open={open}
      onOpenChange={onOpenChange}
      busy={busy}
      blockCloseWhenBusy
      testId="tencent-docs-onboarding-dialog"
      finalFocus={finalFocus}
      steps={STEP_ORDER}
      activeStepIndex={STEP_ORDER.findIndex((item) => item.id === step)}
      stepBarAriaLabel="腾讯文档接入步骤"
      hideStepBar={step === 'done'}
      stepKey={step}
      stepDirection={stepDirection}
      stageClassName={step !== 'done' ? 'pt-4' : ''}
    >
      {step === 'intro' && (
        <div className="space-y-5">
          <WizardHeader
            logo={
              <span className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-xl border border-separator/70 bg-surface [&_img]:size-8">
                <Image src="/tencent-docs.ico" alt="" width={32} height={32} unoptimized />
              </span>
            }
            title="接入腾讯文档"
            badge={
              <span className="inline-flex items-center rounded-md bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                按空间授权
              </span>
            }
            description="接入前先约定空间边界，后续随时可断开连接并清除凭据。"
          />
          <BoundaryContractCard
            testId="tencent-docs-boundary-contract"
            willDo={WILL_DO}
            wontDo={WONT_DO}
          />
          <Button
            type="button"
            variant="solid"
            className={brandCta}
            onClick={() => goToStep(vm.connection?.connected ? 'done' : 'token')}
          >
            同意边界并继续
          </Button>
        </div>
      )}

      {step === 'token' && (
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
            <Button type="button" variant="glass" size="sm" onClick={() => void vm.loadStatus()}>
              重新查看连接状态
            </Button>
          )}

          <div className="space-y-1.5">
            <label htmlFor={`${id}-token`} className="type-label-md block text-foreground">
              个人令牌
            </label>
            <SecretPasswordInput
              id={`${id}-token`}
              inputRef={tokenInput}
              required
              maxLength={8192}
              disabled={busy || vm.connection === null}
              ariaDescribedBy={`${id}-token-help`}
              placeholder="粘贴腾讯文档个人令牌…"
              showLabel="显示个人令牌"
              hideLabel="隐藏个人令牌"
              clearOnPageHide
            />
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
      )}

      {step === 'space' && (
        <div className="space-y-4">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              vm.editToken();
              goToStep('token');
            }}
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
          <TencentSpacePicker idPrefix={id} vm={vm} mode="wizard" />
        </div>
      )}

      {step === 'done' && vm.connection?.connected && (
        <WizardDoneStage
          title="腾讯文档已连接"
          description={`已绑定空间「${vm.connection.space.title}」，现在可以查找会议原文并整理在线纪要。`}
        >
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
        </WizardDoneStage>
      )}
    </OnboardingWizardDialog>
  );
}
