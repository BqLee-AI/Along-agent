import type { Pool } from 'pg';
import { notReady } from '../../../platform/errors.js';
import { deviceAuth, type DeviceCheck, type DeviceStart } from './device-auth.js';
import {
  feishuClient,
  loadConfig,
  type FeishuConfig,
  type Purpose,
  type Transport,
} from './feishu.js';
import { grantStore, deleteUnconfiguredGrant, type Viewer } from './grant-store.js';
import { oauth, type OAuthResult } from './oauth.js';
import { roots, type LearningRootAccess } from './roots.js';
import { sources } from './sources.js';
import { syncDue } from './sync.js';
import { standingReads, type StandingOfficeAccess } from './standing-read.js';
import { evidence, type LearningEvidenceAccess } from './verify.js';

export { eligibleLocalOfficeEvidence, verifyLocalOfficeEvidence } from './verify.js';
export type { EvidenceEligibility, EvidenceRef, OfficeEvidence, OfficeKind } from './sources.js';
export type { OfficeLearningStatus, RootPage } from './roots.js';
export type OfficeLearningConfig = FeishuConfig;

export type { StandingOfficeProof, StandingOfficeSource } from './standing-read.js';
export interface OfficeLearning
  extends LearningRootAccess, LearningEvidenceAccess, StandingOfficeAccess {
  begin(viewer: Viewer, purpose: Purpose): Promise<{ authorizationUrl: string }>;
  finish(
    viewer: Viewer,
    state: string,
    code: string | null,
    rejected: boolean,
  ): Promise<OAuthResult>;
  startDevice(viewer: Viewer, purpose: Purpose): Promise<DeviceStart>;
  checkDevice(viewer: Viewer, attemptId: string): Promise<DeviceCheck>;
  disconnect(viewer: Viewer, purpose: Purpose): Promise<{ upstreamRevoked: boolean | null }>;
  runDue(limit?: number): Promise<number>;
}

export function createOfficeLearning(
  pool: Pool,
  config: OfficeLearningConfig | null = loadConfig(),
  request?: Transport,
): OfficeLearning {
  const remoteClient = config ? feishuClient(config, request) : null;
  const remote = remoteClient ? sources(remoteClient) : null;
  const bindings = config && remoteClient ? grantStore(pool, config, remoteClient) : null;
  const browser =
    config && remoteClient && remote ? oauth(pool, config, remoteClient, remote.primary) : null;
  const device =
    config && remoteClient && browser ? deviceAuth(pool, config, remoteClient, browser) : null;
  return {
    ...roots(pool, config, bindings, remote),
    ...evidence(pool, config, bindings, remote),
    ...standingReads(pool, config, bindings, remote),
    async begin(viewer, purpose) {
      if (!browser) throw notReady('Feishu learning is not configured');
      return browser.begin(viewer, purpose);
    },
    async finish(viewer, state, code, rejected) {
      return browser ? browser.finish(viewer, state, code, rejected) : 'temporary_failure';
    },
    async startDevice(viewer, purpose) {
      if (!device) throw notReady('Feishu learning is not configured');
      return device.startDevice(viewer, purpose);
    },
    async checkDevice(viewer, attemptId) {
      return device ? device.checkDevice(viewer, attemptId) : { status: 'temporary_failure' };
    },
    async disconnect(viewer, purpose) {
      return bindings
        ? bindings.disconnect(viewer, purpose)
        : deleteUnconfiguredGrant(pool, viewer, purpose);
    },
    async runDue(limit = 4) {
      return bindings && config && remote
        ? syncDue(pool, config.appId, bindings, remote, limit)
        : 0;
    },
  };
}
