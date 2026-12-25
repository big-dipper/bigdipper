/**
 * Sealed copies of hosted Little Dippers, kept at a second company (Cloudflare R2; any S3-compatible store works).
 *
 * A node asks over a signed call (capability backup.upload) and gets a one-time link, valid 15 minutes, that can put
 * one file into its own folder (nodes/<nodeId>/). The file is the node's backup exactly as it made it: encrypted with
 * the node's key, which we never have. So Big Dipper can hand out links and delete copies, but can't open any.
 * Expiry after 30 days is a lifecycle rule on the bucket, not code. backup.delete removes a node's whole folder, when
 * its owner turns copies off.
 *
 * Settings: R2_ENDPOINT (https://<account>.r2.cloudflarestorage.com), R2_BUCKET, R2_ACCESS_KEY_ID,
 * R2_SECRET_ACCESS_KEY. The key should reach this bucket only. Without them, backups are off and nodes are told so.
 *
 * Kept copies: when a long-paused node's computer is removed, its newest copy is first copied to kept/<nodeId>/,
 * which a second lifecycle rule deletes after a year (the terms promise it). Still sealed: only the recovery kit opens it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (k: crypto.BinaryLike, s: string) => crypto.createHmac('sha256', k).update(s).digest();

export function backupStoreFromEnv(env = process.env) {
  const endpoint = (env.R2_ENDPOINT || '').replace(/\/+$/, '');
  const bucket = env.R2_BUCKET || '';
  const id = env.R2_ACCESS_KEY_ID || '';
  const secret = env.R2_SECRET_ACCESS_KEY || '';
  if (!endpoint || !bucket || !id || !secret) return null;
  return createBackupStore({ endpoint, bucket, id, secret });
}

export function createBackupStore(o: { endpoint: string; bucket: string; id: string; secret: string; region?: string }) {
  const host = new URL(o.endpoint).host;
  const region = o.region || 'auto';

  /** A SigV4 pre-signed URL: anyone holding it can do exactly this one thing, until it expires. */
  function presign(method: 'GET' | 'PUT' | 'DELETE', key: string, query: Record<string, string> = {}, expires = 900) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const date = amzDate.slice(0, 8);
    const scope = `${date}/${region}/s3/aws4_request`;
    const path = `/${o.bucket}${key ? `/${key.split('/').map(enc).join('/')}` : ''}`;
    const q: Record<string, string> = {
      ...query, 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${o.id}/${scope}`,
      'X-Amz-Date': amzDate, 'X-Amz-Expires': String(expires), 'X-Amz-SignedHeaders': 'host',
    };
    const qs = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join('&');
    const canonical = [method, path, qs, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
    const kSign = hmac(hmac(hmac(hmac(`AWS4${o.secret}`, date), region), 's3'), 'aws4_request');
    return `${o.endpoint}${path}?${qs}&X-Amz-Signature=${crypto.createHmac('sha256', kSign).update(toSign).digest('hex')}`;
  }

  const safe = (nodeId: string) => nodeId.replace(/[^A-Za-z0-9_-]/g, '');
  const folder = (nodeId: string) => `nodes/${safe(nodeId)}/`;
  const keptFolder = (nodeId: string) => `kept/${safe(nodeId)}/`;
  /** Names start with the date, so the last in order is the newest. */
  const newest = (keys: string[]) => keys.filter((k) => k.endsWith('.ldbackup')).sort().at(-1) ?? null;

  async function list(prefix: string) {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const r = await fetch(presign('GET', '', { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) }), { signal: AbortSignal.timeout(20_000) });
      const xml = await r.text();
      if (!r.ok) throw new Error(`backup store list: ${r.status} ${xml.slice(0, 200)}`);
      for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(m[1].replace(/&amp;/g, '&'));
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? xml.match(/<NextContinuationToken>([^<]+)</)?.[1] : undefined;
    } while (token);
    return keys;
  }

  return {
    /** A one-time upload link for one backup, into the node's own folder. */
    uploadUrl(nodeId: string, backupId: string, at: string) {
      const day = /^\d{4}-\d{2}-\d{2}/.test(at) ? at.slice(0, 10) : new Date().toISOString().slice(0, 10);
      const key = `${folder(nodeId)}${day}-${backupId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60)}.ldbackup`;
      return { key, url: presign('PUT', key) };
    },
    /** How many copies a node has here (for checks and support). */
    async count(nodeId: string) { return (await list(folder(nodeId))).length; },
    /** Delete every copy a node has here. */
    async deleteAll(nodeId: string) {
      const keys = await list(folder(nodeId));
      for (const k of keys) {
        const r = await fetch(presign('DELETE', k), { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
        if (!r.ok && r.status !== 404) throw new Error(`backup store delete: ${r.status}`);
      }
      return keys.length;
    },
    /** A short-lived download link, for a restore the owner asked for (at most 7 days, SigV4's limit). */
    downloadUrl(key: string, expires = 900) { return presign('GET', key, {}, Math.min(expires, 7 * 86400)); },
    /**
     * Keep a node's newest copy for a year: copy it to kept/<nodeId>/. Returns the kept key, or null if the node has
     * no copy here. Goes through a temporary file, so a big copy never sits in memory.
     */
    async keepNewest(nodeId: string): Promise<string | null> {
      const from = newest(await list(folder(nodeId)));
      if (!from) return null;
      const to = `${keptFolder(nodeId)}${from.split('/').at(-1)}`;
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bd-keep-')), 'copy');
      try {
        const got = await fetch(presign('GET', from), { signal: AbortSignal.timeout(30 * 60_000) });
        if (!got.ok || !got.body) throw new Error(`backup store read: ${got.status}`);
        await pipeline(Readable.fromWeb(got.body as import('node:stream/web').ReadableStream), fs.createWriteStream(tmp));
        const size = fs.statSync(tmp).size;
        const put = await fetch(presign('PUT', to), {
          method: 'PUT', body: Readable.toWeb(fs.createReadStream(tmp)) as unknown as BodyInit,
          headers: { 'content-length': String(size), 'content-type': 'application/octet-stream' },
          duplex: 'half', signal: AbortSignal.timeout(30 * 60_000),
        } as RequestInit);
        if (!put.ok) throw new Error(`backup store write: ${put.status}`);
        return to;
      } finally {
        fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
      }
    },
    /** The newest kept copy of a removed node, if there is one (for a support request). */
    async kept(nodeId: string) { return newest(await list(keptFolder(nodeId))); },
    list,
    /** Small JSON records in the same bucket (identity verification keeps its few facts here: see verify.ts). */
    async getJson<T>(key: string): Promise<T | null> {
      const r = await fetch(presign('GET', key), { signal: AbortSignal.timeout(20_000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`store read: ${r.status}`);
      return (await r.json()) as T;
    },
    async putJson(key: string, value: unknown) {
      const body = JSON.stringify(value);
      const r = await fetch(presign('PUT', key), { method: 'PUT', body, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }, signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`store write: ${r.status}`);
    },
    async deleteKey(key: string) {
      const r = await fetch(presign('DELETE', key), { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
      if (!r.ok && r.status !== 404) throw new Error(`store delete: ${r.status}`);
    },
  };
}

export type BackupStore = ReturnType<typeof createBackupStore>;

/** The most a single copy may be (R2 takes up to 5 GB in one upload). */
export const MAX_BACKUP_BYTES = 5 * 1024 ** 3;
