import type { BillingStatus } from '@along/contracts';

export type BillingInterval = 'monthly' | 'yearly';

export interface ProviderSubscriptionState {
  id: string;
  customerId: string;
  ownerId: string | null;
  status: BillingStatus;
  hasProPrice: boolean;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
}

export interface ProviderWebhookEvent {
  id: string;
  type: string;
  providerCreatedAt: Date;
  subscription: ProviderSubscriptionState | string | null;
  paymentFailed: boolean;
}

export interface BillingProvider {
  readonly id: string;
  createCheckoutSession(input: {
    ownerId: string;
    customerId: string | null;
    interval: BillingInterval;
    idempotencyKey: string;
    expiresAt: Date;
  }): Promise<{ id: string; url: string }>;
  expireCheckoutSession(sessionId: string): Promise<void>;
  createPortalSession(customerId: string): Promise<{ url: string }>;
  verifyAndParseWebhook(rawBody: Uint8Array, signatureHeader: string | null): ProviderWebhookEvent;
  fetchSubscriptionState(id: string): Promise<ProviderSubscriptionState>;
}
