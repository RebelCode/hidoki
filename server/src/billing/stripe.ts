export type StripeObject = Record<string, any>;

export type StripeClient = {
  createCheckoutSession(p: { priceId: string; quantity: number; workspaceId: number; customerId: string | null; email: string; successUrl: string; cancelUrl: string }): Promise<{ url: string; id: string; expiresAt: number }>;
  expireCheckoutSession(id: string): Promise<void>;
  listSubscriptions(p: { customerId: string; priceId: string }): Promise<StripeObject[]>;
  createPortalSession(p: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  getSubscription(id: string): Promise<StripeObject>;
  setQuantity(p: { subscriptionId: string; itemId: string; quantity: number }): Promise<void>;
};

export class StripeError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function encodeForm(value: Record<string, unknown>): string {
  const pairs: [string, string][] = [];
  const walk = (prefix: string, v: unknown) => {
    if (v === undefined || v === null) return;
    if (typeof v === 'object') for (const [k, inner] of Object.entries(v)) walk(`${prefix}[${k}]`, inner);
    else pairs.push([prefix, String(v)]);
  };
  for (const [k, v] of Object.entries(value)) walk(k, v);
  return new URLSearchParams(pairs).toString();
}

export function createStripeClient(secretKey: string, fetchImpl: typeof fetch = fetch): StripeClient {
  const call = async (method: 'GET' | 'POST', path: string, form?: Record<string, unknown>): Promise<StripeObject> => {
    const res = await fetchImpl(`https://api.stripe.com/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${secretKey}`,
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: form ? encodeForm(form) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as StripeObject | null;
    if (!res.ok) throw new StripeError(res.status, body?.error?.message ?? `Stripe returned ${res.status}`);
    return body ?? {};
  };

  return {
    async createCheckoutSession(p) {
      const session = await call('POST', '/checkout/sessions', {
        mode: 'subscription',
        line_items: { 0: { price: p.priceId, quantity: p.quantity } },
        success_url: p.successUrl,
        cancel_url: p.cancelUrl,
        client_reference_id: p.workspaceId,
        metadata: { workspace_id: p.workspaceId },
        subscription_data: { metadata: { workspace_id: p.workspaceId } },
        ...(p.customerId ? { customer: p.customerId } : { customer_email: p.email }),
      });
      if (typeof session.url !== 'string' || typeof session.id !== 'string') throw new StripeError(502, 'Stripe returned no checkout URL');
      return { url: session.url, id: session.id, expiresAt: typeof session.expires_at === 'number' ? session.expires_at : Math.floor(Date.now() / 1000) + 3600 };
    },
    async expireCheckoutSession(id) {
      await call('POST', `/checkout/sessions/${encodeURIComponent(id)}/expire`, {});
    },
    async listSubscriptions(p) {
      const list = await call('GET', `/subscriptions?${new URLSearchParams({ customer: p.customerId, price: p.priceId, limit: '20' })}`);
      return Array.isArray(list.data) ? list.data : [];
    },
    async createPortalSession(p) {
      const session = await call('POST', '/billing_portal/sessions', { customer: p.customerId, return_url: p.returnUrl });
      if (typeof session.url !== 'string') throw new StripeError(502, 'Stripe returned no portal URL');
      return { url: session.url };
    },
    getSubscription: (id) => call('GET', `/subscriptions/${encodeURIComponent(id)}`),
    async setQuantity(p) {
      await call('POST', `/subscription_items/${encodeURIComponent(p.itemId)}`, { quantity: p.quantity, proration_behavior: 'create_prorations' });
    },
  };
}
