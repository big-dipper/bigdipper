/**
 * Big Dipper's service: the part of Big Dipper that Little Dippers connect to. Built on the service kit, so Big Dipper
 * is a service (it interacts, holds no one's life) and never a node.
 *
 * Capabilities so far: feedback (filed in Linear), sealed copies, billing, identity checks. Later: support, interface checks, upgrades. Each
 * is one entry in `capabilities`; the platform-wide choices (storage, accounts, the support model) are still open,
 * so this stays small and stateless: no database.
 *
 * Environment:
 *   BD_IDENTITY_SECRET   required. Big Dipper's identity comes from it; keep it secret and never change it
 *                        (nodes remember the identity). On Render, use "Generate".
 *   BD_PUBLIC_URL        the address nodes reach this at (defaults to Render's RENDER_EXTERNAL_URL)
 *   LINEAR_API_KEY, LINEAR_TEAM_ID, LINEAR_LABELS (comma-separated, on every issue), LINEAR_LABEL_BUG|IDEA|QUESTION|OTHER
 *                        where feedback goes. Without them, feedback is written to ./feedback-outbox (development).
 *   FLY_API_TOKEN, FLY_ORG, FLY_REGION   turn on Big Dipper Hosting (POST /hosting/start). BD_HOSTING_IMAGE picks the
 *                        Little Dipper release; BD_HOSTING_PER_IP_PER_DAY limits new nodes per address (default 3);
 *                        BD_SITE_ORIGINS lists the site addresses allowed to call it from a browser.
 *                        BD_HOSTING_INVITE_ONLY=1 with BD_HOSTING_INVITES (comma-separated codes) requires an invite
 *                        (?invite=); off by default. BD_HOSTING_MAX_PER_DAY caps new nodes overall (default 25).
 *                        BD_HOSTING_MAX_NODES caps how many hosted nodes exist at once (default 20): our running cost.
 *                        When full, people can leave an email (POST /hosting/waitlist), filed in Linear with
 *                        LINEAR_LABEL_WAITLIST, or written to ./waitlist-outbox without Linear.
 *                        BD_NODE_DOMAIN (e.g. mylittledipper.org) with CLOUDFLARE_API_TOKEN gives new nodes a short
 *                        address picked on the start page (jane.mylittledipper.org). See hosting/names.ts.
 *   DIDIT_API_KEY, DIDIT_WORKFLOW_ID, DIDIT_WEBHOOK_SECRET, BD_VERIFY_HASH_KEY   turn on "Verify my identity"
 *                        (verify.ts; needs the R2 store too). Didit's webhook goes to /verify/didit.
 *   PORT                 default 4500
 */
import Fastify from 'fastify';
import { identityFromSecret, lookupDescriptor } from './kit/protocol.js';
import { createService, fastifyAdapter } from './kit/service.js';
import { folderSink, parseFeedback } from './feedback.js';
import { fileIssue, linearFromEnv, linearSink } from './linear.js';
import { flyFromEnv } from './hosting/fly.js';
import { removeUnclaimed, waitUntilAnswering } from './hosting/host.js';
import { cleanShortName, namesFromEnv } from './hosting/names.js';
import { backupStoreFromEnv, MAX_BACKUP_BYTES } from './backups.js';
import { billingFromEnv } from './billing.js';
import { payRoutes } from './pay.js';
import { emailRelayRoutes } from './email.js';
import { verifyFromEnv, verifyRoutes, type Plan } from './verify.js';
import { Resolver } from 'node:dns/promises';
import { ProtocolError } from './kit/protocol.js';
import type { Caller } from './kit/service.js';

const VERSION = '0.1.0';
const env = process.env;
const port = Number(env.PORT || 4500);
const address = (env.BD_PUBLIC_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/+$/, '');
if (!env.BD_IDENTITY_SECRET) throw new Error('Set BD_IDENTITY_SECRET: Big Dipper’s identity comes from it');
const identity = identityFromSecret(env.BD_IDENTITY_SECRET);

const linear = linearFromEnv();
const sink = linear ? linearSink(linear) : folderSink(env.FEEDBACK_OUTBOX || './feedback-outbox');

// Sealed copies of hosted nodes at a second company (see backups.ts). Only for nodes we host, a few a day each.
const backups = backupStoreFromEnv();
const uploadsToday = new Map<string, { day: string; n: number }>();
let hostedCache: { nodes: Map<string, string>; at: number } | null = null;
/** The hosted node behind a caller's address (its Fly app and when it was made), or null if we don't host it. */
async function hostedApp(caller: Caller): Promise<{ id: string; createdAt: string | null } | null> {
  if (env.BD_BACKUPS_ANY_NODE === '1') return { id: 'dev', createdAt: null }; // local development only
  if (!host) return null;
  let h = new URL(caller.address).hostname.toLowerCase();
  const zone = (env.BD_NODE_DOMAIN || '').trim().toLowerCase();
  if (zone && h.endsWith(`.${zone}`)) {
    // A short name: it points at the node's own host address.
    const r = new Resolver({ timeout: 3000, tries: 2 }); r.setServers(['1.1.1.1', '8.8.8.8']);
    h = (await r.resolveCname(h).catch(() => []))[0]?.toLowerCase() || '';
  }
  if (!h.endsWith('.fly.dev')) return null; // anyone can make a fly.dev app: check it's one of ours
  const id = h.split('.')[0];
  const age = hostedCache ? Date.now() - hostedCache.at : Infinity;
  // A node made a minute ago isn't in an older list yet: look again (at most every 15 seconds) before saying no.
  if (age > 5 * 60_000 || (!hostedCache!.nodes.has(id) && age > 15_000)) hostedCache = { nodes: new Map((await host.listNodes()).map((n) => [n.id, n.createdAt])), at: Date.now() };
  return hostedCache!.nodes.has(id) ? { id, createdAt: hostedCache!.nodes.get(id) ?? null } : null;
}
const hostedHere = async (caller: Caller) => !!(await hostedApp(caller));
async function backupCaller(caller: Caller) {
  if (!backups) throw new ProtocolError(503, 'backups_off', 'Sealed copies aren’t switched on at Big Dipper yet.');
  if (!(await hostedHere(caller))) throw new ProtocolError(403, 'not_hosted', 'Sealed copies are for Little Dippers that Big Dipper hosts.');
  return backups;
}

// Billing for hosted nodes (see billing.ts): the node asks for its status, a checkout link or a billing link.
const billing = billingFromEnv();
async function billingCaller(caller: Caller) {
  if (!billing) throw new ProtocolError(503, 'billing_off', 'Billing isn’t switched on at Big Dipper yet.');
  const app_ = await hostedApp(caller);
  if (!app_) throw new ProtocolError(403, 'not_hosted', 'Billing is for Little Dippers that Big Dipper hosts.');
  return { billing, createdAt: app_.createdAt };
}
/** Stripe sends people back here afterwards: only ever to the calling node's own address. */
function returnTo(caller: Caller, raw: unknown) {
  const u = String(raw || '');
  if (!u.startsWith(`${caller.address}/`)) throw new ProtocolError(400, 'bad_return', 'The return address must be on your own Little Dipper.');
  return u;
}
const stripeErr = (e: unknown) => {
  const x = e as Error & { code?: string };
  if (x.code) throw new ProtocolError(409, x.code, x.message);
  app.log.warn({ err: String(e) }, 'billing call failed');
  throw new ProtocolError(502, 'billing_unavailable', 'Billing couldn’t be reached just now. Try again in a minute.');
};

/**
 * Verify my identity (verify.ts), for any Little Dipper (owner, Dec 25 and 27: a Big Dipper service, separate from
 * hosting). Hosted nodes: included once their plan is paid (owner, Dec 23: not during the trial).
 * Every other node pays per check (billing.ts verifyCheckout). A failed check gets one free retry either way.
 * BD_VERIFY_ANY_NODE=1 lets any node in for free (sandbox only).
 */
async function verifyCaller(caller: Caller): Promise<{ v: NonNullable<typeof verify>; plan: Plan }> {
  if (!verify) throw new ProtocolError(503, 'verify_off', 'Identity checks aren’t switched on at Big Dipper yet.');
  if (env.BD_VERIFY_ANY_NODE === '1') return { v: verify, plan: 'included' };
  const a = await hostedApp(caller);
  if (!a) {
    if (!billing) throw new ProtocolError(503, 'verify_off', 'Paying for identity checks isn’t switched on at Big Dipper yet.');
    return { v: verify, plan: 'pay' };
  }
  const plan = billing ? await billing.status(caller.id, a.createdAt).catch(stripeErr) : null;
  if (plan?.state !== 'active') throw new ProtocolError(403, 'plan_not_started', 'You can verify your identity once your plan starts, after the free trial.');
  return { v: verify, plan: 'included' };
}

let verify: ReturnType<typeof verifyFromEnv> = null;
const app = Fastify({ logger: { level: env.LOG_LEVEL || 'info' }, trustProxy: true, bodyLimit: 8 * 1024 * 1024 });

const service = createService({
  identity, address, displayName: 'Big Dipper', version: VERSION,
  log: (msg, extra) => app.log.info({ extra }, msg),
  capabilities: {
    async feedback({ caller, data }) {
      const f = parseFeedback(caller, data);
      const { reference } = await sink.file(f);
      app.log.info({ reference, from: caller.id, type: f.type, screenshot: !!f.screenshot }, 'feedback filed');
      // A note in their Messages too, after we've answered, so they have it later.
      setTimeout(() => {
        service.sendMessage(caller, `Thanks for your ${f.type === 'other' ? 'feedback' : f.type === 'idea' ? 'idea' : f.type === 'question' ? 'question' : 'bug report'}. It’s filed as ${reference}. If we need more, or when there’s news, we’ll write here.`)
          .catch((e) => app.log.warn({ err: String(e) }, 'could not send the thank-you message'));
      }, 1500);
      return { reference };
    },
    async 'backup.upload'({ caller, data }) {
      const store = await backupCaller(caller);
      const size = Number(data.size);
      if (!Number.isFinite(size) || size <= 0 || size > MAX_BACKUP_BYTES) throw new ProtocolError(400, 'too_large', 'That backup is bigger than one copy can be.');
      const day = new Date().toISOString().slice(0, 10);
      const u = uploadsToday.get(caller.id);
      const n = u?.day === day ? u.n + 1 : 1;
      if (n > 6) throw new ProtocolError(429, 'too_many', 'Enough copies for today. The next one goes with tonight’s backup.');
      uploadsToday.set(caller.id, { day, n });
      const { key, url } = store.uploadUrl(caller.id, String(data.backupId || 'backup'), String(data.at || ''));
      app.log.info({ from: caller.id, key, size }, 'backup upload link');
      return { url, key };
    },
    async 'billing.status'({ caller, data }) {
      const b = await billingCaller(caller);
      return await b.billing.status(caller.id, b.createdAt, String(data.subscriptionId || '') || undefined).catch(stripeErr);
    },
    async 'billing.checkout'({ caller, data }) {
      const b = await billingCaller(caller);
      return await b.billing.checkout(caller.id, caller.address, b.createdAt, returnTo(caller, data.returnUrl), data.embedded === true).catch(stripeErr);
    },
    async 'billing.confirm'({ caller, data }) {
      const b = await billingCaller(caller);
      const r = await b.billing.confirm(caller.id, String(data.sessionId || '')).catch(stripeErr);
      // Paid while paused: wake it now, not at the next sweep.
      const a = await hostedApp(caller);
      if (r.subscriptionId && a && host && a.id !== 'dev' && (await host.pausedSince(a.id).catch(() => null))) {
        await host.setAwake(a.id, true).catch((e) => app.log.warn({ err: String(e), node: a.id }, 'could not wake a node that just paid'));
        app.log.info({ node: a.id }, 'woke a paused node after payment');
      }
      return r;
    },
    async 'billing.portal'({ caller, data }) {
      const b = await billingCaller(caller);
      return await b.billing.portal(caller.id, String(data.subscriptionId || '') || undefined, returnTo(caller, data.returnUrl)).catch(stripeErr);
    },
    async 'verify.start'({ caller, data }) {
      const expect = data.expect && typeof data.expect === 'object' ? data.expect as { legalName?: string; birthDate?: string } : null;
      const { v, plan } = await verifyCaller(caller);
      return await v.start(caller.id, caller.address, data.returnTo ? String(data.returnTo) : null, expect, plan);
    },
    async 'verify.status'({ caller }) {
      if (!verify) throw new ProtocolError(503, 'verify_off', 'Identity checks aren’t switched on at Big Dipper yet.');
      // Whether this node may start a check yet, and why not (the app shows the reason); and whether it pays first.
      const r = await verifyCaller(caller).then((x) => ({ plan: x.plan, why: null }), (e: ProtocolError) => ({ plan: 'included' as Plan, why: e.code }));
      // Paid, but closed the page before coming back: ask Stripe about the checkout they opened.
      const open = r.plan === 'pay' && billing ? await verify.openCheckout(caller.id, caller.address) : null;
      if (open && billing) {
        const p = await billing.verifyPaid(caller.id, open).catch(() => null);
        if (p) await verify.addPayment(caller.id, caller.address, p);
      }
      return { ...(await verify.status(caller.id, r.plan)), eligible: !r.why, notEligible: r.why, plan: r.plan, ...(r.plan === 'pay' && billing ? { price: billing.verifyPriceLabel } : {}) };
    },
    /** A node we don't host pays for one check, on Stripe's own page. */
    async 'verify.checkout'({ caller, data }) {
      const { v, plan } = await verifyCaller(caller);
      if (plan !== 'pay' || !billing) throw new ProtocolError(409, 'included', 'Your identity check is included with hosting.');
      if (!(await v.status(caller.id, plan)).needsPayment) throw new ProtocolError(409, 'already_paid', 'Your check is already paid for.');
      const c = await billing.verifyCheckout(caller.id, caller.address, returnTo(caller, data.returnUrl)).catch(stripeErr);
      await v.openCheckout(caller.id, caller.address, c.id);
      return { url: c.url };
    },
    /** Back from Stripe: keep the payment, only if Stripe says it's this node's and paid. */
    async 'verify.confirm'({ caller, data }) {
      const { v, plan } = await verifyCaller(caller);
      if (plan !== 'pay' || !billing) return { paid: false };
      const p = await billing.verifyPaid(caller.id, String(data.sessionId || '')).catch(stripeErr);
      if (p) await v.addPayment(caller.id, caller.address, p);
      return { paid: !!p };
    },
    async 'verify.collected'({ caller, data }) {
      if (!verify) throw new ProtocolError(503, 'verify_off', 'Identity checks aren’t switched on at Big Dipper yet.');
      return await verify.collected(caller.id, String(data.id || ''));
    },
    async 'verify.remove'({ caller }) {
      if (!verify) throw new ProtocolError(503, 'verify_off', 'Identity checks aren’t switched on at Big Dipper yet.');
      const r = await verify.remove(caller.id);
      app.log.info({ from: caller.id }, 'identity verification removed at the owner’s request');
      return r;
    },
    async 'backup.delete'({ caller }) {
      const store = await backupCaller(caller);
      const deleted = await store.deleteAll(caller.id);
      app.log.info({ from: caller.id, deleted }, 'backups deleted at the owner’s request');
      return { deleted };
    },
  },
});

verify = verifyFromEnv({
  store: backups, identity, address,
  log: (msg, extra) => app.log.info(extra ?? {}, msg),
  notify: async (nodeId, nodeAddress, text) => {
    const d = await lookupDescriptor(nodeAddress);
    if (d.nodeId !== nodeId) throw new Error('a different node answers at that address now');
    await service.sendMessage({ id: d.nodeId, address: nodeAddress, signingKey: d.signingKey, displayName: d.displayName, version: d.version }, text);
  },
});
fastifyAdapter(app, service);
payRoutes(app);
verifyRoutes(app, verify, { id: identity.id, publicKey: identity.publicKey, address });
// Email in: Cloudflare's Email Worker hands each message to us for the node it's for (see email.ts).
if (env.BD_EMAIL_RELAY_SECRET && env.BD_NODE_DOMAIN) emailRelayRoutes(app, { identity, secret: env.BD_EMAIL_RELAY_SECRET, zone: env.BD_NODE_DOMAIN.trim().toLowerCase(), isHosted: (address) => hostedHere({ id: '', address, signingKey: '', displayName: null, version: null }) });

// Big Dipper Hosting: "Get my Little Dipper" creates a node and sends the person straight to its claim page.
// No Big Dipper account: their node is their account. Off unless FLY_API_TOKEN and FLY_ORG are set.
const host = flyFromEnv();
const siteOriginsAll = (env.BD_SITE_ORIGINS || 'https://bigdipper.onrender.com').split(',').map((s) => s.trim());
if (!host) {
  // Hosting not switched on here: say so plainly, so the page doesn't blame the visitor's connection.
  app.post('/hosting/start', async (req, reply) => {
    const origin = String(req.headers.origin || '');
    if (siteOriginsAll.includes(origin)) reply.header('access-control-allow-origin', origin).header('vary', 'origin');
    return reply.code(503).send({ error: 'hosting_closed', message: 'We’re not creating new Little Dippers right now. Please try again a little later.' });
  });
}
if (host) {
  const image = env.BD_HOSTING_IMAGE || 'ghcr.io/big-dipper/littledipper:latest';
  const perIpPerDay = Number(env.BD_HOSTING_PER_IP_PER_DAY || 3);
  const recent = new Map<string, number[]>();
  // Invites only if BD_HOSTING_INVITE_ONLY=1 (owner, Nov 19: the start page stays open, so the experience is real).
  const invites = env.BD_HOSTING_INVITE_ONLY === '1' ? (env.BD_HOSTING_INVITES || '').split(',').map((s) => s.trim()).filter(Boolean) : [];
  // A daily cap on new nodes overall, so a robot that finds the page can't run up the bill.
  const maxPerDay = Number(env.BD_HOSTING_MAX_PER_DAY || 25);
  let made: number[] = [];
  const names = namesFromEnv();
  // How many hosted nodes may exist at once, counted from the host itself (so a restart can't reset it).
  const maxNodes = Number(env.BD_HOSTING_MAX_NODES || 20);
  // Every ten minutes, remove nodes nobody claimed within the hour.
  setInterval(() => { removeUnclaimed(host, 3600_000, (m) => app.log.info(m), async (id) => names?.releaseFor(host.dnsTarget(id))).catch((e) => app.log.warn({ err: String(e) }, 'unclaimed cleanup failed')); }, 10 * 60_000).unref();
  const siteOrigins = (env.BD_SITE_ORIGINS || 'https://bigdipper.onrender.com').split(',').map((s) => s.trim());
  // Short addresses: is jane.mylittledipper.org free? The start page asks as the person types.
  app.get('/hosting/name', async (req, reply) => {
    const origin = String(req.headers.origin || '');
    if (siteOrigins.includes(origin)) reply.header('access-control-allow-origin', origin).header('vary', 'origin');
    if (!names) return { enabled: false };
    const raw = String((req.query as { name?: string }).name || '');
    if (!raw) return { enabled: true, zone: names.zone };
    const c = cleanShortName(raw);
    if (!c.ok) return { enabled: true, zone: names.zone, available: false, message: c.message };
    const taken = await names.taken(c.name);
    return { enabled: true, zone: names.zone, available: !taken, address: `${c.name}.${names.zone}`, message: taken ? 'Someone has that one. Try another.' : null };
  });
  app.post('/hosting/start', async (req, reply) => {
    const origin = String(req.headers.origin || '');
    if (siteOrigins.includes(origin)) reply.header('access-control-allow-origin', origin).header('vary', 'origin');
    // A short address, if they picked one. Checked before anything is created.
    let shortName: string | null = null;
    const asked = String((req.query as { name?: string }).name || '').trim();
    if (names && asked) {
      const c = cleanShortName(asked);
      if (!c.ok) return reply.code(400).send({ error: 'bad_name', message: c.message });
      if (await names.taken(c.name)) return reply.code(409).send({ error: 'name_taken', message: 'Someone has that one. Try another.' });
      shortName = c.name;
    }
    // While we open up slowly, a node needs an invite code (?invite=, so the browser sends no preflight).
    const invite = String((req.query as { invite?: string }).invite || '').trim();
    if (invites.length && !invites.includes(invite)) return reply.code(403).send({ error: 'invite_needed', message: 'We’re opening up slowly. Ask the person who told you about Little Dipper for an invite link.' });
    made = made.filter((t) => Date.now() - t < 86400_000);
    if (made.length >= maxPerDay) {
      app.log.warn({ maxPerDay }, 'daily cap on new hosted nodes reached');
      return reply.code(429).send({ error: 'busy_today', message: 'We’ve set up all the new Little Dippers we can today. Please try again tomorrow.' });
    }
    // Every spot costs us money every month: when they're all taken, offer the waitlist instead.
    if ((await host.listNodes()).length >= maxNodes) {
      app.log.warn({ maxNodes }, 'all hosting spots taken');
      return reply.code(503).send({ error: 'full', message: 'All our beta spots are taken right now. Leave your email and we’ll write when one opens.' });
    }
    // A brake on someone creating nodes in a loop. Stateless, so it resets when the service restarts.
    const now = Date.now();
    const times = (recent.get(req.ip) || []).filter((t) => now - t < 86400_000);
    if (times.length >= perIpPerDay) return reply.code(429).send({ error: 'too_many', message: 'That’s a lot of new Little Dippers from one place today. Try again tomorrow, or write to us.' });
    recent.set(req.ip, [...times, now]);
    made.push(Date.now());
    const hostname = shortName && names ? `${shortName}.${names.zone}` : undefined;
    const node = await host.createNode({ image, hostname, env: { LD_HOSTED_BY: 'bigdipper', LD_BIG_DIPPER_URL: address } });
    if (shortName && names && hostname) {
      try {
        await names.point(shortName, node.id, host.dnsTarget(node.id));
        // Ask for the certificate only once public DNS shows the new name: asked too early, the host's first check
        // fails and it waits minutes before trying again.
        const td = Date.now();
        await names.waitForDns(hostname, 60_000);
        app.log.info({ node: node.id, dnsMs: Date.now() - td }, 'short address in public DNS');
        await host.addHostname(node.id, hostname);
      } catch (e) {
        // Never leave half a node, or a name pointing nowhere.
        await host.destroy(node.id).catch(() => {});
        await names.releaseFor(host.dnsTarget(node.id)).catch(() => {});
        app.log.warn({ err: String(e) }, 'short address failed');
        return reply.code(409).send({ error: 'name_failed', message: 'We couldn’t set up that address just now. Try again, or pick another name.' });
      }
    }
    // First the node itself (on the host's own address), then its short address, which also needs DNS and a
    // certificate. Timed, so we can see where any wait comes from.
    const t0 = Date.now();
    await waitUntilAnswering(`https://${host.dnsTarget(node.id)}`, 180_000);
    const nodeMs = Date.now() - t0;
    if (hostname) await waitUntilAnswering(node.url, 600_000);
    app.log.info({ node: node.id, nodeMs, addressMs: hostname ? Date.now() - t0 - nodeMs : 0 }, 'hosted node answering');
    app.log.info({ node: node.id, region: node.region }, 'hosted node created');
    return { url: node.url, claimUrl: node.claimUrl };
  });
}
// The waitlist for hosting spots. The email comes in the body (never the address bar), as text/plain so the
// browser sends no preflight. Used only to tell them a spot is open.
{
  const waitIps = new Map<string, number[]>();
  const waitLabel = (env.LINEAR_LABEL_WAITLIST || '').trim();
  app.options('/hosting/waitlist', async (req, reply) => {
    const origin = String(req.headers.origin || '');
    if (siteOriginsAll.includes(origin)) reply.header('access-control-allow-origin', origin).header('access-control-allow-headers', 'content-type').header('vary', 'origin');
    return reply.code(204).send();
  });
  app.post('/hosting/waitlist', async (req, reply) => {
    const origin = String(req.headers.origin || '');
    if (siteOriginsAll.includes(origin)) reply.header('access-control-allow-origin', origin).header('vary', 'origin');
    let email = '';
    try { const b = req.body; email = String((typeof b === 'string' ? JSON.parse(b) : (b as { email?: string })).email || '').trim(); } catch { /* checked below */ }
    if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply.code(400).send({ error: 'bad_email', message: 'That doesn’t look like an email address.' });
    const now = Date.now();
    const times = (waitIps.get(req.ip) || []).filter((t) => now - t < 86400_000);
    if (times.length >= 5) return reply.code(429).send({ error: 'too_many', message: 'We have your email already. We’ll write when a spot opens.' });
    waitIps.set(req.ip, [...times, now]);
    const when = new Date().toISOString();
    if (linear) {
      await fileIssue(linear, `Waitlist: ${email}`,
        `Asked for a Big Dipper Hosting spot on ${when}, when all spots were taken.\n\nEmail them when a spot opens (raise BD_HOSTING_MAX_NODES first), then mark this Done. Use the email for nothing else, and delete it once they have a spot or say no.`,
        waitLabel ? [waitLabel] : []);
    } else {
      const { mkdir, appendFile } = await import('node:fs/promises');
      const dir = env.WAITLIST_OUTBOX || './waitlist-outbox';
      await mkdir(dir, { recursive: true });
      await appendFile(`${dir}/waitlist.txt`, `${when}\t${email}\n`);
    }
    app.log.info('waitlist signup filed');
    return { ok: true };
  });
}
app.get('/', async () => ({ service: 'Big Dipper', id: identity.id, version: VERSION, capabilities: service.descriptor().capabilities }));

await app.listen({ port, host: '0.0.0.0' });
// Pausing and waking hosted nodes by what Stripe says (see billing.ts lapse()). Every 6 hours, and soon after start.
// Removing nodes paused for ~90 days is not automated yet: it's logged, for a person to do (keeping the sealed copy).
/**
 * A node paused longer than BD_PAUSE_REMOVE_DAYS (default 90): keep its newest sealed copy for a year, then remove its
 * computer and free its name. Only with BD_PAUSE_REMOVE=on; otherwise it's logged for a person to decide. Never
 * removes a node that has no sealed copy to keep.
 */
const removeAfterDays = Number(env.BD_PAUSE_REMOVE_DAYS || 90);
async function removePaused(n: { id: string; url: string }, since: string) {
  if (env.BD_PAUSE_REMOVE !== 'on') { app.log.warn({ node: n.id, pausedSince: since }, `paused over ${removeAfterDays} days: due for removal (BD_PAUSE_REMOVE is off)`); return; }
  if (!host) return;
  if (!backups) { app.log.warn({ node: n.id }, 'not removing a long-paused node: no backup store to keep its copy in'); return; }
  const { nodeId } = await lookupDescriptor(n.url);
  const kept = await backups.keepNewest(nodeId);
  if (!kept) { app.log.warn({ node: n.id, nodeId }, 'not removing a long-paused node: it has no sealed copy to keep'); return; }
  await host.destroy(n.id);
  await namesFromEnv()?.releaseFor(host.dnsTarget(n.id)).catch(() => {});
  app.log.info({ node: n.id, nodeId, kept, pausedSince: since }, 'removed a long-paused node; its sealed copy is kept for a year');
}

async function sweepPauses() {
  if (!host || !billing) return;
  const zone = (env.BD_NODE_DOMAIN || '').trim().toLowerCase();
  const resolver = new Resolver({ timeout: 3000, tries: 2 }); resolver.setServers(['1.1.1.1', '8.8.8.8']);
  const appOf = async (address: string) => {
    let h = (() => { try { return new URL(address).hostname.toLowerCase(); } catch { return ''; } })();
    if (zone && h.endsWith(`.${zone}`)) h = (await resolver.resolveCname(h).catch(() => []))[0]?.toLowerCase() || '';
    return h.endsWith('.fly.dev') ? h.split('.')[0] : null;
  };
  const rank = (st: string) => (['trialing', 'active', 'past_due', 'unpaid'].includes(st) ? 2 : 1);
  const subs = new Map<string, Awaited<ReturnType<typeof billing.allSubscriptions>>[number]>();
  for (const sub of await billing.allSubscriptions()) {
    const id = await appOf(sub.metadata?.nodeAddress || '');
    if (!id) continue;
    const had = subs.get(id);
    if (!had || rank(sub.status) > rank(had.status)) subs.set(id, sub);
  }
  for (const n of await host.listNodes()) {
    try {
      const l = billing.lapseFor(subs.get(n.id) ?? null, n.createdAt);
      const since = await host.pausedSince(n.id);
      if (l.paused && !since) { await host.setAwake(n.id, false); app.log.info({ node: n.id, lapsedAt: l.lapsedAt }, 'paused (payment lapsed past the grace period)'); }
      else if (!l.paused && since) { await host.setAwake(n.id, true); app.log.info({ node: n.id }, 'woke (paid up)'); }
      else if (l.paused && since && Date.now() - Date.parse(since) > removeAfterDays * 86400_000) await removePaused(n, since);
    } catch (e) {
      app.log.warn({ node: n.id, err: String(e) }, 'pause sweep: skipped a node');
    }
  }
}
if (host && billing && env.BD_PAUSE_SWEEP !== 'off') {
  setTimeout(() => { sweepPauses().catch((e) => app.log.warn({ err: String(e) }, 'pause sweep failed')); }, 60_000).unref();
  setInterval(() => { sweepPauses().catch((e) => app.log.warn({ err: String(e) }, 'pause sweep failed')); }, 6 * 3600_000).unref();
}

app.log.info(`Big Dipper service ${identity.id} at ${address}; feedback goes to ${sink.name}`);
