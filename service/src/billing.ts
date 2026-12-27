/**
 * Billing for hosted Little Dippers: $10 a month after a free trial, through Stripe (Managed Payments: Stripe, as
 * Link, is the seller and handles tax everywhere). No Big Dipper account: the node is the account, and it asks over
 * signed calls for its status, a checkout link or a billing link. Card details only ever go to Stripe's own pages.
 *
 * Stateless, like the rest of the service: Stripe is the record. A subscription carries the node's ID in its
 * metadata, and the node keeps the subscription ID it was given after checkout (not a secret: every lookup checks
 * the subscription belongs to the node asking).
 *
 * Settings: STRIPE_SECRET_KEY, STRIPE_PRICE_ID. BD_TRIAL_DAYS (default 30). BD_BILLING_FROM (a date): nodes made
 * before billing existed count their trial from then.
 *
 * Identity checks for Little Dippers we don't host (owner, Dec 27): a one-time payment per check, $5 by default.
 * BD_VERIFY_PRICE_CENTS sets the price (500 = $5): change it on Render and it applies from the next deploy.
 * BD_VERIFY_TAX_CODE is Stripe's tax category for it (default: software as a service, personal use).
 *
 * Notices: BD_NOTICE (one or two sentences) and BD_NOTICE_URL (where to read more) go out with every plan check, which
 * every hosted node makes about twice a day; Home shows it until the owner dismisses it. This is how we give the 30 days'
 * notice the terms promise before a price or terms change: set it at least 30 days ahead. Clear it to stop.
 */
import crypto from 'node:crypto';

const API = 'https://api.stripe.com/v1';
const VERSION = '2025-03-31.basil';

type Sub = {
  id: string; status: string; customer: string; trial_end: number | null; cancel_at_period_end: boolean; cancel_at: number | null;
  metadata: Record<string, string>; items: { data: { current_period_end?: number; current_period_start?: number }[] };
  ended_at?: number | null;
};

export function billingFromEnv(env = process.env) {
  const key = (env.STRIPE_SECRET_KEY || '').trim();
  const price = (env.STRIPE_PRICE_ID || '').trim();
  if (!key || !price) return null;
  const text = (env.BD_NOTICE || '').trim();
  const notice = text ? { id: crypto.createHash('sha256').update(text).digest('hex').slice(0, 12), text: text.slice(0, 500), url: (env.BD_NOTICE_URL || '').trim() || null } : null;
  // A typo here mustn't take the service down: anything that isn't a whole number of cents from 50 (Stripe's minimum) is $5.
  let cents = Math.round(Number(env.BD_VERIFY_PRICE_CENTS || 500));
  if (!Number.isFinite(cents) || cents < 50) { console.warn(`BD_VERIFY_PRICE_CENTS=${env.BD_VERIFY_PRICE_CENTS} isn’t a price in cents (50 or more); using 500`); cents = 500; }
  const verifyPrice = { cents, taxCode: (env.BD_VERIFY_TAX_CODE || 'txcd_10103000').trim(), label: `$${cents % 100 ? (cents / 100).toFixed(2) : cents / 100}` };
  return createBilling({ verifyPrice, notice, payUrl: `${(env.BD_PAY_URL || 'https://pay.thebigdipper.org').replace(/\/+$/, '')}/pay`, key, price, trialDays: Number(env.BD_TRIAL_DAYS || 30), billingFrom: env.BD_BILLING_FROM || '2026-12-22', graceDays: Number(env.BD_GRACE_DAYS || 14), priceLabel: env.BD_PRICE_LABEL || '$10 a month' });
}

/** Stripe's form encoding, nested keys included (metadata[nodeId]=…). */
function form(o: Record<string, unknown>, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v as Record<string, unknown>, key, out); else out.append(key, String(v));
  }
  return out;
}

export type Notice = { id: string; text: string; url: string | null };

export type VerifyPrice = { cents: number; taxCode: string; label: string };
const VERIFY_DEFAULT: VerifyPrice = { cents: 500, taxCode: 'txcd_10103000', label: '$5' };

export function createBilling(o: { verifyPrice?: VerifyPrice; notice?: Notice | null; payUrl: string; key: string; price: string; trialDays: number; billingFrom: string; graceDays: number; priceLabel: string }) {
  async function stripe<T>(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<T> {
    const r = await fetch(`${API}${path}`, {
      method, headers: { authorization: `Bearer ${o.key}`, 'stripe-version': VERSION, ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: body ? form(body) : undefined, signal: AbortSignal.timeout(20_000),
    });
    const j = (await r.json()) as T & { error?: { message?: string } };
    if (!r.ok) throw new Error(`Stripe ${path.split('?')[0]}: ${j.error?.message || r.status}`);
    return j;
  }

  /** When a node's free trial ends: trialDays after it was made, or after billing began if it's older than that. */
  function trialEndFor(createdAt: string | null) {
    const start = Math.max(Date.parse(createdAt || '') || Date.now(), Date.parse(o.billingFrom) || 0);
    return new Date(start + o.trialDays * 86400_000);
  }

  async function subFor(nodeId: string, subscriptionId?: string): Promise<Sub | null> {
    if (subscriptionId && /^sub_[A-Za-z0-9]+$/.test(subscriptionId)) {
      const s = await stripe<Sub>('GET', `/subscriptions/${subscriptionId}`).catch(() => null);
      if (s && s.metadata?.nodeId === nodeId) return s;
    }
    // No ID (or a wrong one): search by the node's ID. Search can lag a minute behind a brand-new subscription.
    const q = encodeURIComponent(`metadata['nodeId']:'${nodeId.replace(/[^A-Za-z0-9_]/g, '')}'`);
    const found = await stripe<{ data: Sub[] }>('GET', `/subscriptions/search?query=${q}&limit=10`);
    const live = found.data.filter((s) => s.status !== 'canceled' && s.status !== 'incomplete_expired');
    return live[0] ?? found.data[0] ?? null;
  }

  /**
   * Whether the node is paid up, and if not, since when. No card after the trial, a cancelled plan that has run
   * out, or a payment that keeps failing all start the clock; after graceDays the node is paused.
   */
  function lapse(s: Sub | null, trialEnd: Date): { lapsedAt: string | null; pausedAt: string | null; paused: boolean } {
    let at: number | null = null;
    if (!s || ['canceled', 'incomplete', 'incomplete_expired'].includes(s.status)) {
      at = Math.max(trialEnd.getTime(), (s?.ended_at ?? 0) * 1000);
    } else if (s.status === 'past_due' || s.status === 'unpaid') {
      at = (s.items?.data?.[0]?.current_period_start ?? Math.floor(Date.now() / 1000)) * 1000;
    }
    if (at === null || at > Date.now()) return { lapsedAt: null, pausedAt: null, paused: false };
    const pausedAt = at + o.graceDays * 86400_000;
    return { lapsedAt: new Date(at).toISOString(), pausedAt: new Date(pausedAt).toISOString(), paused: Date.now() >= pausedAt };
  }

  /** The plan as the owner sees it. */
  function describe(s: Sub | null, trialEnd: Date) {
    return { ...describePlan(s, trialEnd), ...lapse(s, trialEnd) };
  }
  function describePlan(s: Sub | null, trialEnd: Date) {
    const periodEnd = s?.items?.data?.[0]?.current_period_end;
    const iso = (t?: number | null) => (t ? new Date(t * 1000).toISOString() : null);
    if (!s || s.status === 'canceled' || s.status === 'incomplete_expired' || s.status === 'incomplete') {
      const left = trialEnd.getTime() - Date.now();
      return { state: left > 0 ? 'trial' : 'needs_card', trialEnd: trialEnd.toISOString(), card: false, subscriptionId: s?.status === 'canceled' ? null : s?.id ?? null, ended: s?.status === 'canceled' };
    }
    return {
      state: s.status === 'trialing' ? 'trial' : s.status === 'active' ? 'active' : s.status === 'past_due' || s.status === 'unpaid' ? 'past_due' : s.status,
      trialEnd: iso(s.trial_end), card: true, subscriptionId: s.id,
      nextCharge: s.cancel_at_period_end || s.cancel_at ? null : iso(s.trial_end && s.status === 'trialing' ? s.trial_end : periodEnd),
      endsAt: s.cancel_at_period_end || s.cancel_at ? iso(s.cancel_at ?? periodEnd) : null,
    };
  }

  return {
    trialEndFor,
    /** Paid up or not, for the pause sweep. */
    lapseFor(s: Sub | null, createdAt: string | null) { return lapse(s, trialEndFor(createdAt)); },
    /** Every subscription, for the pause sweep (Stripe is the record). */
    async allSubscriptions() {
      const out: Sub[] = [];
      let after: string | undefined;
      for (;;) {
        const page = await stripe<{ data: Sub[]; has_more: boolean }>('GET', `/subscriptions?status=all&limit=100${after ? `&starting_after=${after}` : ''}`);
        out.push(...page.data);
        if (!page.has_more || !page.data.length) break;
        after = page.data[page.data.length - 1].id;
      }
      return out;
    },
    async status(nodeId: string, createdAt: string | null, subscriptionId?: string) {
      return { ...describe(await subFor(nodeId, subscriptionId), trialEndFor(createdAt)), price: o.priceLabel, notice: o.notice ?? null };
    },
    /** A Stripe Checkout page for this node. A card added during the trial is first charged when the trial ends. */
    async checkout(nodeId: string, nodeAddress: string, createdAt: string | null, returnUrl: string, embedded = false) {
      const existing = await subFor(nodeId);
      if (existing && ['trialing', 'active', 'past_due'].includes(existing.status)) throw Object.assign(new Error('This Little Dipper already has a card on file.'), { code: 'already_subscribed' });
      const trialEnd = trialEndFor(createdAt);
      // Stripe wants a trial to end at least 2 days out; closer than that, the first charge is simply today.
      const trial = trialEnd.getTime() - Date.now() > 2.1 * 86400_000 ? Math.floor(trialEnd.getTime() / 1000) : undefined;
      const sep = returnUrl.includes('?') ? '&' : '?';
      const common = {
        mode: 'subscription', managed_payments: { enabled: true }, client_reference_id: nodeId,
        line_items: { 0: { price: o.price, quantity: 1 } },
        subscription_data: { trial_end: trial, metadata: { nodeId, nodeAddress } },
        metadata: { nodeId },
      };
      if (embedded) {
        // Shown in the pay window inside the node; it says "done" itself, so Stripe never redirects.
        const s = await stripe<{ client_secret: string }>('POST', '/checkout/sessions', { ...common, ui_mode: 'embedded', redirect_on_completion: 'never' });
        return { clientSecret: s.client_secret, payUrl: o.payUrl };
      }
      const s = await stripe<{ id: string; url: string }>('POST', '/checkout/sessions', {
        ...common,
        success_url: `${returnUrl}${sep}billing=done&session={CHECKOUT_SESSION_ID}`,
        cancel_url: `${returnUrl}${sep}billing=cancelled`,
      });
      return { url: s.url };
    },
    /** After checkout: which subscription it made (only if that checkout was this node's). */
    async confirm(nodeId: string, sessionId: string) {
      if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return { subscriptionId: null };
      const s = await stripe<{ client_reference_id: string | null; subscription: string | null; status: string }>('GET', `/checkout/sessions/${sessionId}`);
      return { subscriptionId: s.client_reference_id === nodeId && s.status === 'complete' ? s.subscription : null };
    },
    /** What one identity check costs a Little Dipper we don't host, as the owner sees it ("$5"). */
    verifyPriceLabel: (o.verifyPrice ?? VERIFY_DEFAULT).label,
    /**
     * A one-time payment for one identity check, on Stripe's own page. A node we don't host can be at any address,
     * so the pay window can't be shown inside it. Stripe sends them back with the checkout's ID.
     */
    async verifyCheckout(nodeId: string, nodeAddress: string, returnUrl: string) {
      const p = o.verifyPrice ?? VERIFY_DEFAULT;
      const sep = returnUrl.includes('?') ? '&' : '?';
      const s = await stripe<{ id: string; url: string }>('POST', '/checkout/sessions', {
        mode: 'payment', managed_payments: { enabled: true }, client_reference_id: nodeId,
        line_items: { 0: { quantity: 1, price_data: { currency: 'usd', unit_amount: p.cents, product_data: { name: 'Identity check', description: 'One identity check by Big Dipper, with one free retry if it doesn’t go through.', tax_code: p.taxCode } } } },
        metadata: { nodeId, nodeAddress, kind: 'verify' },
        success_url: `${returnUrl}${sep}verify=paid&session={CHECKOUT_SESSION_ID}`,
        cancel_url: `${returnUrl}${sep}verify=cancelled`,
      });
      return { id: s.id, url: s.url };
    },
    /** A finished identity-check payment: only if it was this node's, for a check, and paid. */
    async verifyPaid(nodeId: string, sessionId: string) {
      if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) return null;
      const s = await stripe<{ id: string; client_reference_id: string | null; status: string; payment_status: string; metadata?: Record<string, string>; created: number }>('GET', `/checkout/sessions/${sessionId}`);
      if (s.client_reference_id !== nodeId || s.metadata?.kind !== 'verify' || s.status !== 'complete' || s.payment_status !== 'paid') return null;
      return { id: s.id, at: new Date(s.created * 1000).toISOString() };
    },
    /** Stripe's own page to change the card, see invoices or cancel. */
    async portal(nodeId: string, subscriptionId: string | undefined, returnUrl: string) {
      const s = await subFor(nodeId, subscriptionId);
      if (!s) throw Object.assign(new Error('There’s no card on file for this Little Dipper yet.'), { code: 'no_subscription' });
      const p = await stripe<{ url: string }>('POST', '/billing_portal/sessions', { customer: s.customer, return_url: returnUrl });
      return { url: p.url };
    },
  };
}

export type Billing = ReturnType<typeof createBilling>;
