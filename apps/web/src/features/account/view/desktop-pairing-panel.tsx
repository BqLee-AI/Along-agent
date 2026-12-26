'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  Copy,
  Eye,
  History,
  KeyRound,
  Monitor,
  MousePointerClick,
  Plus,
  Radio,
  RefreshCw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DesktopActionEventView,
  DesktopDeviceView,
  DesktopSessionView,
  DesktopSkydiveSessionResponse,
  ProviderView,
} from '@along/contracts';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { Input } from '@lorelum/lumen-ui/components/input';
import { SelectField } from '@/shared/ui/select-field';
import {
  contentEnter,
  contentExit,
  contentStart,
  instant,
  pillSpring,
  softSpring,
  useReducedContentMotion,
} from '@/shared/ui/content-motion';
import { EmptyState, ErrorNotice, PageHeading } from '@/shared/ui/page';
import WorkspaceLink from '@/shell/view/workspace-link';
import { DesktopApprovalCard } from './desktop-approval-card';
import {
  createDesktopDevice,
  decideDesktopApproval,
  desktopDeviceError,
  endDesktopSession,
  extractPendingDesktopApprovals,
  formatFrozenUtc,
  listDesktopDevices,
  listDesktopSessionEvents,
  listDesktopSessions,
  listRealtimeDesktopProviders,
  revokeDesktopDevice,
  startSkydiveSession,
} from '../model/desktop-devices';

const EVENT_KIND_LABEL: Record<DesktopActionEventView['kind'], string> = {
  action: '操作',
  overlay: '标注',
  approval_wait: '确认',
  human_takeover: '人工接管',
  blocked: '安全拦截',
  session_end: '结束',
};

const SESSION_STATUS_LABEL: Record<DesktopSessionView['status'], string> = {
  active: '进行中',
  paused_by_human: '已接管',
  ended: '已结束',
  revoked: '已吊销',
};

const SESSION_MODE_LABEL: Record<DesktopSessionView['mode'], string> = {
  turn_based: '对话操控',
  skydive_guide: '屏幕指导',
  skydive_act: '语音直控',
};

const SKYDIVE_DURATION_OPTIONS = [
  { value: '300', label: '5 分钟' },
  { value: '600', label: '10 分钟' },
  { value: '1200', label: '20 分钟' },
];

function summarizeEventLine(item: DesktopActionEventView): string {
  const action = typeof item.summary.action === 'string' ? item.summary.action : '';
  const reason = typeof item.summary.reason === 'string' ? item.summary.reason : '';
  const parts = [action, item.foreground_app ?? '', reason].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : item.outcome;
}

export function DesktopPairingPanel({
  showBackToConnectors = false,
  headingTitle = 'Windows 桌面伴侣',
}: {
  showBackToConnectors?: boolean;
  headingTitle?: string;
}) {
  const loadSeqRef = useRef(0);
  const [devices, setDevices] = useState<DesktopDeviceView[] | null>(null);
  const [sessions, setSessions] = useState<DesktopSessionView[]>([]);
  const [realtimeProviders, setRealtimeProviders] = useState<ProviderView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [skydiveDeviceId, setSkydiveDeviceId] = useState('');
  const [skydiveProviderId, setSkydiveProviderId] = useState('');
  const [skydiveMode, setSkydiveMode] = useState<'skydive_guide' | 'skydive_act'>('skydive_act');
  const [skydiveDurationSec, setSkydiveDurationSec] = useState('600');
  const [startingSkydive, setStartingSkydive] = useState(false);
  const [skydiveError, setSkydiveError] = useState<string | null>(null);
  const [startedSkydive, setStartedSkydive] = useState<DesktopSkydiveSessionResponse | null>(null);
  const [endingSessionId, setEndingSessionId] = useState<string | null>(null);
  const [endSessionError, setEndSessionError] = useState<string | null>(null);

  const [showAddDevice, setShowAddDevice] = useState(false);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [issuedToken, setIssuedToken] = useState<{ deviceName: string; token: string } | null>(
    null,
  );
  const [copied, setCopied] = useState(false);

  const [confirmingRevokeId, setConfirmingRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [events, setEvents] = useState<DesktopActionEventView[] | null>(null);
  const [eventsLoading, setEventsLoading] = useState(false);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [decidingApprovalId, setDecidingApprovalId] = useState<string | null>(null);
  const [decideError, setDecideError] = useState<string | null>(null);
  const eventsSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const loadSessionEvents = useCallback(async (sessionId: string, opts?: { silent?: boolean }) => {
    const seq = ++eventsSeqRef.current;
    if (!opts?.silent) {
      setEventsLoading(true);
      setEventsError(null);
    }
    try {
      const items = await listDesktopSessionEvents(sessionId);
      if (!mountedRef.current || seq !== eventsSeqRef.current) return;
      setEvents(items);
    } catch (error) {
      if (!mountedRef.current || seq !== eventsSeqRef.current) return;
      if (!opts?.silent) setEventsError(desktopDeviceError(error));
    } finally {
      if (mountedRef.current && seq === eventsSeqRef.current && !opts?.silent) {
        setEventsLoading(false);
      }
    }
  }, []);

  const reload = useCallback(
    async (opts?: { silent?: boolean }) => {
      const seq = ++loadSeqRef.current;
      if (!opts?.silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const [nextDevices, nextSessions, nextProviders] = await Promise.all([
          listDesktopDevices(),
          listDesktopSessions(),
          listRealtimeDesktopProviders().catch(() => []),
        ]);
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setDevices(nextDevices);
        setSessions(nextSessions);
        setRealtimeProviders(nextProviders);
        const activeLive = nextSessions.find(
          (item) => item.status === 'active' || item.status === 'paused_by_human',
        );
        setSelectedSessionId((current) => activeLive?.id ?? current ?? nextSessions[0]?.id ?? null);
        if (activeLive) {
          void loadSessionEvents(activeLive.id, { silent: true });
        }
        const online = nextDevices.filter((item) => item.status === 'active' && item.online);
        setSkydiveDeviceId((current) =>
          online.some((item) => item.id === current) ? current : (online[0]?.id ?? ''),
        );
        setSkydiveProviderId((current) =>
          nextProviders.some((item) => item.id === current)
            ? current
            : (nextProviders[0]?.id ?? ''),
        );
      } catch (error) {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        if (!opts?.silent) setLoadError(desktopDeviceError(error));
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current && !opts?.silent) {
          setLoading(false);
        }
      }
    },
    [loadSessionEvents],
  );

  useEffect(() => {
    mountedRef.current = true;
    void reload();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void reload({ silent: true });
    }, 5000);
    const onVisible = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void reload({ silent: true });
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      mountedRef.current = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [reload]);

  useEffect(() => {
    if (!selectedSessionId) {
      setEvents(null);
      return;
    }
    void loadSessionEvents(selectedSessionId);
  }, [selectedSessionId, loadSessionEvents]);

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createDesktopDevice(trimmed);
      setNewName('');
      setShowAddDevice(false);
      setIssuedToken({ deviceName: created.item.name, token: created.token });
      setCopied(false);
      setDevices((prev) => [
        created.item,
        ...(prev ?? []).filter((item) => item.id !== created.item.id),
      ]);
    } catch (error) {
      setCreateError(desktopDeviceError(error));
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke(deviceId: string) {
    if (revokingId) return;
    setRevokingId(deviceId);
    setRevokeError(null);
    try {
      const result = await revokeDesktopDevice(deviceId);
      setConfirmingRevokeId(null);
      setDevices((prev) =>
        prev ? prev.map((item) => (item.id === deviceId ? result.item : item)) : [result.item],
      );
    } catch (error) {
      setRevokeError(desktopDeviceError(error));
    } finally {
      setRevokingId(null);
    }
  }

  async function handleApprovalDecision(
    sessionId: string,
    approvalId: string,
    presentationHash: string,
    decision: 'approve' | 'deny',
  ) {
    if (decidingApprovalId) return;
    setDecidingApprovalId(approvalId);
    setDecideError(null);
    try {
      await decideDesktopApproval(sessionId, approvalId, {
        presentation_hash: presentationHash,
        decision,
      });
      await loadSessionEvents(sessionId);
    } catch (error) {
      setDecideError(desktopDeviceError(error));
    } finally {
      setDecidingApprovalId(null);
    }
  }

  async function copyIssuedToken() {
    if (!issuedToken) return;
    try {
      await navigator.clipboard.writeText(issuedToken.token);
      setCopied(true);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  async function handleStartSkydive(event: FormEvent) {
    event.preventDefault();
    if (!skydiveDeviceId || !skydiveProviderId || startingSkydive) return;
    setStartingSkydive(true);
    setSkydiveError(null);
    setStartedSkydive(null);
    try {
      const started = await startSkydiveSession({
        device_id: skydiveDeviceId,
        provider_id: skydiveProviderId,
        mode: skydiveMode,
        max_duration_sec: Number(skydiveDurationSec) || 600,
      });
      setStartedSkydive(started);
      setSessions((prev) => [started.session, ...prev.filter((s) => s.id !== started.session.id)]);
      setSelectedSessionId(started.session.id);
    } catch (error) {
      setSkydiveError(desktopDeviceError(error));
    } finally {
      setStartingSkydive(false);
    }
  }

  async function handleEndSession(sessionId: string) {
    if (endingSessionId) return;
    setEndingSessionId(sessionId);
    setEndSessionError(null);
    try {
      const result = await endDesktopSession(sessionId, 'user_stopped');
      setSessions((prev) => prev.map((item) => (item.id === sessionId ? result.session : item)));
      if (startedSkydive?.session.id === sessionId) setStartedSkydive(null);
      await loadSessionEvents(sessionId);
    } catch (error) {
      setEndSessionError(desktopDeviceError(error));
    } finally {
      setEndingSessionId(null);
    }
  }

  const reduced = useReducedContentMotion();
  const activeDevices = devices?.filter((item) => item.status === 'active') ?? [];
  const revokedDevices = devices?.filter((item) => item.status !== 'active') ?? [];
  const onlineDevices = activeDevices.filter((item) => item.online);
  const liveSession =
    sessions.find((item) => item.status === 'active' || item.status === 'paused_by_human') ?? null;
  const recentSessions = sessions.slice(0, 8);
  const pendingApprovals = events ? extractPendingDesktopApprovals(events) : [];
  const addFormVisible = showAddDevice || (devices !== null && activeDevices.length === 0);

  const hintKey =
    realtimeProviders.length === 0
      ? 'no-provider'
      : onlineDevices.length === 0
        ? 'no-device'
        : startedSkydive && liveSession
          ? `live-${liveSession.id}`
          : startingSkydive
            ? 'starting'
            : skydiveMode;

  return (
    <section
      aria-label="Windows 桌面伴侣"
      className="along-stagger min-w-0 max-w-3xl space-y-5 [overflow-wrap:anywhere]"
      data-testid="desktop-pairing-panel"
    >
      {showBackToConnectors && (
        <Button
          render={<WorkspaceLink href="/connectors" />}
          nativeButton={false}
          role="link"
          variant="clear"
          size="sm"
          className="along-control -ml-2 min-h-9 gap-1.5 text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          返回连接应用
        </Button>
      )}

      <PageHeading
        title={headingTitle}
        description="实时语音协同与远程桌面操控。"
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="glass"
              color="default"
              size="icon"
              disabled={loading}
              onClick={() => void reload()}
              aria-label="刷新状态"
              title="刷新"
              className="along-control size-9 rounded-control!"
            >
              <RefreshCw
                className={`size-4 ${loading ? 'along-spinner' : ''}`}
                aria-hidden="true"
              />
            </Button>
            <Button
              type="button"
              variant="glass"
              color="default"
              size="sm"
              onClick={() => setShowAddDevice((prev) => !prev)}
              className="along-control min-h-9 gap-1.5 rounded-control! px-3!"
            >
              <Plus
                className={`size-4 transition-transform duration-200 ${addFormVisible && activeDevices.length > 0 ? 'rotate-45' : ''}`}
                aria-hidden="true"
              />
              配对设备
            </Button>
          </div>
        }
      />

      {loadError ? <ErrorNotice message={loadError} /> : null}
      {decideError ? <ErrorNotice message={decideError} /> : null}

      {/* Pending high-risk approvals surface smoothly at top */}
      <AnimatePresence initial={false}>
        {pendingApprovals.map((approval) => (
          <motion.div
            key={approval.approvalId}
            layout={!reduced}
            initial={reduced ? false : contentStart}
            animate={reduced ? { opacity: 1 } : contentEnter}
            exit={reduced ? { opacity: 0 } : contentExit}
          >
            <DesktopApprovalCard
              approval={approval}
              deciding={decidingApprovalId === approval.approvalId}
              onDecide={(item, decision) =>
                void handleApprovalDecision(
                  item.sessionId,
                  item.approvalId,
                  item.presentationHash,
                  decision,
                )
              }
            />
          </motion.div>
        ))}
      </AnimatePresence>

      {/* Inline add-device pairing form (smooth spring expand/collapse) */}
      <AnimatePresence initial={false}>
        {addFormVisible ? (
          <motion.div
            key="desktop-add-device-form"
            initial={reduced ? false : { opacity: 0, height: 0, y: -6 }}
            animate={{
              opacity: 1,
              height: 'auto',
              y: 0,
              transition: reduced ? instant : softSpring,
            }}
            exit={
              reduced
                ? { opacity: 0 }
                : {
                    opacity: 0,
                    height: 0,
                    y: -6,
                    transition: { duration: 0.18, ease: [0.32, 0.72, 0, 1] },
                  }
            }
            className="overflow-hidden"
          >
            <form
              onSubmit={(e) => void handleCreate(e)}
              className="along-settings-surface space-y-3 rounded-2xl! p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="type-title-sm flex items-center gap-2 text-foreground">
                  <KeyRound className="size-4 text-brand-ink" aria-hidden="true" />
                  配对新设备
                </h2>
                {activeDevices.length > 0 ? (
                  <Button
                    type="button"
                    variant="clear"
                    size="icon"
                    aria-label="关闭"
                    onClick={() => setShowAddDevice(false)}
                    className="along-control size-7 rounded-lg"
                  >
                    <X className="size-4" aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="text"
                  value={newName}
                  maxLength={80}
                  placeholder="输入设备名称（如 我的 Win11）"
                  aria-label="桌面设备名称"
                  onChange={(e) => setNewName(e.target.value)}
                  className="min-w-52 flex-1"
                />
                <Button
                  type="submit"
                  variant="solid"
                  disabled={creating || newName.trim().length === 0}
                  className="along-brand-action along-control min-h-9 rounded-control! px-4!"
                >
                  <Plus className="size-4" aria-hidden="true" />
                  {creating ? '生成中…' : '生成令牌'}
                </Button>
              </div>
              {createError ? <ErrorNotice message={createError} /> : null}
            </form>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {/* One-time issued token banner */}
      <AnimatePresence initial={false}>
        {issuedToken ? (
          <motion.div
            key="desktop-issued-token"
            role="status"
            data-testid="desktop-issued-token-banner"
            initial={reduced ? false : { opacity: 0, y: -8, scale: 0.985 }}
            animate={{
              opacity: 1,
              y: 0,
              scale: 1,
              transition: reduced ? instant : softSpring,
            }}
            exit={reduced ? { opacity: 0 } : contentExit}
            className="space-y-2.5 rounded-2xl border border-brand/40 bg-(--along-selection)/35 p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="type-label-md text-foreground">
                「{issuedToken.deviceName}」一次性配对令牌
              </span>
              <Button
                type="button"
                variant="clear"
                size="icon"
                aria-label="关闭令牌提示"
                onClick={() => setIssuedToken(null)}
                className="along-control size-7 rounded-lg"
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 truncate rounded-xl border border-separator bg-surface px-3 py-2 font-mono text-xs">
                {issuedToken.token}
              </code>
              <Button
                type="button"
                variant="glass"
                size="sm"
                onClick={() => void copyIssuedToken()}
                className="along-control min-h-9 gap-1.5 rounded-control!"
              >
                <span
                  key={copied ? 'copied' : 'copy'}
                  className="along-feedback inline-flex items-center gap-1.5"
                >
                  {copied ? (
                    <Check className="size-3.5 text-brand-ink" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3.5" aria-hidden="true" />
                  )}
                  {copied ? '已复制' : '复制'}
                </span>
              </Button>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {/* Hero Card: Skydive Live Voice & Control */}
      <form
        onSubmit={(e) => void handleStartSkydive(e)}
        className={`along-settings-surface space-y-4 rounded-2xl! p-4 transition-[border-color,box-shadow] duration-300 ${
          liveSession ? 'border-brand/45!' : ''
        }`}
        data-testid="desktop-skydive-console"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span
              className={`inline-flex size-8 items-center justify-center rounded-full bg-(--along-selection)/70 text-brand-ink transition-colors duration-200 ${
                liveSession ? 'along-avatar-live bg-(--along-selection)' : ''
              }`}
            >
              <Radio className="size-4" aria-hidden="true" />
            </span>
            <h2 className="type-title-sm text-foreground">实时语音协同</h2>
            <AnimatePresence initial={false}>
              {liveSession ? (
                <motion.div
                  key="live-session-badge"
                  initial={reduced ? false : { opacity: 0, scale: 0.9 }}
                  animate={{
                    opacity: 1,
                    scale: 1,
                    transition: reduced ? instant : softSpring,
                  }}
                  exit={{ opacity: 0, scale: 0.9, transition: { duration: 0.14 } }}
                >
                  <Badge
                    variant="glass"
                    className="inline-flex items-center gap-1.5 bg-(--along-selection) text-brand-ink"
                  >
                    <span className="along-thinking-bars" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </span>
                    {SESSION_MODE_LABEL[liveSession.mode]} ·{' '}
                    {SESSION_STATUS_LABEL[liveSession.status]}
                  </Badge>
                </motion.div>
              ) : null}
            </AnimatePresence>
          </div>

          <div
            role="radiogroup"
            aria-label="选择 Skydive 模式"
            className="inline-flex rounded-xl border border-separator bg-muted/50 p-0.5"
          >
            {(
              [
                { value: 'skydive_act', label: '语音直控', icon: MousePointerClick },
                { value: 'skydive_guide', label: '屏幕指导', icon: Eye },
              ] as const
            ).map(({ value, label, icon: Icon }) => {
              const active = skydiveMode === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={startingSkydive || Boolean(liveSession)}
                  onClick={() => setSkydiveMode(value)}
                  className={`along-control relative inline-flex cursor-pointer items-center gap-1.5 rounded-[10px] px-3 py-1.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                    active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {active ? (
                    <motion.span
                      layoutId="along-desktop-skydive-mode-pill"
                      transition={reduced ? instant : pillSpring}
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 rounded-[10px] border border-border/70 bg-surface shadow-2xs"
                    />
                  ) : null}
                  <Icon
                    className={`relative z-10 size-3.5 ${active ? 'text-brand-ink' : 'opacity-75'}`}
                    aria-hidden="true"
                  />
                  <span className="relative z-10">{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-3">
          <SelectField
            ariaLabel="选择在线桌面设备"
            placeholder="无在线设备"
            items={onlineDevices.map((d) => ({ value: d.id, label: d.name }))}
            value={skydiveDeviceId}
            disabled={startingSkydive || Boolean(liveSession) || onlineDevices.length === 0}
            onValueChange={setSkydiveDeviceId}
          />
          <SelectField
            ariaLabel="选择实时模型接入"
            placeholder="未配置实时模型"
            items={realtimeProviders.map((p) => ({ value: p.id, label: p.name }))}
            value={skydiveProviderId}
            disabled={startingSkydive || Boolean(liveSession) || realtimeProviders.length === 0}
            onValueChange={setSkydiveProviderId}
          />
          <SelectField
            ariaLabel="选择单次最长时长"
            items={SKYDIVE_DURATION_OPTIONS}
            value={skydiveDurationSec}
            disabled={startingSkydive || Boolean(liveSession)}
            onValueChange={(value) => {
              if (value) setSkydiveDurationSec(value);
            }}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-h-5 text-xs text-muted-foreground">
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={hintKey}
                initial={reduced ? false : { opacity: 0, y: 4 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: reduced ? instant : { duration: 0.18, ease: [0.16, 1, 0.3, 1] },
                }}
                exit={
                  reduced ? { opacity: 0 } : { opacity: 0, y: -4, transition: { duration: 0.12 } }
                }
              >
                {realtimeProviders.length === 0 ? (
                  <WorkspaceLink
                    href="/models"
                    className="along-control text-brand-ink underline underline-offset-4"
                  >
                    先去配置实时模型 →
                  </WorkspaceLink>
                ) : onlineDevices.length === 0 ? (
                  <span>请先启动本机桌面伴侣端</span>
                ) : startingSkydive ? (
                  <span className="along-shimmer-text font-medium">正在连接桌面实时通道…</span>
                ) : liveSession ? (
                  <span className="text-brand-ink">
                    {startedSkydive
                      ? `已连接 · 今日余量 ${Math.floor(startedSkydive.budget.remaining_daily_sec / 60)} 分钟`
                      : liveSession.status === 'paused_by_human'
                        ? '已暂停操控（语音在线）'
                        : '实时会话进行中'}
                  </span>
                ) : (
                  <span>
                    {skydiveMode === 'skydive_act' ? '动鼠即停 · 高危操作需确认' : '仅看屏画圈指引'}
                  </span>
                )}
              </motion.div>
            </AnimatePresence>
          </div>

          <div className="flex items-center gap-2">
            <AnimatePresence mode="wait" initial={false}>
              {liveSession ? (
                <motion.div
                  key="skydive-stop"
                  initial={reduced ? false : { opacity: 0, scale: 0.94 }}
                  animate={{
                    opacity: 1,
                    scale: 1,
                    transition: reduced ? instant : softSpring,
                  }}
                  exit={
                    reduced
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.94, transition: { duration: 0.12 } }
                  }
                >
                  <Button
                    type="button"
                    color="danger"
                    size="sm"
                    disabled={endingSessionId === liveSession.id}
                    onClick={() => void handleEndSession(liveSession.id)}
                    className="along-control min-h-9 gap-1.5 rounded-control! px-4!"
                  >
                    <Square className="size-3.5 fill-current" aria-hidden="true" />
                    {endingSessionId === liveSession.id ? '停止中…' : '停止'}
                  </Button>
                </motion.div>
              ) : (
                <motion.div
                  key="skydive-start"
                  initial={reduced ? false : { opacity: 0, scale: 0.94 }}
                  animate={{
                    opacity: 1,
                    scale: 1,
                    transition: reduced ? instant : softSpring,
                  }}
                  exit={
                    reduced
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.94, transition: { duration: 0.12 } }
                  }
                >
                  <Button
                    type="submit"
                    variant="solid"
                    disabled={startingSkydive || !skydiveDeviceId || !skydiveProviderId}
                    className="along-brand-action along-control min-h-9 gap-1.5 rounded-control! px-4!"
                  >
                    <Radio
                      className={`size-4 ${startingSkydive ? 'along-pulse' : ''}`}
                      aria-hidden="true"
                    />
                    {startingSkydive
                      ? '启动中…'
                      : skydiveMode === 'skydive_act'
                        ? '开始语音直控'
                        : '开始屏幕指导'}
                  </Button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {skydiveError ? <ErrorNotice message={skydiveError} /> : null}
        {endSessionError ? <ErrorNotice message={endSessionError} /> : null}
      </form>

      {/* Paired devices list */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <h2 className="type-label-md text-muted-foreground">我的设备</h2>
          {activeDevices.length > 0 ? (
            <span className="text-xs tabular-nums text-muted-foreground">
              {onlineDevices.length}/{activeDevices.length} 在线
            </span>
          ) : null}
        </div>

        {revokeError ? <ErrorNotice message={revokeError} /> : null}

        {loading && devices === null ? (
          <div
            role="status"
            aria-label="正在加载设备"
            className="along-record-list along-pulse divide-y divide-separator overflow-hidden rounded-2xl!"
          >
            {[0, 1].map((idx) => (
              <div key={idx} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="flex items-center gap-3">
                  <div className="size-9 rounded-xl bg-muted/70" />
                  <div className="space-y-1.5">
                    <div className="h-3.5 w-28 rounded-md bg-muted/70" />
                    <div className="h-2.5 w-12 rounded-md bg-muted/50" />
                  </div>
                </div>
                <div className="size-7 rounded-lg bg-muted/50" />
              </div>
            ))}
          </div>
        ) : null}

        {devices !== null && activeDevices.length === 0 && !loadError ? (
          <EmptyState
            icon={Monitor}
            title="暂无已配对设备"
            description="在上方生成令牌后粘贴到桌面伴侣端即可连接。"
          />
        ) : null}

        {activeDevices.length > 0 ? (
          <ul
            aria-label="已配对桌面设备列表"
            className="along-record-list along-stagger overflow-hidden rounded-2xl!"
          >
            {activeDevices.map((device) => {
              const confirming = confirmingRevokeId === device.id;
              const revoking = revokingId === device.id;
              const isLiveDevice = liveSession?.device_id === device.id;
              return (
                <li
                  key={device.id}
                  data-desktop-device-id={device.id}
                  className="flex items-center justify-between gap-3 px-4 py-3 transition-colors duration-150 hover:bg-muted/30"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div
                      className={`relative flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/70 text-foreground transition-colors ${
                        isLiveDevice
                          ? 'along-avatar-live rounded-full! bg-(--along-selection) text-brand-ink'
                          : ''
                      }`}
                    >
                      <Monitor className="size-4" aria-hidden="true" />
                      {device.online ? (
                        <span className="along-presence-dot absolute! -right-0.5 -bottom-0.5 size-2.5! border-2 border-surface" />
                      ) : (
                        <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-surface bg-muted-foreground/40" />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {device.name}
                        </span>
                        {device.app_version ? (
                          <span className="text-[11px] text-muted-foreground">
                            v{device.app_version}
                          </span>
                        ) : null}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {isLiveDevice ? (
                          <span className="text-brand-ink">协同中</span>
                        ) : device.online ? (
                          '在线'
                        ) : (
                          '离线'
                        )}
                      </p>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <AnimatePresence mode="wait" initial={false}>
                      {confirming ? (
                        <motion.div
                          key="confirm"
                          initial={reduced ? false : { opacity: 0, x: 8 }}
                          animate={{
                            opacity: 1,
                            x: 0,
                            transition: reduced ? instant : softSpring,
                          }}
                          exit={
                            reduced
                              ? { opacity: 0 }
                              : { opacity: 0, x: 8, transition: { duration: 0.12 } }
                          }
                          className="flex items-center gap-1.5"
                        >
                          <Button
                            type="button"
                            color="danger"
                            size="sm"
                            disabled={revoking}
                            onClick={() => void handleRevoke(device.id)}
                            className="along-control rounded-control!"
                          >
                            {revoking ? '解绑中…' : '确认解绑'}
                          </Button>
                          <Button
                            type="button"
                            variant="clear"
                            size="sm"
                            disabled={revoking}
                            onClick={() => setConfirmingRevokeId(null)}
                            className="along-control rounded-control!"
                          >
                            取消
                          </Button>
                        </motion.div>
                      ) : (
                        <motion.div
                          key="trigger"
                          initial={reduced ? false : { opacity: 0, scale: 0.92 }}
                          animate={{
                            opacity: 1,
                            scale: 1,
                            transition: reduced ? instant : { duration: 0.15 },
                          }}
                          exit={{ opacity: 0, scale: 0.92, transition: { duration: 0.1 } }}
                        >
                          <Button
                            type="button"
                            variant="clear"
                            size="icon"
                            disabled={Boolean(revokingId)}
                            aria-label={`解绑 ${device.name}`}
                            title="解绑设备"
                            onClick={() => {
                              setRevokeError(null);
                              setConfirmingRevokeId(device.id);
                            }}
                            className="along-control size-8 rounded-lg text-muted-foreground hover:text-destructive"
                          >
                            <Trash2 className="size-4" aria-hidden="true" />
                          </Button>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}

        {revokedDevices.length > 0 ? (
          <details className="along-disclosure px-1 text-xs text-muted-foreground">
            <summary className="along-control cursor-pointer select-none py-1 hover:text-foreground">
              已解绑设备（{revokedDevices.length}）
            </summary>
            <ul className="mt-1.5 space-y-1 pl-2">
              {revokedDevices.map((d) => (
                <li key={d.id} className="flex items-center justify-between gap-2">
                  <span>{d.name}</span>
                  {d.revoked_at ? (
                    <time dateTime={d.revoked_at} className="tabular-nums">
                      {formatFrozenUtc(d.revoked_at)}
                    </time>
                  ) : null}
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>

      {/* Collapsible recent session history (smooth native disclosure + gliding session pills) */}
      {recentSessions.length > 0 ? (
        <details className="along-disclosure group along-settings-surface rounded-2xl!">
          <summary className="along-control flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-sm font-medium text-foreground">
            <span className="flex items-center gap-2">
              <History className="size-4 text-muted-foreground" aria-hidden="true" />
              最近记录
              <span className="text-xs font-normal tabular-nums text-muted-foreground">
                ({sessions.length})
              </span>
            </span>
            <ChevronDown
              className="size-4 text-muted-foreground transition-transform duration-200 group-open:rotate-180"
              aria-hidden="true"
            />
          </summary>

          <div className="space-y-3 border-t border-separator px-4 py-3">
            <div className="flex flex-wrap gap-1.5">
              {recentSessions.map((session) => {
                const selected = session.id === selectedSessionId;
                return (
                  <button
                    key={session.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setSelectedSessionId(session.id)}
                    className={`along-control relative inline-flex h-7 cursor-pointer items-center rounded-lg px-2.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring ${
                      selected
                        ? 'text-foreground'
                        : 'border border-separator/70 bg-muted/35 text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {selected ? (
                      <motion.span
                        layoutId="along-desktop-session-pill"
                        transition={reduced ? instant : pillSpring}
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 rounded-lg border border-brand/35 bg-(--along-selection) shadow-2xs"
                      />
                    ) : null}
                    <span className="relative z-10">
                      {SESSION_MODE_LABEL[session.mode]} · {SESSION_STATUS_LABEL[session.status]}
                    </span>
                  </button>
                );
              })}
            </div>

            {eventsError ? <ErrorNotice message={eventsError} /> : null}
            {eventsLoading ? (
              <div
                role="status"
                aria-label="正在读取记录"
                className="along-pulse space-y-2 rounded-xl border border-separator/80 bg-muted/20 p-3"
              >
                <div className="h-3.5 w-3/4 rounded-md bg-muted/70" />
                <div className="h-3.5 w-1/2 rounded-md bg-muted/60" />
              </div>
            ) : events && events.length > 0 ? (
              <ol
                key={selectedSessionId ?? 'events'}
                aria-label="桌面操作审计时间线"
                className="along-panel-switch along-stagger divide-y divide-separator rounded-xl border border-separator/80 bg-muted/20"
              >
                {events.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs transition-colors duration-150 hover:bg-muted/35"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge variant="glass" className="shrink-0">
                        {EVENT_KIND_LABEL[item.kind]}
                      </Badge>
                      <span className="truncate text-foreground">{summarizeEventLine(item)}</span>
                    </div>
                    <time
                      dateTime={item.created_at}
                      className="shrink-0 tabular-nums text-[11px] text-muted-foreground"
                    >
                      {formatFrozenUtc(item.created_at)}
                    </time>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="along-reveal text-xs text-muted-foreground">暂无操作记录。</p>
            )}
          </div>
        </details>
      ) : null}
    </section>
  );
}
