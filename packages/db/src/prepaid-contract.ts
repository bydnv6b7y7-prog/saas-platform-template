export const POINT_SCALE = 1_000_000_000_000n;
export const PREPAID_WALLET_TABLES = [
  "prepaid_closed_wallet",
  "prepaid_order",
  "prepaid_run",
  "prepaid_run_lot",
  "prepaid_ledger",
  "prepaid_refund",
  "prepaid_adjustment",
  "prepaid_subscription_owner",
  "prepaid_subscription_grant",
  "prepaid_subscription_allocation",
] as const;
export type PrepaidData = Record<string, unknown>;

export class PrepaidError extends Error {
  constructor(public readonly code: "not_found" | "conflict" | "insufficient" | "invalid" | "disputed") {
    super(code);
  }
}

export interface PrepaidOrder {
  id: string;
  userId: string;
  createdAt: string;
  currency: string;
  amountCents: number;
  pointsAtomic: string;
  customerId: string | null;
  sessionId: string | null;
  paymentIntentId: string | null;
  paid: boolean;
  checkoutExpired: boolean;
  priceVersion: string;
  refundableCents: number;
}

export interface PrepaidRefund {
  id: string;
  orderId: string;
  userId: string;
  amountCents: number;
  paymentIntentId: string;
  stripeRefundId: string | null;
  createdAt: string;
  state: "pending" | "succeeded" | "failed";
}

export interface PrepaidRun {
  id: string;
  key: string;
  digest: string;
  state: "held" | "settled" | "released";
  answer: string | null;
  receipt: PrepaidData | null;
  quote: PrepaidData;
  chargedAtomic: string;
}

export interface SubscriptionOwner {
  userId: string;
  customerId: string;
  subscriptionId: string;
}

export interface PaidSubscriptionPeriods extends SubscriptionOwner {
  invoiceId: string;
  priceId: string;
  plan: string;
  periods: { start: Date; end: Date; pointsAtomic: bigint }[];
}

export interface SubscriptionGrantBalance {
  plan: string;
  start: string;
  end: string;
  pointsAtomic: string;
  availableAtomic: string;
}

export interface PrepaidPayment {
  id: string;
  sessionId: string;
  paymentIntentId: string;
  currency: string;
  amountCents: number;
  customerId?: string | null;
}

export interface PrepaidStore {
  grantSubscriptionPeriods(input: PaidSubscriptionPeriods): Promise<void>;
  endSubscriptionGrants(input: SubscriptionOwner & { endsAt: Date }): Promise<void>;
  getSubscriptionAllowance(userId: string): Promise<{ availableAtomic: string; expiresAt: string } | null>;
  eraseAnswers(userId: string): Promise<void>;
  claimReconciliation(limit: number): Promise<PrepaidOrder[]>;
  createOrder(input: {
    userId: string;
    key: string;
    currency: string;
    amountCents: number;
    pointsAtomic: bigint;
    priceVersion?: string;
    customerId?: string | null;
  }): Promise<PrepaidOrder>;
  getOrderByKey(userId: string, key: string): Promise<PrepaidOrder | null>;
  getOrder(userId: string, id: string): Promise<PrepaidOrder | null>;
  findOrder(id: string): Promise<PrepaidOrder | null>;
  findOrderByIntent(paymentIntentId: string): Promise<PrepaidOrder | null>;
  markCheckoutExpired(orderId: string): Promise<void>;
  bindCheckout(userId: string, id: string, sessionId: string): Promise<void>;
  confirmPayment(input: PrepaidPayment): Promise<void>;
  fulfill(input: PrepaidPayment): Promise<void>;
  balances(userId: string): Promise<{ subscriptionAtomic: string; purchasedAtomic: string; heldAtomic: string; expiresAt: string | null }>;
  summary(userId: string): Promise<{
    subscriptionAvailableAtomic: string;
    subscriptionGrants: SubscriptionGrantBalance[];
    balanceAtomic: string;
    availableAtomic: string;
    heldAtomic: string;
    orders: PrepaidOrder[];
    runs: PrepaidRun[];
    refunds: PrepaidRefund[];
  }>;
  activity(userId: string): Promise<{ id: string; kind: string; amountAtomic: string; at: string }[]>;
  reserveRun(input: {
    userId: string;
    key: string;
    digest: string;
    maxAtomic: bigint;
    funding?: "subscription" | "all";
    allowPartial?: boolean;
    quote: PrepaidData;
  }): Promise<{ created: boolean; run: PrepaidRun; reservedAtomic?: string }>;
  getRun(userId: string, key: string): Promise<PrepaidRun | null>;
  settleRun(input: {
    userId: string;
    id: string;
    costAtomic: bigint;
    answer: string | null;
    receipt: PrepaidData;
    receiptKey?: string;
  }): Promise<PrepaidRun>;
  releaseRun(userId: string, id: string): Promise<PrepaidRun>;
  recoverExpiredRuns(limit?: number): Promise<number>;
  reserveRefund(input: { userId: string; orderId: string; key: string; amountCents: number }): Promise<PrepaidRefund>;
  getRefundByStripeId(stripeRefundId: string): Promise<PrepaidRefund | null>;
  getRefund(userId: string, id: string): Promise<PrepaidRefund | null>;
  pendingRefunds(userId: string, orderId: string): Promise<PrepaidRefund[]>;
  hasKnownDispute(orderId: string): Promise<boolean>;
  applyAdjustment(input: {
    orderId?: string;
    paymentIntentId: string;
    externalId: string;
    kind: "refund" | "dispute";
    amountCents: number;
    state: "pending" | "succeeded" | "failed";
  }): Promise<void>;
  finishRefund(input: {
    id: string;
    stripeRefundId: string | null;
    state: "pending" | "succeeded" | "failed";
  }): Promise<void>;
}
