/**
 * The pay window: the only page that runs Stripe's code, served on its own address (pay.thebigdipper.org) so it
 * shares nothing with the rest of Big Dipper. A hosted Little Dipper shows it in a window inside Settings → Hosting.
 * Because it's a different site, the browser walls it off: it can't read or touch anything in the node, and the
 * node's own security policy allows no outside code except this one window.
 *
 * What it gets: the checkout's client secret, in the URL fragment (never sent to any server), and the node's address
 * to send one message back to ("complete", with the checkout's ID). The node never takes that message's word for
 * it: it asks Big Dipper, over its signed connection, what actually happened.
 *
 * Settings: STRIPE_PUBLISHABLE_KEY. BD_PAY_FRAME_ANCESTORS: who may show this page in a window (default: hosted
 * nodes' addresses).
 */
import type { FastifyInstance } from 'fastify';

const STRIPE = 'https://js.stripe.com https://*.js.stripe.com';

export function payRoutes(app: FastifyInstance, env = process.env) {
  const pk = (env.STRIPE_PUBLISHABLE_KEY || '').trim();
  const ancestors = (env.BD_PAY_FRAME_ANCESTORS || 'https://*.mylittledipper.org https://*.fly.dev').trim();
  // Who the page will answer: the same list, as patterns (http://localhost:* allowed only when listed).
  const allowed = ancestors.split(/\s+/).map((a) => new RegExp(`^${a.replace(/[.]/g, '\\.').replace(/\*/g, '[a-z0-9-]+')}$`, 'i'));

  const csp = [
    "default-src 'none'",
    `script-src 'self' ${STRIPE}`,
    "style-src 'self' 'unsafe-inline'",
    `frame-src ${STRIPE} https://hooks.stripe.com https://checkout.stripe.com https://*.stripe.com https://*.link.com`,
    'connect-src https://api.stripe.com https://*.stripe.com https://*.link.com',
    'img-src data: https://*.stripe.com https://*.link.com',
    "font-src 'self' https://*.stripe.com",
    `frame-ancestors ${ancestors}`,
    "base-uri 'none'", "form-action 'none'",
  ].join('; ');
  const secure = (reply: { header: (k: string, v: string) => unknown }) => {
    reply.header('content-security-policy', csp);
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
  };

  app.get('/pay', async (_req, reply) => {
    secure(reply);
    reply.type('text/html; charset=utf-8');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Add a card · Big Dipper</title>
<style>html,body{margin:0;background:#fff;font:15px/1.4 system-ui,-apple-system,sans-serif;color:#0b1640}#msg{padding:28px;text-align:center;color:#5b6487}</style>
<script src="https://js.stripe.com/v3/"></script><script src="/pay.js" data-pk="${pk.replace(/[^A-Za-z0-9_]/g, '')}" data-allowed="${encodeURIComponent(JSON.stringify(allowed.map((r) => r.source)))}"></script>
</head><body><div id="msg">Loading Stripe’s secure form…</div><div id="checkout"></div></body></html>`;
  });

  app.get('/pay.js', async (_req, reply) => {
    secure(reply);
    reply.type('text/javascript; charset=utf-8');
    return `(() => {
  const me = document.currentScript;
  const pk = me.dataset.pk;
  const allowed = JSON.parse(decodeURIComponent(me.dataset.allowed)).map((s) => new RegExp(s, 'i'));
  const f = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname); // the secret leaves the address bar at once
  const secret = f.get('cs') || '';
  const parent = f.get('origin') || '';
  // This script runs in the page's head, before the body exists: look the message up when it's needed.
  const say = (t) => { const msg = document.getElementById('msg'); if (msg) { msg.textContent = t; msg.style.display = t ? 'block' : 'none'; } };
  // Only ever answer a node's own address (never '*').
  const tell = (m) => { if (allowed.some((r) => r.test(parent))) window.parent.postMessage({ source: 'big-dipper-pay', ...m }, parent); };
  if (!pk || !/^cs_[A-Za-z0-9_]+_secret_[A-Za-z0-9_%=-]+$/.test(secret)) { window.addEventListener('load', () => say('This payment link isn’t valid. Close this window and try again.')); return; }
  window.addEventListener('load', async () => {
    try {
      const stripe = Stripe(pk);
      const checkout = await stripe.initEmbeddedCheckout({ clientSecret: secret, onComplete: () => tell({ status: 'complete', session: secret.split('_secret_')[0] }) });
      say('');
      checkout.mount('#checkout');
      tell({ status: 'ready' });
    } catch (e) { say('Stripe’s form couldn’t load. Close this window and try again, or use Stripe’s own page.'); tell({ status: 'error' }); }
  });
})();`;
  });
}
