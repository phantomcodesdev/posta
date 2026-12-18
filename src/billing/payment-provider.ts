import type { PaymentProvider } from '../generated/prisma/client.js';

/**
 * Normalized provider-level payment statuses mapped strictly from official Heleket statuses.
 */
export type NormalizedProviderPaymentStatus =
  | 'pending'
  | 'paid'
  | 'overpaid'
  | 'underpaid'
  | 'failed'
  | 'expired'
  | 'cancelled'
  | 'review_required'
  | 'disputed'
  | 'reversed';

export interface CreateProviderInvoiceInput {
  readonly orderNumber: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly callbackUrl?: string;
  readonly network?: string;
  readonly toCurrency?: string;
  readonly lifetimeSeconds?: number;
  readonly isPaymentMultiple?: boolean;
  readonly accuracyPaymentPercent?: number;
  readonly urlReturn?: string;
  readonly urlSuccess?: string;
  readonly additionalData?: string;
}

export interface ProviderInvoiceResult {
  readonly provider: PaymentProvider;
  readonly providerInvoiceId: string;
  readonly orderNumber: string;
  readonly paymentUrl: string;
  readonly providerStatus: string;
  readonly network: string | null;
  readonly payerCurrency: string | null;
  readonly expiresAt: Date | null;
}

export interface ProviderPaymentServiceInfo {
  readonly network: string;
  readonly currency: string;
  readonly isAvailable: boolean;
  readonly minAmount: string;
  readonly maxAmount: string;
  readonly feeAmount: string;
  readonly commissionPercent: string;
}

export interface ProviderPaymentInfoResult {
  readonly provider: PaymentProvider;
  readonly providerInvoiceId: string;
  readonly orderNumber: string;
  readonly providerStatus: string;
  readonly normalizedStatus: NormalizedProviderPaymentStatus;
  readonly amount: string;
  readonly currency: string;
  readonly paymentAmount: string | null;
  readonly paymentAmountUsd: string | null;
  readonly paymentCurrency: string | null;
  readonly network: string | null;
  readonly txHash: string | null;
  readonly payerAddress: string | null;
  readonly additionalData: string | null;
  readonly expiresAt: Date | null;
  readonly isFinal: boolean;
}

export interface ProviderVerifiedWebhookPayload extends ProviderPaymentInfoResult {
  readonly webhookType: string;
  readonly eventKey: string;
  readonly rawPayload: Record<string, unknown>;
}

export type ProviderWebhookVerificationFailureReason =
  | 'HELEKET_NOT_CONFIGURED'
  | 'IP_NOT_ALLOWED'
  | 'INVALID_JSON'
  | 'MISSING_SIGNATURE'
  | 'INVALID_SIGNATURE'
  | 'INVALID_PAYLOAD';

export type ProviderWebhookVerificationResult =
  | { readonly ok: true; readonly payload: ProviderVerifiedWebhookPayload }
  | {
      readonly ok: false;
      readonly reason: ProviderWebhookVerificationFailureReason;
      readonly detail: string;
    };

export interface SendTestPaymentWebhookInput {
  readonly callbackUrl: string;
  readonly currency: string;
  readonly network: string;
  readonly status: string;
  readonly providerInvoiceId?: string;
  readonly orderNumber?: string;
}

/**
 * Payment provider abstraction keeping provider transport and signature validation
 * strictly separate from wallet balances and user entitlement mutations.
 *
 * Heleket is the sole configured payment provider implementation.
 */
export interface PaymentProviderAdapter {
  readonly provider: PaymentProvider;
  isConfigured(): boolean;
  createInvoice(input: CreateProviderInvoiceInput): Promise<ProviderInvoiceResult>;
  getPaymentInfo(input: {
    readonly providerInvoiceId?: string;
    readonly orderNumber?: string;
  }): Promise<ProviderPaymentInfoResult>;
  listPaymentServices(): Promise<readonly ProviderPaymentServiceInfo[]>;
  resendWebhook(input: {
    readonly providerInvoiceId?: string;
    readonly orderNumber?: string;
  }): Promise<void>;
  sendTestPaymentWebhook(input: SendTestPaymentWebhookInput): Promise<void>;
  verifyWebhook(rawBody: string, sourceIp?: string): ProviderWebhookVerificationResult;
}
