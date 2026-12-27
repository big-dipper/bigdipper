/**
 * Verify my identity (LD-151..154): Big Dipper checks a person once, through Didit, and signs its own statement of
 * what was checked. The statement lives in the owner's node; businesses check it against our public key and our
 * status page, and never touch Didit.
 *
 * How it goes:
 *   1. The node asks (capability verify.start). We make a Didit session and hand back Didit's own page. The person
 *      photographs their ID and takes a selfie there: images never reach the node or Big Dipper.
 *   2. Didit tells us the result (POST /verify/didit, signed by Didit). We don't trust the webhook's copy: we fetch the
 *      decision ourselves, check every part passed, check the ID says what the profile says, and sign a statement.
 *      The node sends its profile's legal name and birth date with verify.start (owner, Dec 26: if the ID can't be
 *      matched to the profile, no statement). We hold them only until the result is in.
 *   3. The node collects it (verify.status, then verify.collected) and we forget the personal parts. We delete the
 *      Didit session at once, which deletes its images, selfie and face template.
 *
 * The statement: one signature over salted digests of each fact (in the style of SD-JWT), so the owner can show any
 * fact on its own ("over 21" without a name). The node keeps the salts and values.
 *
 * What Big Dipper keeps, in the store (R2) under verify/:
 *   nodes/<nodeId>       the node's checks: when, how they ended, its current statement's id; while a check is under
 *                        way, the profile's legal name and birth date to match against, deleted when it ends
 *   statements/<id>      a statement's status (active, replaced, withdrawn) and dates: no name, no birth date
 *   people/<hash>        one person, one verified identity: a keyed hash (HMAC) of the document's country and number,
 *                        which node it's on, and the statement's id. Keyed so nobody can guess numbers to find someone.
 *   pending/<nodeId>     the signed statement with its values, only until the node collects it
 *
 * Settings: DIDIT_API_KEY, DIDIT_WORKFLOW_ID, DIDIT_WEBHOOK_SECRET, BD_VERIFY_HASH_KEY (long and random; never
 * change it, or everyone could verify twice). Needs the R2 store. BD_VERIFY_ANY_NODE=1 lets any node try
 * (development and the sandbox only). BD_VERIFY_VALID_DAYS (default 365): how long a statement lasts before renewal
 * is due. BD_VERIFY_RENEW_EARLY_DAYS (default 30): how early renewing opens.
 */
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { canonicalJson, newId, ProtocolError, sign, type Identity } from './kit/protocol.js';
import type { BackupStore } from './backups.js';

const DIDIT = 'https://verification.didit.me';
/** How long a statement lasts before its renewal is due: BD_VERIFY_VALID_DAYS (policy not settled; owner, Dec 27). */
const VALID_DAYS = 365;
/** Renewing opens this many days before it's due. */
const RENEW_EARLY_DAYS = 30; // BD_VERIFY_RENEW_EARLY_DAYS

type Final = 'verified' | 'declined' | 'review' | 'abandoned' | 'duplicate' | 'failed';
/** What the profile says, to match the ID against. Only while the check is under way. */
type Expect = { legalName: string; birthDate: string };
type Check = { session: string; at: string; status: 'checking' | Final; reason?: string | null; expect?: Expect | null };
/** A paid check (nodes we don't host): Stripe's checkout ID and when it was paid. */
type Payment = { id: string; at: string };
type NodeRec = { nodeId: string; address: string; checks: Check[]; statementId?: string | null; payments?: Payment[]; openCheckout?: string | null; openCheckoutAt?: string | null };
/**
 * Who pays: 'included' with hosting, or 'pay' per check for nodes we don't host (owner, Dec 27).
 * A payment covers one check and its free retry: it's used up once a check after it verifies, or two don't go through.
 */
export type Plan = 'included' | 'pay';
type StatementRec = { id: string; nodeId: string; status: 'active' | 'replaced' | 'withdrawn'; issuedAt: string; renewalDue: string; vendor: 'didit'; vendorRef: string; person: string };
type PersonRec = { nodeId: string; statementId: string; at: string };
export type Statement = {
  type: 'bigdipper.identity'; version: 1; id: string; issuer: string; issuerAddress: string; subject: string;
  issuedAt: string; renewalDue: string; checked: { by: string; what: string[] };
  /** Each fact as a digest: base64url(sha256(canonicalJson([salt, name, value]))). */
  facts: Record<string, string>; status: string;
};
export type Disclosures = Record<string, { salt: string; value: unknown }>;
type Pending = { statement: Statement; signature: string; disclosures: Disclosures };

/** Plain words for each fact, in the order they're shown. */
export const FACTS = ['person', 'legalName', 'birthDate', 'over18', 'over21', 'documentCountry'] as const;

/**
 * Names compare the way people write them: capitals, accents, punctuation and spacing don't count, and a missing
 * middle name is fine. Anything else is a mismatch, nicknames and initials included. The same rule as the node's
 * (little-dipper server/src/verification.ts) and the check page's.
 */
const nameWords = (v: string) => v.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
export function namesMatch(profile: string, onId: string) {
  const p = nameWords(profile), d = nameWords(onId);
  if (!p.length || !d.length || p[0] !== d[0] || p.at(-1) !== d.at(-1)) return false;
  let i = 0;
  for (const w of d) if (w === p[i]) i++;
  return i === p.length;
}

export const factDigest = (salt: string, name: string, value: unknown) => crypto.createHash('sha256').update(canonicalJson([salt, name, value])).digest('base64url');

export function verifyFromEnv(o: { store: BackupStore | null; identity: Identity; address: string; notify: (nodeId: string, address: string, text: string) => Promise<void>; log: (msg: string, extra?: object) => void }, env = process.env) {
  const apiKey = (env.DIDIT_API_KEY || '').trim();
  const workflowId = (env.DIDIT_WORKFLOW_ID || '').trim();
  const webhookSecret = (env.DIDIT_WEBHOOK_SECRET || '').trim();
  const hashKey = (env.BD_VERIFY_HASH_KEY || '').trim();
  if (!apiKey || !workflowId || !webhookSecret || !hashKey || !o.store) return null;
  if (hashKey.length < 32) throw new Error('BD_VERIFY_HASH_KEY must be at least 32 characters');
  const days = (v: string | undefined, d: number) => { const n = Math.round(Number(v || d)); return Number.isFinite(n) && n > 0 ? n : d; };
  return createVerify({ ...o, validDays: days(env.BD_VERIFY_VALID_DAYS, VALID_DAYS), renewEarlyDays: days(env.BD_VERIFY_RENEW_EARLY_DAYS, RENEW_EARLY_DAYS), store: o.store, apiKey, workflowId, webhookSecret, hashKey, didit: (env.DIDIT_URL || DIDIT).replace(/\/+$/, '') });
}

export function createVerify(o: {
  validDays?: number; renewEarlyDays?: number;
  store: BackupStore; identity: Identity; address: string; apiKey: string; workflowId: string; webhookSecret: string; hashKey: string; didit: string;
  notify: (nodeId: string, address: string, text: string) => Promise<void>; log: (msg: string, extra?: object) => void;
}) {
  const validDays = o.validDays ?? VALID_DAYS;
  const renewEarlyDays = o.renewEarlyDays ?? RENEW_EARLY_DAYS;
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '');
  const keys = {
    node: (id: string) => `verify/nodes/${safe(id)}.json`,
    statement: (id: string) => `verify/statements/${safe(id)}.json`,
    person: (h: string) => `verify/people/${safe(h)}.json`,
    pending: (id: string) => `verify/pending/${safe(id)}.json`,
  };

  async function didit<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const r = await fetch(`${o.didit}${path}`, {
      method, headers: { 'x-api-key': o.apiKey, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    let j: unknown = null;
    try { j = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!r.ok) throw Object.assign(new Error(`Didit ${method} ${path.split('?')[0]}: ${r.status} ${text.slice(0, 200)}`), { status: r.status });
    return j as T;
  }

  const nodeRec = async (nodeId: string, address = '') => (await o.store.getJson<NodeRec>(keys.node(nodeId))) ?? { nodeId, address, checks: [] };
  const within = (iso: string, days: number) => Date.now() - Date.parse(iso) < days * 86400_000;

  /** What the owner sees: where their verification stands. */
  /** The payment that still covers a check, if any. */
  function credit(rec: NodeRec) {
    const p = rec.payments?.at(-1);
    if (!p) return null;
    const after = rec.checks.filter((c) => c.at > p.at);
    return after.some((c) => c.status === 'verified') || after.filter((c) => c.status === 'declined').length >= 2 ? null : p;
  }

  async function status(nodeId: string, plan: Plan = 'included') {
    const rec = await nodeRec(nodeId);
    const pending = await o.store.getJson<Pending>(keys.pending(nodeId));
    const st = rec.statementId ? await o.store.getJson<StatementRec>(keys.statement(rec.statementId)) : null;
    const last = rec.checks.at(-1) ?? null;
    const paid = plan === 'pay' ? credit(rec) : null;
    // Paying: the retry belongs to the payment. Hosted: one free retry per check period.
    const declines = plan === 'pay'
      ? (paid ? rec.checks.filter((c) => c.status === 'declined' && c.at > paid.at).length : 0)
      : rec.checks.filter((c) => c.status === 'declined' && within(c.at, validDays)).length;
    const current = st?.status === 'active' ? st : null;
    const canRenew = !current || Date.parse(current.renewalDue) - Date.now() < renewEarlyDays * 86400_000;
    return {
      // Verified, then removed: back to the start.
      state: last?.status === 'verified' && !current ? 'none' : last?.status ?? 'none',
      reason: last?.reason ?? null,
      checkedAt: last?.at ?? null,
      statementId: current?.id ?? null,
      issuedAt: current?.issuedAt ?? null,
      renewalDue: current?.renewalDue ?? null,
      // One free retry after a failed check, for everyone.
      canStart: canRenew && declines < 2 && last?.status !== 'review',
      retryLeft: declines < 2,
      // Nodes we don't host pay before a check starts. (A check under way was already paid for.)
      needsPayment: plan === 'pay' && !paid && last?.status !== 'checking',
      ...(pending ? { pending } : {}),
    };
  }

  /** A payment Stripe confirmed. The same checkout twice counts once. */
  async function addPayment(nodeId: string, address: string, p: Payment) {
    const rec = await nodeRec(nodeId, address);
    if (rec.openCheckout === p.id) rec.openCheckout = null;
    if ((rec.payments ?? []).some((x) => x.id === p.id)) { await o.store.putJson(keys.node(nodeId), rec); return; }
    rec.payments = [...(rec.payments ?? []), p].slice(-20);
    await o.store.putJson(keys.node(nodeId), rec);
    o.log('identity check paid', { nodeId });
  }

  /** A Didit session for this node. Asking again before finishing gets the same one back (Didit reuses it). */
  async function start(nodeId: string, address: string, returnTo?: string | null, expect?: Partial<Expect> | null, plan: Plan = 'included') {
    if (!expect) throw new ProtocolError(426, 'update_needed', 'Update your Little Dipper to verify your identity.');
    const want = { legalName: String(expect.legalName ?? '').trim().slice(0, 300), birthDate: String(expect.birthDate ?? '') };
    if (!nameWords(want.legalName).length || !/^\d{4}-\d{2}-\d{2}$/.test(want.birthDate)) throw new ProtocolError(400, 'profile_needed', 'Add your legal name and full date of birth to your profile first: your ID has to match them.');
    const s = await status(nodeId, plan);
    if (s.needsPayment) throw new ProtocolError(402, 'payment_needed', 'Pay for the check first.');
    if (s.state === 'review') throw new ProtocolError(409, 'in_review', 'A person at the checking service is looking at your last check. We’ll write when it’s done.');
    if (!s.retryLeft) throw new ProtocolError(429, 'retry_used', 'Your free retry is used. Write to support@thebigdipper.org and we’ll sort it out with you.');
    if (!s.canStart) throw new ProtocolError(409, 'already_verified', `You’re verified until ${s.renewalDue?.slice(0, 10)}. You can renew from ${renewEarlyDays} days before.`);
    // Back to the node when they're on one device; to our "go back to your computer" page when they scanned a code.
    const callback = returnTo && returnTo.startsWith(`${address}/`) ? returnTo : `${o.address}/verify/back`;
    const body = { workflow_id: o.workflowId, vendor_data: nodeId, callback, metadata: { nodeId, address } };
    const rec = await nodeRec(nodeId, address);
    type Made = { session_id: string; url: string; reused?: boolean };
    let r: Made;
    try {
      r = await didit<Made>('POST', '/v3/session/', body);
    } catch (e) {
      // An unfinished session with different details (say, the other device): drop it and start fresh.
      if ((e as { status?: number }).status !== 400) throw e;
      for (const c of rec.checks.filter((x) => x.status === 'checking')) { await forget(c.session); c.status = 'abandoned'; }
      r = await didit<Made>('POST', '/v3/session/', body);
    }
    rec.address = address;
    const c = rec.checks.find((x) => x.session === r.session_id);
    if (c) c.expect = want; else rec.checks.push({ session: r.session_id, at: new Date().toISOString(), status: 'checking', expect: want });
    rec.checks = rec.checks.slice(-20);
    await o.store.putJson(keys.node(nodeId), rec);
    o.log('identity check started', { nodeId, reused: !!r.reused });
    return { url: r.url };
  }

  async function finish(rec: NodeRec, session: string, status: Final, reason: string | null = null) {
    const c = rec.checks.find((x) => x.session === session);
    // The profile's name and birth date go as soon as the check ends, however it ends.
    if (c) { c.status = status; c.reason = reason; c.expect = null; } else rec.checks.push({ session, at: new Date().toISOString(), status, reason });
    await o.store.putJson(keys.node(rec.nodeId), rec);
  }
  /** Deleting the session deletes its images, selfie, video and face template at Didit. */
  async function forget(session: string) {
    await didit('DELETE', `/v3/session/${encodeURIComponent(session)}/delete/`).catch((e) => o.log('could not delete a Didit session; delete it in the console', { session, err: String(e) }));
  }

  type Feature = { status?: string };
  type IdDoc = Feature & { full_name?: string; first_name?: string; last_name?: string; date_of_birth?: string; document_number?: string; issuing_state?: string; document_type?: string; expiration_date?: string };
  type Decision = { status?: string; vendor_data?: string; id_verifications?: IdDoc[]; liveness_checks?: Feature[]; face_matches?: Feature[]; decision_trace?: { checks_not_passed?: unknown[] } };
  const passed = (f?: Feature[]) => !!f?.length && f.every((x) => String(x.status || '').toLowerCase() === 'approved');
  const age = (dob: string) => {
    const b = new Date(`${dob}T00:00:00Z`), n = new Date();
    return n.getUTCFullYear() - b.getUTCFullYear() - (n.getUTCMonth() < b.getUTCMonth() || (n.getUTCMonth() === b.getUTCMonth() && n.getUTCDate() < b.getUTCDate()) ? 1 : 0);
  };

  /** Didit says a session changed. Only its own fetched decision counts. */
  const working = new Set<string>();
  async function onEvent(session: string, eventStatus: string) {
    if (!/^[0-9a-f-]{36}$/i.test(session) || working.has(session)) return;
    working.add(session);
    try { await handle(session, eventStatus); } finally { working.delete(session); }
  }
  async function handle(session: string, eventStatus: string) {
    const st = eventStatus.toLowerCase();
    if (!['approved', 'declined', 'in review', 'abandoned', 'expired'].includes(st)) return;
    const d = await didit<Decision>('GET', `/v3/session/${session}/decision/`);
    const nodeId = String(d.vendor_data || '');
    if (!nodeId.startsWith('ldn_')) { o.log('Didit session without a node', { session }); return; }
    const rec = await nodeRec(nodeId);
    const done = rec.checks.find((c) => c.session === session && c.status !== 'checking' && c.status !== 'review');
    if (done) return; // Didit retries and repeats: handled already
    const tell = (text: string) => rec.address ? o.notify(nodeId, rec.address, text).catch((e) => o.log('could not tell the node', { nodeId, err: String(e) })) : Promise.resolve();
    const status = String(d.status || '').toLowerCase();

    // Owner, Dec 25: a check never waits on a person. Nobody at Big Dipper looks at anyone's ID, and the photos don't
    // sit at Didit: a check Didit can't settle by itself doesn't pass. It's deleted now, and the free retry is offered.
    if (status === 'in review') {
      await finish(rec, session, 'declined', 'We couldn’t verify your ID this time.');
      await forget(session);
      await tell('We couldn’t verify your ID this time, and the photos are deleted. You can try once more for free: Settings → Identity. Good light and the whole ID in the photo help.');
      return;
    }
    if (status === 'abandoned' || status === 'expired') { await finish(rec, session, 'abandoned'); await forget(session); return; }
    if (status === 'declined') {
      await finish(rec, session, 'declined', 'The checking service couldn’t confirm the ID and selfie match.');
      await forget(session);
      await tell('Your identity check didn’t go through. You can try once more for free: Settings → Identity. Good light and the whole ID in the photo help.');
      return;
    }
    if (status !== 'approved') return;

    const doc = d.id_verifications?.[0];
    const ok = passed(d.id_verifications) && passed(d.liveness_checks) && passed(d.face_matches) && !(d.decision_trace?.checks_not_passed?.length);
    const name = (doc?.full_name || [doc?.first_name, doc?.last_name].filter(Boolean).join(' ')).trim();
    const dob = /^\d{4}-\d{2}-\d{2}$/.test(doc?.date_of_birth || '') ? doc!.date_of_birth! : '';
    const number = String(doc?.document_number || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const country = String(doc?.issuing_state || '').toUpperCase().slice(0, 3);
    if (!ok || !name || !dob || !number) {
      o.log('approved session missing a check or a field; not signed', { session, ok, name: !!name, dob: !!dob, number: !!number });
      await finish(rec, session, 'failed', 'The check finished without everything we need. Write to support@thebigdipper.org and we’ll look into it.');
      await forget(session);
      return;
    }

    // The ID has to say what the profile says, or there's no statement (owner, Dec 26). Counts as a failed check, so
    // the free retry covers fixing a typo in the profile.
    const want = rec.checks.find((c) => c.session === session)?.expect;
    const off = !want ? ['the profile'] : [...(namesMatch(want.legalName, name) ? [] : ['legal name']), ...(want.birthDate === dob ? [] : ['date of birth'])];
    if (off.length) {
      o.log('ID doesn’t match the profile; not signed', { session, nodeId, off });
      const what = off.join(' and ');
      await finish(rec, session, 'declined', `Your ID doesn’t match the ${what} in your profile, so we didn’t verify it.`);
      await forget(session);
      await tell(`Your ID doesn’t match the ${what} in your profile, so we didn’t verify it, and the photos are deleted. Fix your profile so it says exactly what your ID says, then try once more for free: Settings → Identity.`);
      return;
    }

    // One person, one verified identity.
    const person = crypto.createHmac('sha256', o.hashKey).update(`${country}|${number}`).digest('base64url');
    const seen = await o.store.getJson<PersonRec>(keys.person(person));
    if (seen && seen.nodeId !== nodeId) {
      const other = await o.store.getJson<StatementRec>(keys.statement(seen.statementId));
      if (other?.status === 'active') {
        await finish(rec, session, 'duplicate', 'This ID is already verified on another Little Dipper. If that’s yours and you’ve moved, write to support@thebigdipper.org.');
        await forget(session);
        await tell('This ID is already verified on another Little Dipper, so we didn’t verify it here. If you’ve moved, write to support@thebigdipper.org and we’ll move it for you.');
        return;
      }
    }

    const now = new Date();
    const id = newId('vst');
    const values: Record<(typeof FACTS)[number], unknown> = { person: true, legalName: name, birthDate: dob, over18: age(dob) >= 18, over21: age(dob) >= 21, documentCountry: country || null };
    const disclosures: Disclosures = {};
    const facts: Record<string, string> = {};
    for (const f of FACTS) {
      const salt = crypto.randomBytes(16).toString('base64url');
      disclosures[f] = { salt, value: values[f] };
      facts[f] = factDigest(salt, f, values[f]);
    }
    const statement: Statement = {
      type: 'bigdipper.identity', version: 1, id, issuer: o.identity.id, issuerAddress: o.address, subject: nodeId,
      issuedAt: now.toISOString(), renewalDue: new Date(now.getTime() + validDays * 86400_000).toISOString(),
      checked: { by: 'Didit', what: ['id_document', 'liveness', 'face_match'] }, facts, status: `${o.address}/verify/status/${id}`,
    };
    const signature = sign(o.identity.privateKey, statement);

    // A renewal replaces the old statement.
    if (rec.statementId) {
      const old = await o.store.getJson<StatementRec>(keys.statement(rec.statementId));
      if (old?.status === 'active') await o.store.putJson(keys.statement(old.id), { ...old, status: 'replaced' });
    }
    await o.store.putJson(keys.statement(id), { id, nodeId, status: 'active', issuedAt: statement.issuedAt, renewalDue: statement.renewalDue, vendor: 'didit', vendorRef: session, person } satisfies StatementRec);
    await o.store.putJson(keys.person(person), { nodeId, statementId: id, at: statement.issuedAt } satisfies PersonRec);
    await o.store.putJson(keys.pending(nodeId), { statement, signature, disclosures } satisfies Pending);
    rec.statementId = id;
    await finish(rec, session, 'verified');
    await forget(session);
    o.log('identity verified; statement signed', { nodeId, statementId: id });
    await tell('Your identity is verified. Your Little Dipper keeps the signed statement, and you choose what each business sees.');
  }

  return {
    status,
    start,
    addPayment,
    /**
     * The checkout a node opened last, so a payment still counts if they closed the page before Stripe sent them
     * back: the next status check asks Stripe about it.
     */
    async openCheckout(nodeId: string, address: string, id?: string | null) {
      const rec = await nodeRec(nodeId, address);
      // Stripe's checkouts expire after a day: stop asking about one after that.
      if (id === undefined) return rec.openCheckout && rec.openCheckoutAt && within(rec.openCheckoutAt, 25 / 24) ? rec.openCheckout : null;
      rec.openCheckout = id;
      rec.openCheckoutAt = new Date().toISOString();
      await o.store.putJson(keys.node(nodeId), rec);
      return id;
    },
    onEvent,
    /** The node saved its statement: forget the values. */
    async collected(nodeId: string, id: string) {
      const p = await o.store.getJson<Pending>(keys.pending(nodeId));
      if (p && p.statement.id === id) await o.store.deleteKey(keys.pending(nodeId));
      return { ok: true };
    },
    /** The owner removes their verification: the statement reads "withdrawn", and their ID is free to verify elsewhere. */
    async remove(nodeId: string) {
      const rec = await nodeRec(nodeId);
      if (rec.statementId) {
        const st = await o.store.getJson<StatementRec>(keys.statement(rec.statementId));
        if (st) {
          await o.store.putJson(keys.statement(st.id), { ...st, status: 'withdrawn' });
          const pr = await o.store.getJson<PersonRec>(keys.person(st.person));
          if (pr?.nodeId === nodeId) await o.store.deleteKey(keys.person(st.person));
        }
      }
      await o.store.deleteKey(keys.pending(nodeId));
      rec.statementId = null;
      await o.store.putJson(keys.node(nodeId), rec);
      return { ok: true };
    },
    /** Public: is a statement still good? Dates and status only. */
    async publicStatus(id: string) {
      const st = await o.store.getJson<StatementRec>(keys.statement(id));
      if (!st) return null;
      return { id: st.id, issuer: o.identity.id, status: st.status, issuedAt: st.issuedAt, renewalDue: st.renewalDue, renewalOverdue: Date.parse(st.renewalDue) < Date.now() };
    },
    /** Didit's webhook signature (X-Signature-V2): HMAC-SHA256 over the body's canonical JSON, within 5 minutes. */
    signedByDidit(raw: string, headers: Record<string, unknown>) {
      const ts = Number(headers['x-timestamp']);
      if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { return false; }
      const tries: [string, string][] = [
        [String(headers['x-signature-v2'] || ''), canonicalJson(parsed)],
        [String(headers['x-signature'] || ''), raw],
      ];
      return tries.some(([sig, body]) => {
        if (!/^[0-9a-f]{64}$/i.test(sig)) return false;
        const want = crypto.createHmac('sha256', o.webhookSecret).update(body, 'utf8').digest();
        return crypto.timingSafeEqual(want, Buffer.from(sig, 'hex'));
      });
    },
  };
}

export type Verify = ReturnType<typeof createVerify>;

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:17px/1.5 system-ui,sans-serif;background:#0d1020;color:#f1ead8;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box}main{max-width:26rem;text-align:center}h1{font-size:1.5rem;font-weight:600;margin:0 0 .5rem}p{color:#cfc7b3;margin:.5rem 0}</style></head><body><main>${body}</main></body></html>`;

export function verifyRoutes(app: FastifyInstance, v: Verify | null, me?: { id: string; publicKey: string; address: string }) {
  // "Check it yourself", linked from a profile's checkmark. The page does the checking, in the visitor's browser.
  if (me) app.get('/verify/check', async (_req, reply) => reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').send(checkPage(me)));

  // Where Didit sends people when they finish. On a phone they started from a computer, this is the last screen.
  app.get('/verify/back', async (_req, reply) => reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(page('Thanks', `<h1>Thanks, that’s done.</h1><p>We’re checking it now. It usually takes a minute or two.</p><p>If you started on your computer, go back to it: your Little Dipper will update by itself.</p><p>Otherwise, open your Little Dipper again.</p>`)));

  // Public: anyone holding a statement can ask whether it still stands.
  app.get('/verify/status/:id', async (req, reply) => {
    reply.header('access-control-allow-origin', '*').header('cache-control', 'no-store');
    if (!v) return reply.code(503).send({ error: 'verify_off' });
    const s = await v.publicStatus(String((req.params as { id: string }).id));
    return s ?? reply.code(404).send({ error: 'not_found', message: 'Big Dipper never issued that statement.' });
  });

  // Didit's webhook. Needs the body exactly as sent, so it parses JSON itself.
  app.register(async (scope) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));
    scope.post('/verify/didit', async (req, reply) => {
      if (!v) return reply.code(503).send({ error: 'verify_off' });
      const raw = typeof req.body === 'string' ? req.body : '';
      if (!v.signedByDidit(raw, req.headers)) return reply.code(401).send({ error: 'bad_signature' });
      const e = JSON.parse(raw) as { webhook_type?: string; session_id?: string; status?: string };
      if (e.webhook_type && e.webhook_type !== 'status.updated') return { ok: true };
      try {
        await v.onEvent(String(e.session_id || ''), String(e.status || ''));
      } catch (err) {
        req.log.warn({ err: String(err), session: e.session_id }, 'identity check: could not handle Didit’s update');
        return reply.code(500).send({ error: 'try_again' }); // Didit retries
      }
      return { ok: true };
    });
  });
}

/**
 * "Check it yourself": the page a Little Dipper profile's checkmark links to. Everything is checked here, in the
 * visitor's browser, with keys anyone can see: nothing is taken on trust from the profile, and the node's address
 * stays after # so Big Dipper's server never learns whose profile is being checked (it only answers "does
 * statement vst_… still stand?").
 *   1. The node answers a one-time challenge with its own key, and that key is the node the statement is about.
 *   2. Big Dipper's signature on the statement holds (its key is printed on this page).
 *   3. Each fact shown matches the digest Big Dipper signed.
 *   3b. The name the node signs into its proof matches the legal name, when the legal name is shown.
 *   4. Big Dipper still stands by it.
 */
export function checkPage(me: { id: string; publicKey: string; address: string }) {
  const cfg = JSON.stringify(me).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Check a verified identity · Big Dipper</title>
<style>
body{font:17px/1.55 system-ui,sans-serif;background:#0d1020;color:#f1ead8;margin:0;padding:32px 20px;box-sizing:border-box}
main{max-width:38rem;margin:0 auto}h1{font-size:1.7rem;font-weight:650;margin:0 0 .25rem}h2{font-size:1.05rem;margin:1.8rem 0 .5rem;color:#f1ead8}
p{color:#cfc7b3;margin:.45rem 0}.muted{color:#9c957f;font-size:.9rem}a{color:#f3c46b}
ol{list-style:none;padding:0;margin:1rem 0;display:grid;gap:.6rem}li{display:flex;gap:.7rem;align-items:flex-start;background:#161a30;border-radius:14px;padding:.75rem 1rem}
.mark{flex:none;width:1.6rem;height:1.6rem;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:.9rem;background:#2a2f4a;color:#9c957f}
.ok .mark{background:#3f8f6b;color:#fff}.bad .mark{background:#b34a3c;color:#fff}.warn .mark{background:#c08a2e;color:#fff}
li b{display:block;font-weight:600}li span.why{display:block;color:#9c957f;font-size:.88rem}
.facts{display:flex;flex-wrap:wrap;gap:.4rem;margin:.6rem 0}.facts span{border:1px solid #3a3f5c;border-radius:999px;padding:.2rem .7rem;font-size:.92rem}
.verdict{font-size:1.15rem;font-weight:600;margin:1.2rem 0 .3rem}code{font-size:.78rem;word-break:break-all;color:#9c957f}
</style></head><body><main>
<h1>Check a verified identity</h1>
<p id="who" class="muted">Checking…</p>
<div class="verdict" id="verdict"></div>
<div class="facts" id="facts"></div>
<ol id="steps"></ol>
<h2>What this means</h2>
<p>Big Dipper checked this person once: a government ID, and a selfie to show they were really holding it, through an ID checking company. Then Big Dipper signed a statement of what it found, and the photos were deleted.</p>
<p>The owner of this Little Dipper chose which facts to show here, and nothing else. A checkmark doesn’t say anything about who they are beyond these facts: it means Big Dipper checked them, they haven’t been changed since, and Big Dipper still stands by them. Their Little Dipper shows the checkmark only while the name and birth date on the profile match the ID.</p>
<p class="muted">Every step above ran in your browser. Big Dipper’s key: <code id="key"></code></p>
<p class="muted"><a href="https://thebigdipper.org">thebigdipper.org</a></p>
</main>
<script>
(async () => {
  const BD = ${cfg};
  const $ = (id) => document.getElementById(id);
  $('key').textContent = BD.id;
  const steps = $('steps');
  const step = (state, title, why) => { const li = document.createElement('li'); li.className = state; const m = document.createElement('span'); m.className = 'mark'; m.textContent = state === 'ok' ? '✓' : state === 'bad' ? '✕' : '!'; const t = document.createElement('div'); const b = document.createElement('b'); b.textContent = title; const w = document.createElement('span'); w.className = 'why'; w.textContent = why; t.append(b, w); li.append(m, t); steps.append(li); return state === 'ok' || state === 'warn'; };
  const fail = (title, why) => { step('bad', title, why); $('verdict').textContent = 'This didn’t check out.'; };

  const canon = (v) => v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  const enc = (s) => new TextEncoder().encode(s);
  const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const sha = (bytes) => crypto.subtle.digest('SHA-256', bytes);
  const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
  const base32 = (buf) => { let bits = 0, val = 0, out = ''; for (const x of new Uint8Array(buf)) { val = (val << 8) | x; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits > 0) out += B32[(val << (5 - bits)) & 31]; return out; };
  const idOf = async (keyB64) => 'ldn_' + base32(await sha(unb64(keyB64))).slice(0, 26);
  const sigOk = async (keyB64, payload, sigB64) => { try { const k = await crypto.subtle.importKey('spki', unb64(keyB64), { name: 'Ed25519' }, false, ['verify']); return await crypto.subtle.verify({ name: 'Ed25519' }, k, unb64(sigB64), enc(canon(payload))); } catch { return false; } };
  const day = (v) => { const [y, m, d] = String(v).split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }); };
  const LABELS = { person: 'A real person', legalName: 'Legal name', birthDate: 'Date of birth', over18: 'Over 18', over21: 'Over 21', documentCountry: 'ID issued by' };
  const factText = (k, v) => typeof v === 'boolean' ? (v ? LABELS[k] : 'Not ' + LABELS[k].toLowerCase()) : LABELS[k] + ': ' + (k === 'birthDate' ? day(v) : v);

  let node = '';
  try { node = new URL(decodeURIComponent((location.hash.match(/node=([^&]+)/) || [])[1] || '')).origin; } catch {}
  if (!/^https:\\/\\//.test(node) && !/^http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?$/.test(node)) { $('who').textContent = 'Open this page from the “Check it yourself” link on a Little Dipper profile.'; return; }
  $('who').textContent = node.replace(/^https?:\\/\\//, '');

  // 1. The node itself answers, with its own key.
  const challenge = b64url(crypto.getRandomValues(new Uint8Array(24)));
  let j, desc;
  try {
    [j, desc] = await Promise.all([
      fetch(node + '/public/identity?challenge=' + challenge, { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(r.status === 404 ? 'This Little Dipper doesn’t show a verified identity.' : 'It answered ' + r.status + '.'); return r.json(); }),
      fetch(node + '/.well-known/little-dipper', { cache: 'no-store' }).then((r) => r.json()),
    ]);
  } catch (e) { return fail('We couldn’t reach this Little Dipper', String(e.message || e)); }
  const s = j.statement;
  const nodeKeyId = await idOf(desc.signingKey);
  const proofOk = j.proof && j.proof.challenge === challenge && new URL(j.proof.address).origin === node && j.proof.nodeId === nodeKeyId && await sigOk(desc.signingKey, j.proof, j.proofSignature);
  if (!proofOk) return fail('This page didn’t prove it’s the Little Dipper the statement is about', 'We sent it a one-time code to sign with its own key, and the answer didn’t check out. A copy of someone else’s statement fails here.');
  step('ok', 'This Little Dipper answered for itself', 'It signed a one-time code we sent, with its own key (' + nodeKeyId + ').');

  // 2. Big Dipper signed it.
  if (s.issuer !== BD.id || !(await sigOk(BD.publicKey, s, j.signature))) return fail('Big Dipper didn’t sign this statement', 'The signature doesn’t match Big Dipper’s key, or the statement was changed after it was signed.');
  step('ok', 'Big Dipper signed this statement', 'Checked ' + new Date(s.issuedAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) + ' through ' + s.checked.by + ': ' + (s.checked.what || []).map((w) => ({ id_document: 'a government ID', liveness: 'a live selfie', face_match: 'the selfie matched to the ID photo' })[w] || w).join(', ') + '.');
  if (s.subject !== nodeKeyId) return fail('The statement is about a different Little Dipper', 'Big Dipper signed it for ' + s.subject + ', not for this one.');
  step('ok', 'It’s about this Little Dipper', 'The statement names this Little Dipper’s key, and nobody else’s.');

  // 3. Each fact shown is the one signed.
  const shown = Object.entries(j.disclosures || {});
  for (const [k, d] of shown) {
    const digest = b64url(await sha(enc(canon([d.salt, k, d.value]))));
    if (s.facts[k] !== digest) return fail('A fact was changed', LABELS[k] + ' isn’t what Big Dipper signed.');
  }
  if (!shown.length) return fail('No facts shown', 'The owner hasn’t chosen any facts to show.');
  step('ok', 'Each fact matches what Big Dipper signed', shown.length + ' shown. Facts the owner keeps private stay hidden, and can’t be worked out from the statement.');
  for (const [k, d] of shown) { const t = document.createElement('span'); t.textContent = '✓ ' + factText(k, d.value); $('facts').append(t); }

  // 4. The profile says what the ID says. The same rule as the node's: capitals, accents and a missing middle name
  // don't count; anything else, nicknames included, is a mismatch.
  const words = (v) => String(v || '').normalize('NFD').replace(/\\p{M}/gu, '').toLowerCase().replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  const sameName = (a, b) => { const p = words(a), q = words(b); if (!p.length || !q.length || p[0] !== q[0] || p[p.length - 1] !== q[q.length - 1]) return false; let i = 0; for (const w of q) if (w === p[i]) i++; return i === p.length; };
  const legal = j.disclosures && j.disclosures.legalName;
  if (legal) {
    if (!sameName(j.proof.name, legal.value)) return fail('The name on this profile isn’t the name on the ID', 'The profile shows “' + (j.proof.name || 'no name') + '”, and the ID says “' + legal.value + '”.');
    step('ok', 'The name on this profile is the name on the ID', '“' + j.proof.name + '”, as this Little Dipper signed it, matches the legal name Big Dipper signed.');
  } else {
    step('warn', 'The name wasn’t compared here', 'The owner doesn’t show their legal name, so this page can only check the facts above. Their Little Dipper shows the checkmark only while the profile matches the ID.');
  }

  // 5. Big Dipper still stands by it.
  const st = await fetch('/verify/status/' + encodeURIComponent(s.id), { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).catch(() => null);
  if (!st) return fail('Big Dipper couldn’t say whether it still stands', 'Try again in a minute.');
  if (st.status !== 'active') return fail('The owner withdrew this statement', 'Big Dipper no longer stands by it.');
  if (st.renewalOverdue) { step('warn', 'Big Dipper still stands by it, but its renewal is overdue', 'Renewal was due ' + new Date(st.renewalDue).toLocaleDateString() + '.'); $('verdict').textContent = 'Verified, renewal overdue.'; return; }
  step('ok', 'Big Dipper still stands by it', 'Renewal due ' + new Date(st.renewalDue).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) + '.');
  $('verdict').textContent = '✓ Verified by Big Dipper';
})();
</script></body></html>`;
}
