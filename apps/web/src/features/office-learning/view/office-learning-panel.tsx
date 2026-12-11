'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@lorelum/lumen-ui/components/button';
import { DisconnectConfirmation } from '@/features/capabilities/view/connection-card';
import {
  officeLearningApi,
  type DeviceAttempt,
  type OfficeStatus,
  type Purpose,
  type RootKind,
  type RootPage,
} from '../model/office-learning';

const purposes = ['documents', 'calendar'] as const;
const purposeLabel = { documents: '办公资料', calendar: '飞书主日历' };
const grants = {
  disconnected: '未连接',
  connected: '已授权',
  reconnect: '授权已失效，需重新连接',
  permission_denied: '飞书权限不足，需重新授权',
};
const kinds = { wiki: '知识空间', drive: '云盘文件夹', calendar: '主日历' };
const rootStatus = {
  pending: '等待后台读取',
  scanning: '正在发现和读取资料',
  ready: '最近一次检查已完成',
  partial: '部分资料未能读取',
  permission_denied: '权限不足或范围已不存在',
  temporary_failure: '暂时无法检查，后台会重试',
};
const coverageStatus = {
  read: '读取成功',
  unsupported: '不支持读取',
  permission_denied: '权限不足或已不存在',
  temporary_failure: '暂时读取失败',
  too_large: '超出读取大小限制',
};
const formatNames: Record<string, string> = {
  docx_plain_text: '新版飞书文档的文字段落（Docx）',
  docx: '新版飞书文档',
  calendar_primary_14_days: '主日历近期日程（14 天）',
  calendar: '主日历日程',
  doc: '旧版飞书文档',
  sheet: '电子表格',
  bitable: '多维表格',
  slides: '幻灯片',
  mindnote: '思维笔记',
  file: '普通文件',
  shortcut: '快捷方式',
  docx_embedded_resources: 'Docx 内嵌资源及同步引用',
};
const oauthNotices: Record<string, string> = {
  connected: '本人授权已完成。连接办公资料后，请选择知识空间或云盘文件夹。',
  denied: '已取消飞书授权，已有连接不变。',
  expired: '授权请求已过期，或当前 Along 登录会话已改变。请回到这里重新连接。',
  wrong_identity:
    '本 Along 账号已绑定另一个飞书身份。请使用已绑定的本人账号，或先断开其所有本人授权。',
  permission_denied: '飞书未授予必要的只读或离线访问权限。请检查租户应用的权限，再重新连接。',
  temporary_failure: '飞书暂时无法完成授权，请稍后重试。',
};

type Picker = { kind: RootKind; path: { id: string; title: string }[]; page: RootPage };
type Confirmation =
  | { type: 'disconnect'; purpose: Purpose }
  | { type: 'remove'; id: string; title: string };

export function OfficeLearningPanel() {
  const [status, setStatus] = useState<OfficeStatus>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [picker, setPicker] = useState<Picker>();
  const [confirm, setConfirm] = useState<Confirmation>();
  const [device, setDevice] = useState<{ purpose: Purpose; attempt?: DeviceAttempt }>();
  const deviceController = useRef<AbortController | null>(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const url = new URL(window.location.href);
    const result = url.searchParams.get('office_oauth');
    if (!result) return;
    if (Object.hasOwn(oauthNotices, result)) setNotice(oauthNotices[result]!);
    url.searchParams.delete('office_oauth');
    window.history.replaceState(window.history.state, '', url);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let interval: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const data = await officeLearningApi.status(controller.signal);
        if (controller.signal.aborted) return;
        setStatus(data);
        if (data.connections.documents.state !== 'connected') setPicker(undefined);
      } catch (cause) {
        if (!controller.signal.aborted) {
          setStatus(undefined);
          setPicker(undefined);
          setError(cause instanceof Error ? cause.message : '无法查看飞书授权状态。');
        }
      } finally {
        if (!controller.signal.aborted) interval = setTimeout(() => void load(), 12_000);
      }
    }
    void load();
    return () => {
      controller.abort();
      clearTimeout(interval);
    };
  }, [refresh]);

  useEffect(() => () => deviceController.current?.abort(), []);

  function stopDeviceAuthorization() {
    deviceController.current?.abort();
    deviceController.current = null;
    setDevice(undefined);
  }

  async function startDeviceAuthorization(purpose: Purpose) {
    stopDeviceAuthorization();
    const controller = new AbortController();
    deviceController.current = controller;
    const { signal } = controller;
    setDevice({ purpose });
    setError('');
    setNotice('');

    function finish(result: keyof typeof oauthNotices) {
      if (signal.aborted) return;
      stopDeviceAuthorization();
      setNotice(
        result === 'connected' && purpose === 'calendar'
          ? '飞书主日历的本人授权已完成。'
          : oauthNotices[result]!,
      );
      if (result === 'connected') setRefresh((current) => current + 1);
    }

    try {
      const attempt = await officeLearningApi.startDevice(purpose, signal);
      if (signal.aborted) return;
      // Use the server's remaining lifetime even when the device clock is skewed.
      if (!attempt.remainingMs) return finish('expired');
      setDevice({ purpose, attempt });

      let pollTimer: ReturnType<typeof setTimeout>;
      const expiryTimer = setTimeout(() => finish('expired'), attempt.remainingMs);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(pollTimer);
          clearTimeout(expiryTimer);
        },
        { once: true },
      );

      function schedule(seconds: number) {
        pollTimer = setTimeout(() => void check(), seconds * 1000);
      }

      async function check() {
        if (signal.aborted) return;
        try {
          const { status, retryAfterSeconds } = await officeLearningApi.checkDevice(
            attempt.attemptId,
            signal,
          );
          if (signal.aborted) return;
          if (status === 'pending' || (status === 'temporary_failure' && retryAfterSeconds)) {
            schedule(retryAfterSeconds ?? attempt.intervalSeconds);
          } else {
            finish(status);
          }
        } catch {
          finish('temporary_failure');
        }
      }

      schedule(attempt.intervalSeconds);
    } catch {
      finish('temporary_failure');
    }
  }

  async function act(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败，请重试。');
    } finally {
      setBusy(false);
    }
  }
  function browse(kind: RootKind, path: Picker['path'] = [], after?: string) {
    return act(async () => {
      const next = await officeLearningApi.browse(kind, path.at(-1)?.id, after);
      setPicker((previous) => ({
        kind,
        path,
        page:
          after && previous
            ? {
                items: [
                  ...previous.page.items,
                  ...next.items.filter(
                    ({ id }) => !previous.page.items.some((item) => item.id === id),
                  ),
                ],
                next: next.next,
              }
            : next,
      }));
    });
  }
  function confirmChange(change: Confirmation) {
    return act(async () => {
      if (change.type === 'disconnect') {
        if (device?.purpose === change.purpose) stopDeviceAuthorization();
        const result = await officeLearningApi.disconnect(change.purpose);
        setPicker(undefined);
        setNotice(
          result.upstreamRevoked === false
            ? 'Along 已断开并停止使用此来源，但未能确认飞书端撤销。若要撤销飞书侧授权，请在飞书授权管理中操作。'
            : `已断开${purposeLabel[change.purpose]}。`,
        );
      } else {
        await officeLearningApi.remove(change.id);
        setNotice(`已移出「${change.title}」，不再使用仅由此范围支持的资料。`);
      }
      setConfirm(undefined);
      setRefresh((current) => current + 1);
    });
  }

  return (
    <section
      aria-labelledby="office-learning-heading"
      className="along-settings-surface space-y-4 p-4 sm:p-5"
      aria-busy={busy}
    >
      <header className="space-y-1">
        <h2 id="office-learning-heading" className="type-title-sm">
          连接我的飞书
        </h2>
        <p className="type-body-sm text-muted-foreground">
          使用本人身份，只读访问你在 Along 选择的范围。关页后仍会更新，用于账号共享记忆和本人 Bot
          的主动服务。本人资料授权与机器人连接各自独立。
        </p>
      </header>
      <div className="space-y-1" role="status" aria-live="polite">
        {notice && <p className="type-body-sm">{notice}</p>}
        {!status && !error && (
          <p className="type-body-sm text-muted-foreground">正在检查本人授权…</p>
        )}
      </div>
      {error && (
        <p role="alert" className="along-feedback type-body-sm">
          {error}
        </p>
      )}
      {!status && error && (
        <Button
          type="button"
          size="sm"
          variant="glass"
          onClick={() => {
            setError('');
            setRefresh((n) => n + 1);
          }}
        >
          重新检查授权
        </Button>
      )}
      {status && (
        <>
          {!status.configured && (
            <p className="type-body-sm text-muted-foreground">
              当前部署未配置本人授权。已有范围仍可移除。
            </p>
          )}
          <div className="divide-y divide-border">
            {purposes.map((purpose) => {
              const connection = status.connections[purpose];
              return (
                <div
                  key={purpose}
                  className="flex flex-wrap items-start justify-between gap-3 py-3"
                >
                  <div className="min-w-0 space-y-1">
                    <h3 className="type-body-sm font-medium">{purposeLabel[purpose]}</h3>
                    <p className="type-body-sm text-muted-foreground">
                      {status.configured
                        ? grants[connection.state]
                        : connection.name
                          ? '当前不可用'
                          : '未连接'}
                      {connection.name && ` · ${connection.name}`}
                    </p>
                    {purpose === 'calendar' && (
                      <p className="type-body-sm text-muted-foreground">
                        独立授权，仅查看主日历近期日程；不订阅其他人的日历，不创建或修改日程。
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {status.configured && connection.state !== 'connected' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="glass"
                        disabled={busy || (device?.purpose === purpose && !device.attempt)}
                        onClick={() => void startDeviceAuthorization(purpose)}
                      >
                        {device?.purpose === purpose
                          ? device.attempt
                            ? '重新获取验证码'
                            : '正在获取验证码…'
                          : `使用验证码${connection.state === 'disconnected' ? '' : '重新'}授权${purposeLabel[purpose]}`}
                      </Button>
                    )}
                    {status.configured && connection.state !== 'connected' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="clear"
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            stopDeviceAuthorization();
                            const { authorizationUrl } = await officeLearningApi.authorize(purpose);
                            window.location.assign(authorizationUrl);
                          })
                        }
                      >
                        {connection.state === 'disconnected'
                          ? `网页授权${purposeLabel[purpose]}`
                          : `网页重新授权${purposeLabel[purpose]}`}
                      </Button>
                    )}
                    {connection.state !== 'disconnected' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="clear"
                        disabled={busy}
                        onClick={() => setConfirm({ type: 'disconnect', purpose })}
                      >
                        断开{purposeLabel[purpose]}
                      </Button>
                    )}
                  </div>
                  {device?.purpose === purpose && device.attempt && (
                    <div className="w-full space-y-2 rounded-lg border border-border p-3">
                      <p className="type-body-sm">
                        验证码：<code className="font-medium">{device.attempt.userCode}</code>
                      </p>
                      <p className="type-body-sm text-muted-foreground">
                        有效期至{' '}
                        <time dateTime={device.attempt.expiresAt}>{device.attempt.expiresAt}</time>
                      </p>
                      <a
                        className="inline-block type-body-sm underline"
                        href={device.attempt.verificationUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        打开飞书验证页（新标签页）
                      </a>
                      <p role="status" className="type-body-sm text-muted-foreground">
                        请在飞书输入上方验证码并确认授权；此处将自动更新。
                      </p>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {status.configured && status.connections.documents.state === 'connected' && (
            <div className="space-y-2">
              <h3 className="type-body-sm font-medium">选择用于学习的范围</h3>
              <p className="type-body-sm text-muted-foreground">
                未选择任何范围前，Along
                不会读取办公文档。只能读取当前仍可访问的文档；不会沿快捷方式读取范围外资料。
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="glass"
                  disabled={busy}
                  onClick={() => void browse('wiki')}
                >
                  选择知识空间
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="glass"
                  disabled={busy}
                  onClick={() => void browse('drive')}
                >
                  选择云盘文件夹
                </Button>
              </div>
              {picker && (
                <div
                  className="space-y-2 rounded-lg border border-border p-3"
                  aria-label={kinds[picker.kind]}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="type-body-sm min-w-0 [overflow-wrap:anywhere]">
                      {[kinds[picker.kind], ...picker.path.map(({ title }) => title)].join(' / ')}
                    </p>
                    <div className="flex gap-2">
                      {!!picker.path.length && (
                        <Button
                          type="button"
                          size="sm"
                          variant="clear"
                          disabled={busy}
                          onClick={() => void browse(picker.kind, picker.path.slice(0, -1))}
                        >
                          返回上一级
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="clear"
                        disabled={busy}
                        onClick={() => setPicker(undefined)}
                      >
                        关闭选择
                      </Button>
                    </div>
                  </div>
                  {!picker.page.items.length && (
                    <p className="type-body-sm text-muted-foreground">
                      此页没有可选{picker.kind === 'wiki' ? '空间' : '文件夹'}。
                    </p>
                  )}
                  <ul className="divide-y divide-border">
                    {picker.page.items.map((candidate) => (
                      <li
                        key={candidate.id}
                        className="flex flex-wrap items-center justify-between gap-2 py-2"
                      >
                        <span className="type-body-sm min-w-0 [overflow-wrap:anywhere]">
                          {candidate.title}
                        </span>
                        <div className="flex flex-wrap gap-2">
                          {picker.kind === 'drive' && (
                            <Button
                              type="button"
                              size="sm"
                              variant="clear"
                              disabled={busy}
                              aria-label={`浏览 ${candidate.title}`}
                              onClick={() =>
                                void browse('drive', [
                                  ...picker.path,
                                  { id: candidate.id, title: candidate.title },
                                ])
                              }
                            >
                              浏览
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="glass"
                            disabled={busy}
                            aria-label={`添加 ${candidate.title}`}
                            onClick={() =>
                              void act(async () => {
                                await officeLearningApi.add(candidate.selection);
                                setNotice(`已选择「${candidate.title}」，后台将检查此范围。`);
                                setPicker(undefined);
                                setRefresh((current) => current + 1);
                              })
                            }
                          >
                            添加此范围
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                  {picker.page.next && (
                    <Button
                      type="button"
                      size="sm"
                      variant="glass"
                      disabled={busy}
                      onClick={() =>
                        void browse(picker.kind, picker.path, picker.page.next ?? undefined)
                      }
                    >
                      加载更多
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          {!!status.roots.length && (
            <div className="space-y-2">
              <h3 className="type-body-sm font-medium">已选范围与读取覆盖</h3>
              <ul className="divide-y divide-border">
                {status.roots.map((root) => {
                  const purpose = root.kind === 'calendar' ? 'calendar' : 'documents';
                  const state = status.connections[purpose].state;
                  return (
                    <li key={root.id} className="space-y-1 py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="type-body-sm min-w-0 [overflow-wrap:anywhere]">
                          {root.title}{' '}
                          <span className="text-muted-foreground">· {kinds[root.kind]}</span>
                        </p>
                        {root.kind !== 'calendar' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="clear"
                            disabled={busy}
                            aria-label={`移出 ${root.title}`}
                            onClick={() =>
                              setConfirm({ type: 'remove', id: root.id, title: root.title })
                            }
                          >
                            移出
                          </Button>
                        )}
                      </div>
                      <p className="type-body-sm text-muted-foreground">
                        {status.configured && state === 'connected'
                          ? rootStatus[root.status]
                          : '读取已停止'}
                      </p>
                      {!!root.coverage.length && (
                        <ul className="flex flex-wrap gap-x-4 gap-y-1">
                          {root.coverage.map((coverage) => (
                            <li
                              key={`${coverage.format}/${coverage.state}`}
                              className="type-body-sm text-muted-foreground"
                            >
                              {formatNames[coverage.format] ?? coverage.format}：
                              {coverageStatus[coverage.state]} {coverage.count}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {confirm && (
            <DisconnectConfirmation
              label={confirm.type === 'disconnect' ? '确认断开' : '确认移出'}
              busy={busy}
              onConfirm={() => void confirmChange(confirm)}
              onCancel={() => setConfirm(undefined)}
            >
              {confirm.type === 'disconnect'
                ? `断开${purposeLabel[confirm.purpose]}后，Along 将停止读取并停止使用仅由此来源支持的认识。`
                : `移出「${confirm.title}」？此操作不修改飞书内容。`}
            </DisconnectConfirmation>
          )}
          <dl className="space-y-1 type-body-sm text-muted-foreground">
            <div>
              <dt className="inline font-medium">可读取：</dt>
              <dd className="inline">
                {status.formats.supported.map((format) => formatNames[format] ?? format).join('、')}
                。
              </dd>
            </div>
            <div>
              <dt className="inline font-medium">仅显示范围内发现数量，不读内容：</dt>
              <dd className="inline">
                {status.formats.unsupported
                  .filter((format) => format !== 'docx_embedded_resources')
                  .map((format) => formatNames[format] ?? format)
                  .join('、')}
                ；不读取 Docx 的内嵌资源、附件或同步引用。
              </dd>
            </div>
          </dl>
        </>
      )}
    </section>
  );
}
