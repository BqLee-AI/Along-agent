import { z } from 'zod';

export const PlanCodeSchema = z.enum(['free', 'pro', 'self_hosted_unlimited']);
export type PlanCode = z.infer<typeof PlanCodeSchema>;
export const BillingStatusSchema = z.enum([
  'active',
  'trialing',
  'past_due',
  'canceled',
  'expired',
]);
export type BillingStatus = z.infer<typeof BillingStatusSchema>;

const count = z.number().int().safe().nonnegative();
const cap = count.max(2147483647).nullable();
export const EntitlementLimitsSchema = z
  .object({
    maxPersonalBots: cap,
    maxPersonalSkills: cap,
    maxStandingTasks: cap,
    maxFeishuLearningRoots: cap,
    maxEmailConnections: cap,
    maxMcpServers: cap,
    maxCloudWorkspaces: cap,
    maxExtensionTokens: cap,
    maxStorageBytes: count.nullable(),
    maxAttachmentBytes: count.nullable(),
    maxConcurrentRuns: cap,
    maxBrowserSessionsPerMonth: cap,
    dailyWebSearchLimit: cap,
    proactiveServiceEnabled: z.boolean(),
    standingTasksEnabled: z.boolean(),
    accountMemoryLearningEnabled: z.boolean(),
  })
  // Historical override JSON can carry retired keys. Decode only supported limits.
  .strip();
export type EntitlementLimits = z.infer<typeof EntitlementLimitsSchema>;
export const EntitlementOverridesSchema = EntitlementLimitsSchema.partial().refine(
  (patch) => Object.keys(patch).length > 0,
);

const MiB = 1024 ** 2;
export const PLAN_CATALOG = {
  free: {
    maxPersonalBots: 3,
    maxPersonalSkills: 5,
    maxStandingTasks: 2,
    maxFeishuLearningRoots: 3,
    maxEmailConnections: 1,
    maxMcpServers: 2,
    maxCloudWorkspaces: 1,
    maxExtensionTokens: 2,
    maxStorageBytes: 100 * MiB,
    maxAttachmentBytes: 5 * MiB,
    maxConcurrentRuns: 1,
    maxBrowserSessionsPerMonth: 10,
    dailyWebSearchLimit: 10,
    proactiveServiceEnabled: true,
    standingTasksEnabled: true,
    accountMemoryLearningEnabled: true,
  },
  pro: {
    maxPersonalBots: 25,
    maxPersonalSkills: 50,
    maxStandingTasks: 20,
    maxFeishuLearningRoots: 50,
    maxEmailConnections: 5,
    maxMcpServers: 10,
    maxCloudWorkspaces: 10,
    maxExtensionTokens: 10,
    maxStorageBytes: 5 * 1024 * MiB,
    maxAttachmentBytes: 25 * MiB,
    maxConcurrentRuns: 4,
    maxBrowserSessionsPerMonth: 200,
    dailyWebSearchLimit: 100,
    proactiveServiceEnabled: true,
    standingTasksEnabled: true,
    accountMemoryLearningEnabled: true,
  },
  self_hosted_unlimited: {
    maxPersonalBots: null,
    maxPersonalSkills: null,
    maxStandingTasks: null,
    maxFeishuLearningRoots: null,
    maxEmailConnections: null,
    maxMcpServers: null,
    maxCloudWorkspaces: null,
    maxExtensionTokens: null,
    maxStorageBytes: null,
    maxAttachmentBytes: null,
    maxConcurrentRuns: null,
    maxBrowserSessionsPerMonth: null,
    dailyWebSearchLimit: null,
    proactiveServiceEnabled: true,
    standingTasksEnabled: true,
    accountMemoryLearningEnabled: true,
  },
} as const satisfies Record<PlanCode, EntitlementLimits>;

export const EffectiveEntitlementsSchema = z
  .object({
    planCode: PlanCodeSchema,
    billingStatus: BillingStatusSchema,
    inGracePeriod: z.boolean(),
    limits: EntitlementLimitsSchema,
  })
  .strict();
export type EffectiveEntitlements = z.infer<typeof EffectiveEntitlementsSchema>;
export const EntitlementUsageSnapshotSchema = z
  .object({
    personalBots: count,
    personalSkills: count,
    standingTasks: count,
    feishuLearningRoots: count,
    emailConnections: count,
    mcpServers: count,
    extensionTokens: count,
    concurrentRuns: count,
    storageBytesUsed: count,
    cloudWorkspacesCount: count,
    browserSessionsThisMonth: count,
    webSearchesToday: count,
  })
  .strict();
export type EntitlementUsageSnapshot = z.infer<typeof EntitlementUsageSnapshotSchema>;
export const EntitlementsViewSchema = EffectiveEntitlementsSchema.extend({
  usage: EntitlementUsageSnapshotSchema,
});
