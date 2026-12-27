/**
 * Paying for an identity check (billing.ts verifyCheckout / verifyPaid), against a pretend Stripe: what's sent, and
 * that only this node's paid checkout for a check counts. Run: npx tsx scripts/verify-pay-check.ts
 */
import { billingFromEnv } from '../src/billing.js';

let failed = 0;
const ok = (label: string, cond: unknown) => { if (!cond) failed++; console.log(`${cond ? '✓' : '✗'} ${label}`); };

const sent: { method: string; url: string; body: URLSearchParams | null }[] = [];
const sessions: Record<string, object> = {};
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  sent.push({ method: init?.method || 'GET', url, body: init?.body ? new URLSearchParams(String(init.body)) : null });
  const id = url.split('/').pop()!;
  const j = url.endsWith('/checkout/sessions') ? { id: 'cs_test_new', url: 'https://checkout.stripe.com/c/pay/cs_test_new' } : sessions[id] ?? { error: { message: 'No such session' } };
  return new Response(JSON.stringify(j), { status: 'error' in j ? 404 : 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const env = { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_PRICE_ID: 'price_x' };
ok('default price is $5', billingFromEnv(env)!.verifyPriceLabel === '$5');
ok('the price is a setting', billingFromEnv({ ...env, BD_VERIFY_PRICE_CENTS: '750' })!.verifyPriceLabel === '$7.50');
ok('a mistyped price falls back to $5', billingFromEnv({ ...env, BD_VERIFY_PRICE_CENTS: '5.00' })!.verifyPriceLabel === '$5' && billingFromEnv({ ...env, BD_VERIFY_PRICE_CENTS: 'five' })!.verifyPriceLabel === '$5');

const b = billingFromEnv(env)!;
const N = 'ldn_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const r = await b.verifyCheckout(N, 'https://jane.test', 'https://jane.test/admin/settings/identity');
const c = sent.at(-1)!.body!;
ok('checkout link comes back', r.url.startsWith('https://checkout.stripe.com/'));
ok('one-time payment through Managed Payments', c.get('mode') === 'payment' && c.get('managed_payments[enabled]') === 'true');
ok('$5, in dollars, with a tax category', c.get('line_items[0][price_data][unit_amount]') === '500' && c.get('line_items[0][price_data][currency]') === 'usd' && c.get('line_items[0][price_data][product_data][tax_code]') === 'txcd_10103000');
ok('marked as this node’s identity check', c.get('client_reference_id') === N && c.get('metadata[kind]') === 'verify');
ok('back to the node, with the checkout ID', c.get('success_url') === 'https://jane.test/admin/settings/identity?verify=paid&session={CHECKOUT_SESSION_ID}');

const paid = { id: 'cs_test_ok', client_reference_id: N, status: 'complete', payment_status: 'paid', metadata: { kind: 'verify' }, created: 1767000000 };
sessions.cs_test_ok = paid;
sessions.cs_test_other = { ...paid, id: 'cs_test_other', client_reference_id: 'ldn_bbbbbbbbbbbbbbbbbbbbbbbbbb' };
sessions.cs_test_open = { ...paid, id: 'cs_test_open', status: 'open', payment_status: 'unpaid' };
sessions.cs_test_plan = { ...paid, id: 'cs_test_plan', metadata: {} };
ok('paid checkout counts', (await b.verifyPaid(N, 'cs_test_ok'))?.at === new Date(1767000000 * 1000).toISOString());
ok('another node’s checkout doesn’t', (await b.verifyPaid(N, 'cs_test_other')) === null);
ok('an unpaid checkout doesn’t', (await b.verifyPaid(N, 'cs_test_open')) === null);
ok('a hosting checkout doesn’t', (await b.verifyPaid(N, 'cs_test_plan')) === null);
ok('a malformed ID isn’t even looked up', (await b.verifyPaid(N, '../customers')) === null);

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
