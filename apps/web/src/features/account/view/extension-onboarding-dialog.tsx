'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Ban,
  Check,
  ChevronDown,
  Copy,
  HelpCircle,
  KeyRound,
  LoaderCircle,
  PanelRight,
  ShieldCheck,
} from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, usePresenceData } from 'motion/react';
import type { ExtensionTokenView } from '@along/contracts';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Dialog } from '@lorelum/lumen-ui/components/dialog';
import { instant, useReducedContentMotion } from '@/shared/ui/content-motion';
import { ErrorNotice } from '@/shared/ui/page';
import { createExtensionToken, extensionTokenError } from '../model/extension-tokens';

type PairingStep = 'boundary' | 'token' | 'finish';

const STEP_ORDER: ReadonlyArray<{ id: PairingStep; num: number; label: string }> = [
  { id: 'boundary', num: 1, label: '约定边界' },
  { id: 'token', num: 2, label: '复制配对码' },
  { id: 'finish', num: 3, label: '侧栏粘贴' },
];

const STEP_INDEX: Record<PairingStep, number> = {
  boundary: 0,
  token: 1,
  finish: 2,
};

const stepArrive = [0.22, 0.75, 0.25, 1] as const;
const stepDepart = [0.32, 0, 0.67, 0] as const;

const brandCta =
  'along-brand-action min-h-11! h-11! w-full rounded-control! type-label-md justify-center';

export function detectDefaultBrowserExtensionName(): string {
  if (typeof navigator === 'undefined') return '浏览器侧栏';
  const ua = navigator.userAgent ?? '';
  if (/\bEdg\//.test(ua)) return 'Edge 侧栏';
  if (/\bChrome\//.test(ua) && !/\bOPR\//.test(ua)) return 'Chrome 侧栏';
  return '浏览器侧栏';
}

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

function StepBar({ step, reduced }: { step: PairingStep; reduced: boolean }) {
  const activeIdx = STEP_ORDER.findIndex((item) => item.id === step);
  return (
    <ol
      aria-label="配对步骤"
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

export function ExtensionOnboardingDialog({
  open,
  finalFocus,
  onOpenChange,
  onIssued,
}: {
  open: boolean;
  finalFocus?: () => HTMLElement | null | undefined;
  onOpenChange: (open: boolean) => void;
  onIssued?: (item: ExtensionTokenView) => void;
}) {
  const reduced = useReducedContentMotion();

  const [step, setStep] = useState<PairingStep>('boundary');
  const [direction, setDirection] = useState(1);
  const stepRef = useRef<PairingStep>('boundary');
  stepRef.current = step;

  const [installGuideOpen, setInstallGuideOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<{
    token: string;
    item: ExtensionTokenView;
    copied: boolean;
    copyError: string | null;
  } | null>(null);

  const wasOpenRef = useRef(false);
  const flowGenRef = useRef(0);

  function goToStep(next: PairingStep) {
    setDirection(STEP_INDEX[next] >= STEP_INDEX[stepRef.current] ? 1 : -1);
    setStep(next);
  }

  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    flowGenRef.current += 1;
    setDirection(1);
    setStep('boundary');
    setInstallGuideOpen(false);
    setError(null);
    setIssued(null);
  }, [open]);

  // Abort any in-flight token issuance, wipe plaintext token, and close the dialog cleanly on pagehide
  // so browser back/forward cache restoration can never show a blank token step.
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onPageHide = () => {
      flowGenRef.current += 1;
      setIssued(null);
      setError(null);
      setInstallGuideOpen(false);
      setStep('boundary');
      onOpenChange(false);
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [open, onOpenChange]);

  function handleOpenChange(next: boolean) {
    if (!next) {
      flowGenRef.current += 1;
      setIssued(null);
      setError(null);
      setInstallGuideOpen(false);
    }
    onOpenChange(next);
  }

  async function handleGenerateToken() {
    if (creating) return;
    const gen = flowGenRef.current;
    const label = detectDefaultBrowserExtensionName();
    setCreating(true);
    setError(null);
    try {
      const created = await createExtensionToken(label);
      onIssued?.(created.item);
      if (gen !== flowGenRef.current) return;
      setIssued({
        token: created.token,
        item: created.item,
        copied: false,
        copyError: null,
      });
      goToStep('token');
    } catch (err) {
      if (gen !== flowGenRef.current) return;
      setError(extensionTokenError(err));
    } finally {
      setCreating(false);
    }
  }

  async function handleCopy() {
    if (!issued) return;
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
      setIssued((prev) =>
        prev
          ? {
              ...prev,
              copied: false,
              copyError: '当前浏览器环境不支持自动复制，请手动选中上方配对码复制。',
            }
          : null,
      );
      return;
    }
    try {
      await navigator.clipboard.writeText(issued.token);
      setIssued((prev) => (prev ? { ...prev, copied: true, copyError: null } : null));
    } catch {
      setIssued((prev) =>
        prev
          ? {
              ...prev,
              copied: false,
              copyError: '自动复制未成功，请手动选中上方配对码复制。',
            }
          : null,
      );
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <Dialog.Content
        data-testid="extension-onboarding-dialog"
        finalFocus={finalFocus}
        className="max-h-[88dvh] max-w-[468px] overflow-x-hidden overflow-y-auto rounded-2xl border border-separator bg-surface p-5 shadow-xl sm:p-6"
      >
        <StepBar step={step} reduced={reduced} />

        <div className="relative overflow-hidden">
          <AnimatePresence initial={false} custom={direction}>
            {step === 'boundary' && (
              <StepStage key="boundary" reduced={reduced}>
                <div className="space-y-5">
                  <div className="flex items-center gap-3.5">
                    <span
                      aria-hidden="true"
                      className="grid size-11 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand-ink"
                    >
                      <PanelRight className="size-5" strokeWidth={1.9} />
                    </span>
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <Dialog.Title className="type-title-md">连接浏览器侧栏</Dialog.Title>
                        <span className="inline-flex items-center rounded-md bg-(--along-selection) px-2 py-0.5 text-[11px] font-medium text-brand-ink">
                          按需读取
                        </span>
                      </div>
                      <Dialog.Description className="type-body-sm text-muted-foreground">
                        支持 Chrome 与 Edge，配对持续有效至你手动吊销。
                      </Dialog.Description>
                    </div>
                  </div>

                  <div
                    className="grid gap-3 sm:grid-cols-2"
                    data-testid="extension-boundary-contract"
                  >
                    <div className="space-y-2.5 rounded-xl border border-brand/25 bg-(--along-selection)/45 p-3.5">
                      <p className="type-label-sm flex items-center gap-1.5 text-brand-ink">
                        <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
                        侧栏可以做
                      </p>
                      <ul className="space-y-2 text-xs/5 text-foreground">
                        <li className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                          <span>仅在你点击时读取当前页或选中文字</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                          <span>读取个人 Bot 与对话，随时切回 Web 续聊</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 size-3.5 shrink-0 text-brand-ink"
                            strokeWidth={2.4}
                            aria-hidden="true"
                          />
                          <span>手动存入个人记忆，或预填可编辑常事草稿</span>
                        </li>
                      </ul>
                    </div>

                    <div className="space-y-2.5 rounded-xl border border-separator bg-muted/50 p-3.5">
                      <p className="type-label-sm flex items-center gap-1.5 text-muted-foreground">
                        <Ban className="size-3.5 shrink-0" aria-hidden="true" />
                        侧栏绝不做
                      </p>
                      <ul className="space-y-2 text-xs/5 text-secondary-foreground">
                        <li className="flex items-start gap-2">
                          <Ban
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span>绝不采集浏览历史或后台偷读标签页</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Ban
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span>绝不代你点审批确认或自动启用常事</span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Ban
                            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                          />
                          <span>绝不访问账户凭据、模型密钥或邮箱连接</span>
                        </li>
                      </ul>
                    </div>
                  </div>

                  {error && <ErrorNotice message={error} />}

                  <Button
                    type="button"
                    variant="solid"
                    disabled={creating}
                    onClick={() => void handleGenerateToken()}
                    className={brandCta}
                  >
                    {creating ? (
                      <>
                        <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
                        正在生成配对码…
                      </>
                    ) : (
                      '同意边界并生成配对码'
                    )}
                  </Button>
                </div>
              </StepStage>
            )}

            {step === 'token' && issued && (
              <StepStage key="token" reduced={reduced}>
                <div className="space-y-4">
                  <div className="space-y-1">
                    <Dialog.Title className="type-title-md">复制配对码</Dialog.Title>
                    <Dialog.Description className="type-body-sm text-muted-foreground">
                      已为「{issued.item.name}
                      」签发配对码。此明文仅展示一次，关闭弹窗后无法再次查看。
                    </Dialog.Description>
                  </div>

                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="issued-extension-token-banner"
                    className="space-y-3 rounded-xl border border-brand/30 bg-(--along-selection)/45 p-3.5"
                  >
                    <div className="flex items-center gap-2 text-xs font-medium text-brand-ink">
                      <KeyRound className="size-3.5 shrink-0" aria-hidden="true" />
                      <span>配对码（请妥善粘贴到侧栏）</span>
                    </div>
                    <code
                      data-testid="issued-extension-token"
                      className="block overflow-x-auto rounded-lg border border-separator bg-surface px-3 py-2.5 font-mono text-xs break-all text-foreground select-all"
                    >
                      {issued.token}
                    </code>
                    <Button
                      type="button"
                      variant="solid"
                      onClick={() => void handleCopy()}
                      className={brandCta}
                    >
                      {issued.copied ? (
                        <>
                          <Check className="size-4" aria-hidden="true" />
                          已复制配对码
                        </>
                      ) : (
                        <>
                          <Copy className="size-4" aria-hidden="true" />
                          复制配对码
                        </>
                      )}
                    </Button>
                    {issued.copyError && <ErrorNotice message={issued.copyError} />}
                  </div>

                  <div className="overflow-hidden rounded-xl border border-separator bg-muted/40">
                    <button
                      type="button"
                      aria-expanded={installGuideOpen}
                      onClick={() => setInstallGuideOpen((prev) => !prev)}
                      className="along-control flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-secondary-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      <span className="flex items-center gap-2">
                        <HelpCircle
                          className="size-3.5 shrink-0 text-brand-ink"
                          aria-hidden="true"
                        />
                        <span>还没加载扩展？查看 Chrome / Edge 本地加载步骤</span>
                      </span>
                      <ChevronDown
                        className={`along-control size-4 shrink-0 ${installGuideOpen ? 'rotate-180' : ''}`}
                        aria-hidden="true"
                      />
                    </button>
                    <AnimatePresence initial={false}>
                      {installGuideOpen && (
                        <motion.div
                          key="install-guide"
                          initial={reduced ? false : { height: 0, opacity: 0 }}
                          animate={{
                            height: 'auto',
                            opacity: 1,
                            transition: reduced ? instant : { duration: 0.2, ease: stepArrive },
                          }}
                          exit={
                            reduced
                              ? undefined
                              : {
                                  height: 0,
                                  opacity: 0,
                                  transition: { duration: 0.14, ease: stepDepart },
                                }
                          }
                          className="overflow-hidden border-t border-separator bg-surface"
                        >
                          <ol className="space-y-1.5 px-3.5 py-3 text-xs/5 text-secondary-foreground">
                            <li>
                              1. 在地址栏打开 <code className="type-code">edge://extensions</code>{' '}
                              或 <code className="type-code">chrome://extensions</code>。
                            </li>
                            <li>2. 打开「开发人员模式」开关。</li>
                            <li>
                              3. 点击「加载解压缩的扩展」，选择项目内的{' '}
                              <code className="type-code">apps/extension/dist</code> 目录。
                            </li>
                          </ol>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>

                  <Button
                    type="button"
                    variant="glass"
                    onClick={() => goToStep('finish')}
                    className="min-h-10! h-10! w-full justify-center rounded-control!"
                  >
                    我已复制，下一步
                  </Button>
                </div>
              </StepStage>
            )}

            {step === 'finish' && (
              <StepStage key="finish" reduced={reduced}>
                <div className="space-y-5">
                  <div className="flex items-start gap-3.5 pr-4">
                    <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-(--along-selection) text-brand-ink">
                      <Check className="size-6" strokeWidth={2.4} aria-hidden="true" />
                    </span>
                    <div className="min-w-0 space-y-1">
                      <Dialog.Title className="type-title-md">在侧栏粘贴即可开始</Dialog.Title>
                      <Dialog.Description className="type-body-sm text-muted-foreground">
                        点击浏览器右上角拼图菜单中的 Along
                        图标唤出侧栏，粘贴刚才复制的配对码即可完成连接。
                      </Dialog.Description>
                    </div>
                  </div>

                  <div className="space-y-2 rounded-xl border border-separator bg-muted/40 px-4 py-3 text-xs/5 text-secondary-foreground">
                    <p className="font-medium text-foreground">接下来你可以：</p>
                    <p>• 打开任意网页后，在侧栏点击「+ 当前页」快速梳理重点或提取待办；</p>
                    <p>• 随时回到「连接应用」或「行迹与边界」查看使用记录并一键吊销。</p>
                  </div>

                  <Button
                    type="button"
                    variant="solid"
                    onClick={() => handleOpenChange(false)}
                    className={brandCta}
                  >
                    完成
                  </Button>
                </div>
              </StepStage>
            )}
          </AnimatePresence>
        </div>
      </Dialog.Content>
    </Dialog>
  );
}
