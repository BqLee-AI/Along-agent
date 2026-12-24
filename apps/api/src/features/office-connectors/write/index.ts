import type { Pool } from 'pg';
import type { FeishuConfig } from '../learning/feishu.js';
import {
  createFeishuWriteClient,
  loadWriteConfig,
  officeWritePath,
  type FeishuWriteClient,
  type WriteTransport,
} from './feishu-write.js';
import { createOfficeWriteAuth } from './auth.js';
import { createOfficeWriteGrantStore, type OfficeWriteGrantStore } from './grants.js';
import { createFeishuCalendarWriteCapability, createFeishuDocWriteCapability } from './adapters.js';
import type { ExternalActionCapability } from '../../approvals/public.js';

export interface OfficeWriteService {
  readonly grants: OfficeWriteGrantStore;
  readonly auth: ReturnType<typeof createOfficeWriteAuth>;
  readonly calendarCapability: ExternalActionCapability;
  readonly docCapability: ExternalActionCapability;
}

export function createOfficeWriteService(
  pool: Pool,
  options: { config?: FeishuConfig | null; transport?: WriteTransport } = {},
): OfficeWriteService {
  const config = options.config !== undefined ? options.config : loadWriteConfig();
  const client: FeishuWriteClient | null = config
    ? createFeishuWriteClient(config, options.transport)
    : null;
  const grants = createOfficeWriteGrantStore(pool, config, client);
  const auth = createOfficeWriteAuth(pool, config, client);
  return {
    grants,
    auth,
    calendarCapability: createFeishuCalendarWriteCapability(grants, client),
    docCapability: createFeishuDocWriteCapability(grants, client),
  };
}

export { officeWritePath };
