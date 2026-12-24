import type { Pool } from 'pg';
import { withOwnerRead } from '../../db/transaction.js';
import type { BoundaryItem, Oversight } from '@along/contracts';
import { readMemoryBoundary } from '../memory/public.js';
import { readOfficeBoundary } from '../office-connectors/public.js';
import { readEmailBoundary } from '../email-connectors/public.js';
import { readProactiveBoundary } from '../proactive-service/public.js';
import {
  readBackgroundModelDestination,
  type AccountInferenceBinding,
} from '../model-providers/public.js';
import { readInboundAuthorizationState } from '../channels/public.js';
import { readStandingTaskBoundary } from '../standing-tasks/public.js';
import { readBrowserExtensionBoundary } from '../identity/public.js';
import { readCurrentWorkspaceBoundary } from '../workspaces/public.js';
import { readAvailable } from './timeline.js';

const officeStates: Readonly<Record<string, string>> = {
  connected: '已连接',
  disconnected: '未连接',
  reconnect: '需要重新授权',
  permission_denied: '授权不可用',
  enabled: '已授权所选范围',
  disabled: '未授权学习',
};

async function modelItem(
  pool: Pool,
  ownerId: string,
  feature: BoundaryItem,
  enabled: boolean,
  binding: AccountInferenceBinding | null,
): Promise<BoundaryItem> {
  // An enabled scope had an approved destination. Its current binding may be
  // absent after revocation, model removal, or a change of approved version.
  if (!enabled) return { ...feature, state: '未授权后台模型' };
  const destination = binding && (await readBackgroundModelDestination(pool, ownerId, binding));
  return {
    ...feature,
    state: destination
      ? `${destination.provider} · ${destination.model} · ${destination.origin}`
      : '原出站授权已不可用',
  };
}

export async function readBoundaries(
  pool: Pool,
  ownerId: string,
): Promise<Oversight['boundaries']> {
  const [office, email, memory, proactive, workspace, wechat, standing, extensions] =
    await Promise.all([
      readAvailable('办公连接与范围', () => readOfficeBoundary(pool, ownerId)),
      readAvailable('个人邮箱', () => readEmailBoundary(pool, ownerId)),
      readAvailable('记忆学习', () => readMemoryBoundary(pool, ownerId)),
      readAvailable('主动服务', () => readProactiveBoundary(pool, ownerId)),
      readAvailable('工作区登记', () =>
        withOwnerRead(pool, ownerId, (client) => readCurrentWorkspaceBoundary(client, ownerId)),
      ),
      readAvailable('微信连接', () => readInboundAuthorizationState(pool, ownerId)),
      readAvailable('常事委托', () =>
        withOwnerRead(pool, ownerId, (client) => readStandingTaskBoundary(client, ownerId)),
      ),
      readAvailable('浏览器扩展配对', () => readBrowserExtensionBoundary(pool, ownerId)),
    ]);
  const items: BoundaryItem[] = [];
  const unavailable: string[] = [];
  if (office) {
    office.connections.forEach(({ label, state, href }, index) =>
      items.push({
        id: `office-connection-${index}`,
        label,
        state: officeStates[state] ?? '暂不可核验',
        href,
      }),
    );
    office.learning.forEach(({ label, state, href }, index) =>
      items.push({
        id: `office-learning-${index}`,
        label: `${label}学习`,
        state: officeStates[state] ?? '暂不可核验',
        href,
      }),
    );
  } else unavailable.push('办公连接与范围');
  if (email) {
    if (email.connections.length === 0) {
      items.push({
        id: 'email-connector',
        label: '个人邮箱',
        state: '未连接',
        href: '/connectors?app=email',
      });
    } else {
      email.connections.forEach((conn, index) => {
        const preview = conn.folderDisplayNames.slice(0, 3).join('、');
        const folderScope =
          conn.folderDisplayNames.length > 0
            ? `已确认只读范围：${preview}${conn.folderDisplayNames.length > 3 ? ` 等 ${conn.folderDisplayNames.length} 个文件夹` : ''}`
            : '尚未确认读取文件夹';
        const errorSuffix =
          conn.lastErrorCode === 'authentication'
            ? ' · 最近认证失败'
            : conn.lastErrorCode
              ? ' · 最近读取异常'
              : '';
        // Never equate an email connection with background learning or model egress.
        items.push({
          id: `email-connector-${index}`,
          label:
            email.connections.length === 1
              ? '个人邮箱'
              : `个人邮箱 · ${conn.label || conn.emailAddress}`,
          state: `已连接（只读）· ${folderScope}${errorSuffix}`,
          href: '/connectors?app=email',
        });
      });
    }
  } else unavailable.push('个人邮箱');
  if (wechat !== undefined)
    items.push({
      id: 'wechat',
      label: '微信连接',
      state: !wechat.binding_id
        ? '未连接'
        : wechat.binding_status === 'needs_rebind'
          ? '需要重新绑定'
          : wechat.enabled
            ? '已连接 · 已开启双向对话'
            : '已连接 · 仅单向推送',
      href: '/channels',
    });
  else unavailable.push('微信连接');
  // These scopes follow the default model. '/' shows status without a separate management link.
  if (memory)
    items.push(
      {
        id: 'memory-chat',
        label: '对话记忆学习',
        state: memory.chat ? '已授权' : '未授权',
        href: '/',
      },
      {
        id: 'memory-office',
        label: '办公资料记忆学习',
        state: memory.office ? '已授权所选范围' : '未授权',
        href: '/',
      },
    );
  else unavailable.push('记忆学习');
  if (proactive)
    items.push({
      id: 'proactive',
      label: '主动服务',
      href: '/',
      state: !proactive.enabled
        ? '未启用'
        : proactive.channel === 'wechat'
          ? '已启用 · 微信与站内'
          : proactive.channel === 'wechat-unavailable'
            ? '已启用 · 微信连接不可用'
            : '已启用 · 站内',
    });
  else unavailable.push('主动服务');
  if (standing)
    items.push({
      id: 'standing-tasks',
      label: '常事委托',
      href: '/tasks?tab=standing',
      state:
        standing.active + standing.paused + standing.stopped === 0
          ? '未委托'
          : `${standing.active} 项已启用 · ${standing.paused} 项已暂停 · ${standing.stopped} 项已停用`,
    });
  else unavailable.push('常事委托');
  if (workspace)
    items.push({
      id: 'workspace',
      label: '工作区登记',
      href: '/account?section=workspace',
      state:
        workspace.available > 0
          ? `${workspace.available} 个可用${workspace.unverifiable ? ' · 部分暂不可核验' : ''}`
          : workspace.unverifiable
            ? '暂不可核验'
            : '未登记',
    });
  else unavailable.push('工作区登记');
  if (extensions) {
    if (extensions.items.length === 0) {
      items.push({
        id: 'browser-extension',
        label: '浏览器扩展',
        href: '/connectors?app=extension',
        state: '未配对',
      });
    } else {
      for (const item of extensions.items) {
        const lastUsed = item.lastUsedAt
          ? `最近使用 ${item.lastUsedAt.slice(0, 16).replace('T', ' ')} UTC`
          : '尚未使用';
        items.push({
          id: `browser-extension-${item.id}`,
          label: `浏览器扩展 · ${item.name}`,
          href: '/connectors?app=extension',
          state:
            item.status === 'active'
              ? `已配对有效 · ${lastUsed}`
              : item.lastUsedAt
                ? `已吊销 · ${lastUsed}`
                : '已吊销',
        });
      }
    }
  } else unavailable.push('浏览器扩展配对');

  const [memoryModel, proactiveModel] = await Promise.all([
    memory &&
      readAvailable('记忆学习模型出站', () =>
        modelItem(
          pool,
          ownerId,
          {
            id: 'memory-model',
            label: '记忆学习模型出站',
            state: '',
            href: '/models',
          },
          memory.learningEnabled,
          memory.binding,
        ),
      ),
    proactive &&
      readAvailable('主动服务模型出站', () =>
        modelItem(
          pool,
          ownerId,
          {
            id: 'proactive-model',
            label: '主动服务模型出站',
            state: '',
            href: '/models',
          },
          proactive.enabled,
          proactive.binding,
        ),
      ),
  ]);
  if (memoryModel) items.push(memoryModel);
  else unavailable.push('记忆学习模型出站');
  if (proactiveModel) items.push(proactiveModel);
  else unavailable.push('主动服务模型出站');
  return { items, unavailable };
}
