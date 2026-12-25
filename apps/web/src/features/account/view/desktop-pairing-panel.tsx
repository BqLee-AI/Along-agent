'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowLeft, Check, Copy, Monitor, Plus, Radio, RefreshCw, Square } from 'lucide-react';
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
import { Select } from '@lorelum/lumen-ui/components/select';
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
  parseAppScopeInput,
  revokeDesktopDevice,
  startSkydiveSession,
} from '../model/desktop-devices';

const EVENT_KIND_LABEL: Record<DesktopActionEventView['kind'], string> = {
  action: '动作执行',
  overlay: '屏幕标注',
  approval_wait: '冻结审批',
  human_takeover: '人工夺权',
  blocked: '安全阻断',
  session_end: '会话结束',
};

const SESSION_STATUS_LABEL: Record<DesktopSessionView['status'], string> = {
  active: '控制中',
  paused_by_human: '人工接管暂停',
  ended: '已结束',
  revoked: '已吊销',
};

const SESSION_MODE_LABEL: Record<DesktopSessionView['mode'], string> = {
  turn_based: '回合制',
  skydive_guide: '实时指导',
  skydive_act: '实时直控',
};

const SKYDIVE_MODE_OPTIONS = [
  { value: 'skydive_guide', label: '实时指导（只看不控 · 画圈指引）' },
  { value: 'skydive_act', label: '实时直控（语音操控 · 高危需确认）' },
];

const SKYDIVE_DURATION_OPTIONS = [
  { value: '300', label: '5 分钟（300 秒）' },
  { value: '600', label: '10 分钟（600 秒 · 默认）' },
  { value: '1200', label: '20 分钟（1200 秒）' },
];

export function DesktopPairingPanel({
  showBackToConnectors = false,
}: {
  showBackToConnectors?: boolean;
}) {
  const loadSeqRef = useRef(0);
  const [devices, setDevices] = useState<DesktopDeviceView[] | null>(null);
  const [sessions, setSessions] = useState<DesktopSessionView[]>([]);
  const [realtimeProviders, setRealtimeProviders] = useState<ProviderView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [skydiveDeviceId, setSkydiveDeviceId] = useState('');
  const [skydiveProviderId, setSkydiveProviderId] = useState('');
  const [skydiveMode, setSkydiveMode] = useState<'skydive_guide' | 'skydive_act'>('skydive_guide');
  const [skydiveAppScope, setSkydiveAppScope] = useState('');
  const [skydiveDurationSec, setSkydiveDurationSec] = useState('600');
  const [startingSkydive, setStartingSkydive] = useState(false);
  const [skydiveError, setSkydiveError] = useState<string | null>(null);
  const [startedSkydive, setStartedSkydive] = useState<DesktopSkydiveSessionResponse | null>(null);
  const [endingSessionId, setEndingSessionId] = useState<string | null>(null);
  const [endSessionError, setEndSessionError] = useState<string | null>(null);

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

  const reload = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [nextDevices, nextSessions, nextProviders] = await Promise.all([
        listDesktopDevices(),
        listDesktopSessions(),
        listRealtimeDesktopProviders().catch(() => []),
      ]);
      if (seq !== loadSeqRef.current) return;
      setDevices(nextDevices);
      setSessions(nextSessions);
      setRealtimeProviders(nextProviders);
      setSelectedSessionId((current) => current ?? nextSessions[0]?.id ?? null);
      const online = nextDevices.filter((item) => item.status === 'active' && item.online);
      setSkydiveDeviceId((current) =>
        online.some((item) => item.id === current) ? current : (online[0]?.id ?? ''),
      );
      setSkydiveProviderId((current) =>
        nextProviders.some((item) => item.id === current) ? current : (nextProviders[0]?.id ?? ''),
      );
    } catch (error) {
      if (seq !== loadSeqRef.current) return;
      setLoadError(desktopDeviceError(error));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  const loadSessionEvents = useCallback(async (sessionId: string) => {
    setEventsLoading(true);
    setEventsError(null);
    try {
      const items = await listDesktopSessionEvents(sessionId);
      setEvents(items);
    } catch (error) {
      setEventsError(desktopDeviceError(error));
    } finally {
      setEventsLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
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
      const scope = skydiveMode === 'skydive_act' ? parseAppScopeInput(skydiveAppScope) : [];
      const started = await startSkydiveSession({
        device_id: skydiveDeviceId,
        provider_id: skydiveProviderId,
        mode: skydiveMode,
        ...(scope.length > 0 ? { app_scope: scope } : {}),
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
      await loadSessionEvents(sessionId);
    } catch (error) {
      setEndSessionError(desktopDeviceError(error));
    } finally {
      setEndingSessionId(null);
    }
  }

  const activeCount = devices?.filter((item) => item.status === 'active').length ?? 0;
  const onlineDevices = devices?.filter((item) => item.status === 'active' && item.online) ?? [];
  const selectedSession = sessions.find((item) => item.id === selectedSessionId) ?? null;
  const pendingApprovals = events ? extractPendingDesktopApprovals(events) : [];

  return (
    <section
      aria-labelledby="desktop-companion-pairing-title"
      className="min-w-0 max-w-3xl space-y-6 [overflow-wrap:anywhere]"
      data-testid="desktop-pairing-panel"
    >
      {showBackToConnectors && (
        <Button
          render={<WorkspaceLink href="/connectors" />}
          nativeButton={false}
          role="link"
          variant="clear"
          size="sm"
          className="-ml-2 min-h-9 gap-1.5 text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          返回连接应用
        </Button>
      )}

      <PageHeading
        title="Windows 桌面伴侣"
        description="配对本机 Windows 托盘伴侣端以启用回合制桌面操控（desktop_use）。伴侣端平时静默不录屏，仅在明确任务期间按需唤醒；吊销后立即断连。"
        actions={
          <Button
            type="button"
            variant="glass"
            color="default"
            size="sm"
            disabled={loading}
            onClick={() => void reload()}
            className="gap-1.5 rounded-control!"
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        }
      />

      {/* Pair new Windows desktop device */}
      <form
        onSubmit={(e) => void handleCreate(e)}
        className="space-y-3 rounded-2xl border border-separator bg-surface p-4"
      >
        <div className="space-y-1">
          <h2 id="desktop-companion-pairing-title" className="type-title-sm text-foreground">
            签发新设备配对令牌
          </h2>
          <p className="type-body-sm text-muted-foreground">
            令牌以 <code>along_dsk_</code>{' '}
            开头，与浏览器扩展令牌物理隔离；明文仅展示一次，请粘贴到本机桌面伴侣端配置中。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="text"
            value={newName}
            maxLength={80}
            placeholder="例如：公司 Windows 笔记本"
            aria-label="桌面设备名称"
            onChange={(e) => setNewName(e.target.value)}
            className="min-w-56 flex-1"
          />
          <Button
            type="submit"
            variant="solid"
            disabled={creating || newName.trim().length === 0}
            className="along-brand-action min-h-9 rounded-control! px-4!"
          >
            <Plus className="size-4" aria-hidden="true" />
            {creating ? '签发中…' : '签发配对令牌'}
          </Button>
        </div>
        {createError ? <ErrorNotice message={createError} /> : null}
      </form>

      {issuedToken ? (
        <div
          role="status"
          data-testid="desktop-issued-token-banner"
          className="space-y-2 rounded-2xl border border-brand/40 bg-(--along-selection)/40 p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="type-title-sm text-foreground">
              已为「{issuedToken.deviceName}」生成一次性令牌（关闭后不可再查看）
            </span>
            <Button type="button" variant="clear" size="sm" onClick={() => setIssuedToken(null)}>
              我已保存
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="flex-1 break-all rounded-lg border border-separator bg-surface px-3 py-2 font-mono text-xs">
              {issuedToken.token}
            </code>
            <Button
              type="button"
              variant="glass"
              size="sm"
              onClick={() => void copyIssuedToken()}
              className="gap-1.5 rounded-control!"
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copied ? '已复制' : '复制令牌'}
            </Button>
          </div>
        </div>
      ) : null}

      {/* Paired devices list */}
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <h2 className="type-title-sm text-foreground">已配对桌面设备</h2>
          {devices !== null && (
            <span className="type-label-sm rounded-full bg-muted px-2.5 py-0.5 text-muted-foreground">
              有效 {activeCount}
            </span>
          )}
        </div>

        {loadError ? <ErrorNotice message={loadError} /> : null}
        {revokeError ? <ErrorNotice message={revokeError} /> : null}

        {loading && devices === null ? (
          <p role="status" className="type-body-sm text-muted-foreground">
            正在读取已配对桌面设备…
          </p>
        ) : null}

        {devices !== null && devices.length === 0 && !loadError ? (
          <EmptyState
            title="还没有已配对的 Windows 桌面设备"
            description="在上方输入设备名称签发配对令牌，再启动本机桌面伴侣端即可接入。"
          >
            <Monitor className="size-5 text-muted-foreground" aria-hidden="true" />
          </EmptyState>
        ) : null}

        {devices && devices.length > 0 ? (
          <ul
            aria-label="已配对桌面设备列表"
            className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface"
          >
            {devices.map((device) => {
              const active = device.status === 'active';
              const confirming = confirmingRevokeId === device.id;
              const revoking = revokingId === device.id;
              return (
                <li
                  key={device.id}
                  data-desktop-device-id={device.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="type-title-sm text-foreground">{device.name}</span>
                      <Badge
                        variant="glass"
                        className={
                          active && device.online
                            ? 'bg-(--along-selection) text-brand-ink'
                            : undefined
                        }
                      >
                        {!active ? '已吊销' : device.online ? '在线' : '离线'}
                      </Badge>
                      {device.app_version ? (
                        <span className="type-label-sm text-muted-foreground">
                          v{device.app_version}
                        </span>
                      ) : null}
                    </div>
                    <p className="type-body-sm tabular-nums text-muted-foreground">
                      创建于{' '}
                      <time dateTime={device.created_at}>{formatFrozenUtc(device.created_at)}</time>
                      {' · '}
                      最近心跳：
                      {device.last_seen_at ? (
                        <time dateTime={device.last_seen_at}>
                          {formatFrozenUtc(device.last_seen_at)}
                        </time>
                      ) : (
                        '尚未连接'
                      )}
                      {device.revoked_at ? (
                        <>
                          {' · '}吊销于{' '}
                          <time dateTime={device.revoked_at}>
                            {formatFrozenUtc(device.revoked_at)}
                          </time>
                        </>
                      ) : null}
                    </p>
                  </div>
                  {active ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {confirming ? (
                        <>
                          <Button
                            type="button"
                            color="danger"
                            size="sm"
                            disabled={revoking}
                            onClick={() => void handleRevoke(device.id)}
                            className="rounded-control!"
                          >
                            {revoking ? '吊销中…' : '确认吊销'}
                          </Button>
                          <Button
                            type="button"
                            variant="clear"
                            size="sm"
                            disabled={revoking}
                            onClick={() => setConfirmingRevokeId(null)}
                            className="rounded-control!"
                          >
                            取消
                          </Button>
                        </>
                      ) : (
                        <Button
                          type="button"
                          variant="glass"
                          size="sm"
                          disabled={Boolean(revokingId)}
                          onClick={() => {
                            setRevokeError(null);
                            setConfirmingRevokeId(device.id);
                          }}
                          className="rounded-control!"
                        >
                          吊销
                        </Button>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>

      {/* Skydive realtime voice + overlay coaching / direct-act console */}
      <form
        onSubmit={(e) => void handleStartSkydive(e)}
        className="space-y-3 rounded-2xl border border-separator bg-surface p-4"
        data-testid="desktop-skydive-console"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-1">
            <h2 className="type-title-sm flex items-center gap-1.5 text-foreground">
              <Radio className="size-4 text-brand-ink" aria-hidden="true" />
              实时语音协同（Skydive）
            </h2>
            <p className="type-body-sm text-muted-foreground">
              {skydiveMode === 'skydive_guide'
                ? '实时指导模式：语音对话结合屏幕透明高亮标注，双端硬禁一切键鼠注入，受单次与每日累计时长上限保护。'
                : '实时直控模式：允许语音驱动归一化桌面操作；高危动作与跨应用自动暂停等待确认，物理动鼠标 0ms 立即夺权。'}
            </p>
          </div>
          {realtimeProviders.length === 0 ? (
            <Button
              render={<WorkspaceLink href="/models" />}
              nativeButton={false}
              role="link"
              variant="glass"
              size="sm"
              className="rounded-control!"
            >
              前往配置实时模型
            </Button>
          ) : null}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Select
            items={SKYDIVE_MODE_OPTIONS}
            value={skydiveMode}
            disabled={startingSkydive}
            onValueChange={(value) => {
              if (value === 'skydive_guide' || value === 'skydive_act') setSkydiveMode(value);
            }}
          >
            <Select.Trigger aria-label="选择 Skydive 模式" className="w-full" variant="flat">
              <Select.Value />
            </Select.Trigger>
            <Select.Content className="!bg-popover">
              {SKYDIVE_MODE_OPTIONS.map((opt) => (
                <Select.Item key={opt.value} value={opt.value}>
                  {opt.label}
                </Select.Item>
              ))}
            </Select.Content>
          </Select>

          <Select
            items={SKYDIVE_DURATION_OPTIONS}
            value={skydiveDurationSec}
            disabled={startingSkydive}
            onValueChange={(value) => {
              if (value) setSkydiveDurationSec(value);
            }}
          >
            <Select.Trigger aria-label="选择单次最长时长" className="w-full" variant="flat">
              <Select.Value />
            </Select.Trigger>
            <Select.Content className="!bg-popover">
              {SKYDIVE_DURATION_OPTIONS.map((opt) => (
                <Select.Item key={opt.value} value={opt.value}>
                  {opt.label}
                </Select.Item>
              ))}
            </Select.Content>
          </Select>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Select
            items={onlineDevices.map((d) => ({ value: d.id, label: d.name }))}
            value={skydiveDeviceId}
            disabled={startingSkydive || onlineDevices.length === 0}
            onValueChange={(value) => setSkydiveDeviceId(value ?? '')}
          >
            <Select.Trigger aria-label="选择在线桌面设备" className="w-full" variant="flat">
              <Select.Value placeholder="无在线设备" />
            </Select.Trigger>
            <Select.Content className="!bg-popover">
              {onlineDevices.map((d) => (
                <Select.Item key={d.id} value={d.id}>
                  {d.name}
                </Select.Item>
              ))}
            </Select.Content>
          </Select>

          <Select
            items={realtimeProviders.map((p) => ({
              value: p.id,
              label: `${p.name} (${p.realtime_protocol === 'gemini_live_ws' ? 'Gemini Live' : 'OpenAI Realtime'})`,
            }))}
            value={skydiveProviderId}
            disabled={startingSkydive || realtimeProviders.length === 0}
            onValueChange={(value) => setSkydiveProviderId(value ?? '')}
          >
            <Select.Trigger aria-label="选择实时模型接入" className="w-full" variant="flat">
              <Select.Value placeholder="未配置实时接入" />
            </Select.Trigger>
            <Select.Content className="!bg-popover">
              {realtimeProviders.map((p) => (
                <Select.Item key={p.id} value={p.id}>
                  {p.name} (
                  {p.realtime_protocol === 'gemini_live_ws' ? 'Gemini Live' : 'OpenAI Realtime'})
                </Select.Item>
              ))}
            </Select.Content>
          </Select>
        </div>

        {skydiveMode === 'skydive_act' ? (
          <Input
            type="text"
            value={skydiveAppScope}
            maxLength={256}
            placeholder="可选允许应用白名单（逗号分隔，如 notepad.exe, excel.exe；留空则按风险规则拦截）"
            aria-label="允许直接操控的应用范围"
            disabled={startingSkydive}
            onChange={(e) => setSkydiveAppScope(e.target.value)}
          />
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="type-label-sm text-muted-foreground">
            {onlineDevices.length === 0
              ? '请先在本机启动已配对的桌面伴侣端。'
              : realtimeProviders.length === 0
                ? '请先在模型设置中启用 OpenAI Realtime WS 或 Gemini Live WS。'
                : '启动后将独占所选设备租约，随时可在本页、悬浮条或热键一键停止。'}
          </span>
          <Button
            type="submit"
            variant="solid"
            disabled={startingSkydive || !skydiveDeviceId || !skydiveProviderId}
            className="along-brand-action min-h-9 rounded-control! px-4!"
          >
            <Radio className="size-4" aria-hidden="true" />
            {startingSkydive
              ? '启动中…'
              : skydiveMode === 'skydive_act'
                ? '启动实时直控'
                : '启动实时指导'}
          </Button>
        </div>

        {skydiveError ? <ErrorNotice message={skydiveError} /> : null}
        {startedSkydive ? (
          <p role="status" className="type-body-sm text-brand-ink">
            已启动{SESSION_MODE_LABEL[startedSkydive.session.mode]}（
            {startedSkydive.protocol === 'gemini_live_ws' ? 'Gemini Live WS' : 'OpenAI Realtime WS'}
            ），单次上限 {startedSkydive.budget.max_duration_sec} 秒，今日剩余配额{' '}
            {startedSkydive.budget.remaining_daily_sec} 秒。
          </p>
        ) : null}
      </form>

      {/* Pending frozen approvals & sanitized audit timeline */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="type-title-sm text-foreground">桌面会话与脱敏审计回放</h2>
          <span className="type-label-sm text-muted-foreground">
            只追加审计账，不含原始截图与输入明文
          </span>
        </div>

        {sessions.length === 0 ? (
          <p className="type-body-sm text-muted-foreground">暂无桌面控制会话记录。</p>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-2">
                {sessions.map((session) => {
                  const selected = session.id === selectedSessionId;
                  return (
                    <Button
                      key={session.id}
                      type="button"
                      variant={selected ? 'solid' : 'glass'}
                      size="sm"
                      onClick={() => setSelectedSessionId(session.id)}
                      className="rounded-control!"
                    >
                      {SESSION_MODE_LABEL[session.mode]} · {SESSION_STATUS_LABEL[session.status]} ·
                      代次 {session.control_generation} · {formatFrozenUtc(session.started_at)}
                    </Button>
                  );
                })}
              </div>
              {selectedSession &&
              (selectedSession.status === 'active' ||
                selectedSession.status === 'paused_by_human') ? (
                <Button
                  type="button"
                  color="danger"
                  size="sm"
                  disabled={endingSessionId === selectedSession.id}
                  onClick={() => void handleEndSession(selectedSession.id)}
                  className="gap-1.5 rounded-control!"
                >
                  <Square className="size-3" aria-hidden="true" />
                  {endingSessionId === selectedSession.id ? '结束中…' : '结束当前会话'}
                </Button>
              ) : null}
            </div>

            {endSessionError ? <ErrorNotice message={endSessionError} /> : null}
            {decideError ? <ErrorNotice message={decideError} /> : null}

            {/* Frozen approval cards */}
            {pendingApprovals.map((approval) => (
              <DesktopApprovalCard
                key={approval.approvalId}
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
            ))}

            {eventsError ? <ErrorNotice message={eventsError} /> : null}
            {eventsLoading ? (
              <p role="status" className="type-body-sm text-muted-foreground">
                正在读取脱敏审计事件…
              </p>
            ) : null}

            {events && events.length > 0 ? (
              <ol
                aria-label="桌面操作审计时间线"
                className="divide-y divide-separator overflow-hidden rounded-2xl border border-separator bg-surface"
              >
                {events.map((item) => (
                  <li key={item.id} className="space-y-1 px-4 py-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-muted-foreground">#{item.seq}</span>
                        <Badge variant="glass">{EVENT_KIND_LABEL[item.kind]}</Badge>
                        <span className="font-medium text-foreground">{item.outcome}</span>
                        {item.foreground_app ? (
                          <span className="text-muted-foreground">({item.foreground_app})</span>
                        ) : null}
                      </div>
                      <time
                        dateTime={item.created_at}
                        className="tabular-nums text-muted-foreground"
                      >
                        {formatFrozenUtc(item.created_at)}
                      </time>
                    </div>
                    {Object.keys(item.summary).length > 0 ? (
                      <p className="font-mono text-[11px] text-muted-foreground">
                        {JSON.stringify(item.summary)}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ol>
            ) : !eventsLoading && selectedSessionId ? (
              <p className="type-body-sm text-muted-foreground">该会话尚无审计事件。</p>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}
