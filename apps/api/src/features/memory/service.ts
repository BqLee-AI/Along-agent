import type { Pool } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { forbidden } from '../../platform/errors.js';
import { isActiveOwner } from '../identity/public.js';
import { listAccountMemory, readAccountMemoryDetail } from './account-inspection.js';
import type {
  AccountMemoryDetail,
  AccountMemoryPage,
  AccountMemorySaveSettings,
  AccountMemorySettings,
} from './account-model.js';
import {
  searchAccountMemories,
  type UnifiedMemoryRecallInput,
  type UnifiedMemoryRecallResult,
} from './account-recall.js';
import {
  changeSharedMemory,
  createSharedMemory,
  readSettings,
  resolveDefaultBinding,
  saveSettings,
  settingsView,
  type AccountMemoryDisclosureScope,
  type AccountMemoryRef,
  type ManualMemorySource,
  type MemoryFields,
  type SharedMemoryViewer,
} from './account-store.js';

interface AccountMemoryManagement {
  settings(ownerId: string): Promise<AccountMemorySettings>;
  saveSettings(ownerId: string, input: AccountMemorySaveSettings): Promise<AccountMemorySettings>;
  list(ownerId: string, cursor: string | null): Promise<AccountMemoryPage>;
  detail(ownerId: string, id: string): Promise<AccountMemoryDetail>;
  create(
    ownerId: string,
    key: string,
    fields: MemoryFields,
    options?: {
      source?: ManualMemorySource;
      viewer?: SharedMemoryViewer;
      disclosureScope?: AccountMemoryDisclosureScope;
      triggerHints?: readonly string[];
    },
  ): Promise<AccountMemoryRef>;
  change(
    ownerId: string,
    ref: AccountMemoryRef,
    fields: MemoryFields | null,
    options?: {
      disclosureScope?: AccountMemoryDisclosureScope;
      triggerHints?: readonly string[];
    },
  ): Promise<AccountMemoryRef>;
}

function createAccountMemoryManagement(pool: Pool): AccountMemoryManagement {
  return {
    settings: (ownerId: string) =>
      withOwnerTransaction(pool, ownerId, async (client) => {
        if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
        const current = await readSettings(client, ownerId);
        if (current) return settingsView(current);
        const fallback = await resolveDefaultBinding(client, ownerId);
        if (!fallback) return settingsView(null);
        return { revision: 0, chat: true, office: true, binding: fallback.binding };
      }),
    saveSettings: (ownerId, input) => saveSettings(pool, ownerId, input),
    list: (ownerId, cursor) => listAccountMemory(pool, ownerId, cursor),
    detail: (ownerId, id) => readAccountMemoryDetail(pool, ownerId, id),
    create: (ownerId, key, fields, options) =>
      createSharedMemory(pool, ownerId, key, fields, options),
    change: (ownerId, ref, fields, options) =>
      changeSharedMemory(pool, ownerId, ref, fields, options),
  };
}

export interface MemoryService {
  account: AccountMemoryManagement;
  searchUnified(
    ownerId: string,
    input: Omit<UnifiedMemoryRecallInput, 'ownerId'>,
  ): Promise<UnifiedMemoryRecallResult>;
}

export function createMemoryService({ pool }: { pool: Pool }): MemoryService {
  return {
    account: createAccountMemoryManagement(pool),
    searchUnified: (ownerId, input) => searchAccountMemories(pool, { ownerId, ...input }),
  };
}
