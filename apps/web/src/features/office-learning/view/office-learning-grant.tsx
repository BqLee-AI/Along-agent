'use client';

import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { DisconnectConfirmation } from '@/features/capabilities/view/connection-card';
import type { OfficeStatus, Purpose } from '../model/office-learning';
import type { OfficeDevice } from '../viewmodel/use-office-device';
import { purposeLabel } from '../viewmodel/use-office-learning';
import { OfficeDeviceCode } from './office-device-code';

const grants = {
  disconnected: '未连接',
  connected: '已授权',
  reconnect: '授权已失效，需重新连接',
  permission_denied: '飞书权限不足，需重新授权',
};

export function OfficeLearningGrant({
  purpose,
  connection,
  configured,
  device,
  busy,
  confirming,
  startDevice,
  cancelDevice,
  authorize,
  promptDisconnect,
  cancelDisconnect,
  disconnect,
}: {
  purpose: Purpose;
  connection: OfficeStatus['connections'][Purpose];
  configured: boolean;
  device?: OfficeDevice;
  busy: boolean;
  confirming: boolean;
  startDevice: () => void;
  cancelDevice: () => void;
  authorize: () => void;
  promptDisconnect: () => void;
  cancelDisconnect: () => void;
  disconnect: () => void;
}) {
  const name = purposeLabel[purpose];
  const activeDevice = device?.purpose === purpose ? device : undefined;
  const canAuthorize = configured && connection.state !== 'connected';
  return (
    <section aria-label={name} className="space-y-3 py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="type-body-sm font-medium">{name}</h3>
            <Badge variant="glass">
              {configured ? grants[connection.state] : connection.name ? '当前不可用' : '未连接'}
            </Badge>
          </div>
          {connection.name && (
            <p className="type-body-sm text-muted-foreground wrap-anywhere">{connection.name}</p>
          )}
          {purpose === 'calendar' && (
            <p className="type-body-sm text-muted-foreground">
              仅查看主日历的近期日程，不创建或修改日程。
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {canAuthorize && (
            <>
              <Button
                type="button"
                size="sm"
                variant="glass"
                disabled={busy || (!!activeDevice && !activeDevice.challenge)}
                onClick={startDevice}
              >
                {activeDevice
                  ? activeDevice.challenge
                    ? '重新获取验证码'
                    : '正在获取验证码…'
                  : `使用验证码${connection.state === 'disconnected' ? '' : '重新'}授权${name}`}
              </Button>
              <Button type="button" size="sm" variant="clear" disabled={busy} onClick={authorize}>
                {connection.state === 'disconnected' ? `网页授权${name}` : `网页重新授权${name}`}
              </Button>
            </>
          )}
          {activeDevice && (
            <Button type="button" size="sm" variant="clear" onClick={cancelDevice}>
              取消验证码授权
            </Button>
          )}
          {connection.state !== 'disconnected' && (
            <Button
              type="button"
              size="sm"
              variant="clear"
              color="danger"
              aria-expanded={confirming}
              disabled={busy || confirming}
              onClick={promptDisconnect}
            >
              断开{name}
            </Button>
          )}
        </div>
      </div>
      {activeDevice?.challenge && (
        <OfficeDeviceCode
          key={activeDevice.challenge.attempt.attemptId}
          attempt={activeDevice.challenge.attempt}
          deadline={activeDevice.challenge.deadline}
        />
      )}
      {confirming && (
        <DisconnectConfirmation
          label="确认断开"
          busy={busy}
          onConfirm={disconnect}
          onCancel={cancelDisconnect}
        >
          断开{name}后，Along 将停止读取并停止使用仅由此来源支持的认识。
        </DisconnectConfirmation>
      )}
    </section>
  );
}
