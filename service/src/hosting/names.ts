/**
 * Short addresses for hosted Little Dippers: jane.mylittledipper.org. Picked on the start page, before claiming,
 * because passkeys belong to the exact address they're made on.
 *
 * The zone lives in Cloudflare. Each name is one CNAME pointing at the node's own host address (ld-xxxx.fly.dev),
 * "DNS only" so the certificate is the host's and traffic goes straight to the node. No database: which node a name
 * belongs to is the CNAME itself.
 *
 * Settings: BD_NODE_DOMAIN (e.g. mylittledipper.org) and CLOUDFLARE_API_TOKEN (an "Edit zone DNS" token limited to
 * that one zone). CLOUDFLARE_ZONE_ID is optional; without it the zone is looked up by name.
 */

import { Resolver } from 'node:dns/promises';

const CF = 'https://api.cloudflare.com/client/v4';

/** Names nobody gets, so they can't pass as us or as part of the service. */
const RESERVED = new Set(['www', 'api', 'app', 'admin', 'mail', 'email', 'smtp', 'ftp', 'start', 'help', 'support', 'status', 'docs',
  'blog', 'about', 'login', 'signin', 'account', 'billing', 'pay', 'secure', 'big-dipper', 'bigdipper', 'little-dipper', 'littledipper',
  'dipper', 'official', 'team', 'staff', 'root', 'test', 'demo', 'example', 'claim', 'hosting', 'node', 'nodes', 'ns1', 'ns2', 'abuse',
  'security', 'my', 'mylittledipper', 'thebigdipper', 'postmaster', 'hostmaster', 'webmaster', 'autodiscover', 'autoconfig']);

/** A short name: 2-30 letters, digits or single hyphens, not starting or ending with one. */
export function cleanShortName(raw: string) {
  const n = String(raw || '').trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9]|-(?!-)){0,28}[a-z0-9]$/.test(n)) return { ok: false as const, message: 'Use 2 to 30 letters or numbers. A hyphen is fine in the middle.' };
  if (RESERVED.has(n) || /^ld-[0-9a-f]{8}$/.test(n)) return { ok: false as const, message: 'That one’s reserved. Try another.' };
  return { ok: true as const, name: n };
}

type Record_ = { id: string; name: string; type: string; content: string };

export function namesFromEnv(env = process.env) {
  const zone = (env.BD_NODE_DOMAIN || '').trim().toLowerCase();
  const token = (env.CLOUDFLARE_API_TOKEN || '').trim();
  if (!zone || !token) return null;
  return createNames({ zone, token, zoneId: (env.CLOUDFLARE_ZONE_ID || '').trim() || undefined });
}

export function createNames(o: { zone: string; token: string; zoneId?: string }) {
  let zoneId: Promise<string> | null = o.zoneId ? Promise.resolve(o.zoneId) : null;

  async function cf<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await fetch(`${CF}${path}`, {
      method, headers: { authorization: `Bearer ${o.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    const j = (await r.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { code: number; message: string }[] } | null;
    if (!r.ok || !j?.success) throw new Error(`Cloudflare ${method} ${path.split('?')[0]}: ${r.status} ${j?.errors?.map((e) => `${e.code} ${e.message}`).join('; ') || ''}`);
    return j.result as T;
  }

  function zid() {
    zoneId ??= cf<{ id: string }[]>('GET', `/zones?name=${encodeURIComponent(o.zone)}`)
      .then((z) => { if (!z[0]) throw new Error(`Cloudflare has no zone ${o.zone} for this token`); return z[0].id; })
      .catch((e) => { zoneId = null; throw e; });
    return zoneId;
  }

  async function recordsNamed(fqdn: string) {
    return cf<Record_[]>('GET', `/zones/${await zid()}/dns_records?name=${encodeURIComponent(fqdn)}`);
  }

  return {
    zone: o.zone,

    /** Is jane.<zone> already in use (by anything at all)? */
    async taken(name: string) {
      return (await recordsNamed(`${name}.${o.zone}`)).length > 0;
    },

    /** Point name.<zone> at a node's host address. Fails if someone took the name a moment ago. */
    async point(name: string, nodeId: string, target: string) {
      await cf('POST', `/zones/${await zid()}/dns_records`, {
        type: 'CNAME', name: `${name}.${o.zone}`, content: target, proxied: false, ttl: 60, comment: `Little Dipper ${nodeId}`,
      });
      return `${name}.${o.zone}`;
    },

    /** Wait until public resolvers (Cloudflare's and Google's) answer for the name. */
    async waitForDns(fqdn: string, timeoutMs = 60_000) {
      const r = new Resolver({ timeout: 3000, tries: 1 });
      r.setServers(['1.1.1.1', '8.8.8.8']);
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        try { if ((await r.resolveCname(fqdn)).length) return Date.now() - start; } catch { /* not yet */ }
        await new Promise((ok) => setTimeout(ok, 1000));
      }
      return -1; // carry on anyway: the host retries by itself, just more slowly
    },

    /** Free whatever names point at this node (when it's removed). */
    async releaseFor(target: string) {
      const id = await zid();
      const recs = await cf<Record_[]>('GET', `/zones/${id}/dns_records?type=CNAME&content=${encodeURIComponent(target)}`);
      for (const r of recs) await cf('DELETE', `/zones/${id}/dns_records/${r.id}`);
      return recs.length;
    },
  };
}

export type Names = ReturnType<typeof createNames>;
