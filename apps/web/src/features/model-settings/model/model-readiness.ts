import type { ModelSelection } from '@along/contracts';
import { ApiReadError } from '@/shared/http/client';
import type { ModelCatalogSnapshot } from './model-catalog';
import { canSetDefault } from './model-config';

export type ModelReadiness =
  | { status: 'ready'; providerName: string; modelId: string }
  | { status: 'no_provider' }
  | { status: 'no_default'; providerCount: number }
  | { status: 'bot_model_unavailable'; modelId: string };

export type ModelAdmissionConflictKind = 'missing' | 'unavailable' | 'revoked';

function findUsableModel(
  snapshot: ModelCatalogSnapshot,
  selection: ModelSelection | null | undefined,
): { providerName: string; modelId: string } | null {
  if (!selection) return null;
  const provider = snapshot.items.find(
    (item) => item.id === selection.provider_id && canSetDefault(item, selection.model_id),
  );
  if (!provider) return null;
  return { providerName: provider.name, modelId: selection.model_id };
}

/**
 * Pure check of whether an account (or a specific Bot overriding the account default)
 * currently has a usable model selection. Used for proactive setup guidance across views.
 */
export function resolveModelReadiness(
  snapshot: ModelCatalogSnapshot,
  botSelection?: ModelSelection | null,
): ModelReadiness {
  if (botSelection) {
    const bound = findUsableModel(snapshot, botSelection);
    if (bound) return { status: 'ready', ...bound };
    return { status: 'bot_model_unavailable', modelId: botSelection.model_id };
  }

  const accountDefault = findUsableModel(snapshot, snapshot.default_selection);
  if (accountDefault) return { status: 'ready', ...accountDefault };

  let providerCount = 0;
  for (const item of snapshot.items) {
    if (canSetDefault(item, null)) providerCount++;
  }
  if (providerCount) return { status: 'no_default', providerCount };
  return { status: 'no_provider' };
}

export function resolveModelImageInput(
  snapshot: ModelCatalogSnapshot,
  botSelection?: ModelSelection | null,
): boolean | null {
  const selection = botSelection ?? snapshot.default_selection;
  if (!selection) return null;
  const provider = snapshot.items.find(
    (item) => item.id === selection.provider_id && canSetDefault(item, selection.model_id),
  );
  if (!provider) return null;
  return provider.model_parameters?.[selection.model_id]?.image_input ?? null;
}

/**
 * Deterministic pre-admission 409 conflicts thrown by `resolveSelection` before any Run or
 * message transaction commits. Safe to treat as cleanly rejected (no uncertain send lock).
 */
export function modelAdmissionConflict(failure: unknown): ModelAdmissionConflictKind | null {
  if (!(failure instanceof ApiReadError)) return null;
  if (failure.status !== 409 || failure.code !== 'STATE_CONFLICT') return null;
  // STATE_CONFLICT also covers non-model failures. Match only the API's admission reasons,
  // never translated UI copy or the diagnostic wrapper (which includes the request ID).
  switch (failure.publicMessage) {
    case 'model selection required':
      return 'missing';
    case 'model selection unavailable':
    case 'model version unavailable':
      return 'unavailable';
    case 'model credential revoked':
      return 'revoked';
    default:
      return null;
  }
}

export function modelAdmissionConflictMessage(kind: ModelAdmissionConflictKind): string {
  switch (kind) {
    case 'missing':
      return '还没有配置可用的默认模型，消息未发送。请先前往「设置 → 模型」添加服务商并设置默认模型。';
    case 'unavailable':
      return '当前选用的模型服务商已停用或模型已移除，消息未发送。请前往「设置 → 模型」检查配置，或为当前 Bot 更换模型。';
    case 'revoked':
      return '当前模型的访问凭据已失效或撤销，消息未发送。请前往「设置 → 模型」重新保存密钥。';
  }
}
