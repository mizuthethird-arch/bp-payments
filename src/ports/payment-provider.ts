/** A payment provider that hosts the payment page, so card data never reaches Bar Praza. */
export interface PaymentProvider {
  name: string;
  openSession(input: { amountCents: number; returnUrl?: string }): Promise<{ id: string; url: string }>;
  refund(input: { sessionId: string; amountCents: number; idempotencyKey: string }): Promise<{ id: string }>;
  /** True when the signature header was made by the provider over this exact body, recently. */
  verifyWebhook(rawBody: string, signature: string | undefined): boolean;
}
