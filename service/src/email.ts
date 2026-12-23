/**
 * Email in (LD-128): the relay between Cloudflare and a hosted Little Dipper. Cloudflare receives mail for the node
 * zone (jane@mylittledipper.org) and a small Email Worker (email-worker/) streams each message here as it came
 * (message/rfc822, who it's for in X-Rcpt-To and X-Mail-From), with a shared secret. We pass it, signed, to the node whose short address it is (POST /peer/email), and tell the Worker what the
 * node said, so a sender who's turned away hears why at once. Nothing is kept here.
 *
 * Who may send is the node's call, made from the message's own signatures (Little Dipper's emailIn.ts): we only make
 * sure it's a node we host.
 *
 * Settings: BD_EMAIL_RELAY_SECRET (the Worker sends it), BD_NODE_DOMAIN (the zone).
 */
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { lookupDescriptor, ProtocolError, sendSigned, type Identity } from './kit/protocol.js';

/** The largest email passed on (Little Dipper takes up to 15 MB). */
export const EMAIL_MAX_BYTES = 15 * 1024 * 1024;

type Answer = { accepted: boolean; code?: string; message?: string; documents?: number };

export function emailRelayRoutes(app: FastifyInstance, o: { identity: Identity; secret: string; zone: string; isHosted: (address: string) => Promise<boolean> }) {
  const secret = Buffer.from(o.secret);
  const authorized = (h: unknown) => {
    const got = Buffer.from(String(h || '').replace(/^Bearer\s+/i, ''));
    return got.length === secret.length && crypto.timingSafeEqual(got, secret);
  };
  const no = (code: string, message: string): Answer => ({ accepted: false, code, message });

  // The Worker streams the message as it came (no work for it to do); who it's for comes in headers.
  app.addContentTypeParser('message/rfc822', { parseAs: 'buffer', bodyLimit: EMAIL_MAX_BYTES }, (_req, body, done) => done(null, body));
  app.post('/email/relay', { bodyLimit: EMAIL_MAX_BYTES }, async (req, reply) => {
    if (!authorized(req.headers.authorization)) return reply.code(401).send(no('unauthorized', 'Not from our mail relay'));
    const raw = Buffer.isBuffer(req.body) ? req.body : null;
    const rcpt = String(req.headers['x-rcpt-to'] || '').trim().toLowerCase();
    const mailFrom = String(req.headers['x-mail-from'] || '').trim();
    const m = rcpt.match(/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)@(.+)$/);
    if (!m || m[2] !== o.zone) return no('no_such_address', 'There’s no Little Dipper at that address.');
    if (!raw?.length) return no('empty', 'That email was empty.');
    // BD_EMAIL_DEV_ADDRESS: local development only, every address goes to one local node.
    const address = process.env.BD_EMAIL_DEV_ADDRESS || `https://${m[1]}.${o.zone}`;
    if (!(await o.isHosted(address).catch(() => false))) return no('no_such_address', 'There’s no Little Dipper at that address.');
    try {
      const d = await lookupDescriptor(address); // also wakes a node that's asleep
      const r = await sendSigned<Answer>(o.identity, address, '/peer/email', { type: 'email.in', to: d.nodeId, rcpt, mailFrom, raw: raw.toString('base64') });
      app.log.info({ to: m[1], accepted: r.accepted, code: r.code }, 'email relayed');
      return r;
    } catch (e) {
      const code = e instanceof ProtocolError ? e.code : 'unreachable';
      app.log.warn({ to: m[1], code }, 'email not delivered');
      if (code === 'paused') return no('paused', 'This Little Dipper is paused for now.');
      // Anything else: tell the Worker to try later (Cloudflare can't queue, so the sender's server will retry).
      return reply.code(503).send(no('try_later', 'This Little Dipper can’t take email right now. Try again later.'));
    }
  });
}
