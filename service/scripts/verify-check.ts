/**
 * Verify my identity, end to end against a pretend Didit and an in-memory store (src/verify.ts): a pass, a failure
 * and its one free retry, the same ID on a second node, Didit's webhook signature, removal and the public status.
 * Run: npx tsx scripts/verify-check.ts
 */
import crypto from 'node:crypto';
import http from 'node:http';
import Fastify from 'fastify';
import { canonicalJson, identityFromSecret, verify as checkSig } from '../src/kit/protocol.js';
import { createVerify, factDigest, verifyRoutes, type Disclosures, type Statement } from '../src/verify.js';
import type { BackupStore } from '../src/backups.js';

let failed = 0;
const ok = (label: string, cond: unknown) => { if (!cond) failed++; console.log(`${cond ? '✓' : '✗'} ${label}`); };

// A pretend Didit: sessions, decisions we set per test, deletion.
const decisions = new Map<string, object>();
const deleted = new Set<string>();
const didit = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code: number, j: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(j)); };
    if (req.headers['x-api-key'] !== 'test-key') return send(403, { detail: 'no key' });
    if (req.method === 'POST' && req.url === '/v3/session/') {
      const b = JSON.parse(body);
      const id = crypto.randomUUID();
      decisions.set(id, { status: 'In Progress', vendor_data: b.vendor_data });
      return send(201, { session_id: id, url: `https://verify.didit.me/session/${id.slice(0, 12)}`, reused: false });
    }
    let m = req.url!.match(/^\/v3\/session\/([^/]+)\/decision\/$/);
    if (req.method === 'GET' && m) return send(200, decisions.get(m[1]) ?? {});
    m = req.url!.match(/^\/v3\/session\/([^/]+)\/delete\/$/);
    if (req.method === 'DELETE' && m) { deleted.add(m[1]); return send(200, { session_id: m[1] }); }
    send(404, {});
  });
});
await new Promise<void>((r) => didit.listen(0, '127.0.0.1', r));
const diditUrl = `http://127.0.0.1:${(didit.address() as { port: number }).port}`;

const mem = new Map<string, string>();
const store = {
  async getJson(k: string) { return mem.has(k) ? JSON.parse(mem.get(k)!) : null; },
  async putJson(k: string, v: unknown) { mem.set(k, JSON.stringify(v)); },
  async deleteKey(k: string) { mem.delete(k); },
} as unknown as BackupStore;

const identity = identityFromSecret('a-test-identity-secret-for-big-dipper');
const told: string[] = [];
const v = createVerify({
  store, identity, address: 'https://bd.test', apiKey: 'test-key', workflowId: 'wf', webhookSecret: 'whsec', hashKey: 'k'.repeat(40), didit: diditUrl,
  notify: async (nodeId, _a, text) => { told.push(`${nodeId}: ${text}`); }, log: () => {},
});
const app = Fastify();
verifyRoutes(app, v);
await app.ready();

const webhook = async (session: string, status: string, secret = 'whsec', when = Math.floor(Date.now() / 1000)) => {
  const body = JSON.stringify({ webhook_type: 'status.updated', session_id: session, status, timestamp: when, decision: { score: 95.0 } });
  const sig = crypto.createHmac('sha256', secret).update(canonicalJson(JSON.parse(body))).digest('hex');
  return app.inject({ method: 'POST', url: '/verify/didit', headers: { 'content-type': 'application/json', 'x-signature-v2': sig, 'x-timestamp': String(when) }, payload: body });
};
const approved = (nodeId: string, number = 'X1234567', dob = '1990-04-02') => ({
  status: 'Approved', vendor_data: nodeId,
  id_verifications: [{ status: 'Approved', first_name: 'Jane', last_name: 'Smith', date_of_birth: dob, document_number: number, issuing_state: 'USA', document_type: 'Driver License' }],
  liveness_checks: [{ status: 'Approved', score: 95 }], face_matches: [{ status: 'Approved', score: 96 }], decision_trace: { checks_not_passed: [] },
});

const J = { legalName: 'Jane Smith', birthDate: '1990-04-02' };

// 0. The node has to say what its profile says.
ok('a node that sends no profile is asked to update', (await v.start('ldn_zzzzzzzzzzzzzzzzzzzzzzzzzz', 'https://z.test').catch((e) => e.code)) === 'update_needed');
ok('no legal name in the profile: not started', (await v.start('ldn_zzzzzzzzzzzzzzzzzzzzzzzzzz', 'https://z.test', null, { legalName: ' ', birthDate: '1990-04-02' }).catch((e) => e.code)) === 'profile_needed');
ok('a birth year alone isn’t enough', (await v.start('ldn_zzzzzzzzzzzzzzzzzzzzzzzzzz', 'https://z.test', null, { legalName: 'Jane Smith', birthDate: '1990' }).catch((e) => e.code)) === 'profile_needed');

// 1. A clean pass.
const A = 'ldn_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const s1 = await v.start(A, 'https://jane.test', null, J);
ok('start gives Didit’s page', s1.url.startsWith('https://verify.didit.me/session/'));
const sess1 = [...decisions.keys()].at(-1)!;
ok('status: checking', (await v.status(A)).state === 'checking');
ok('a webhook with the wrong secret is turned away', (await webhook(sess1, 'Approved', 'nope')).statusCode === 401);
ok('an old webhook is turned away', (await webhook(sess1, 'Approved', 'whsec', Math.floor(Date.now() / 1000) - 3600)).statusCode === 401);
decisions.set(sess1, approved(A));
ok('Didit’s signed webhook is accepted', (await webhook(sess1, 'Approved')).statusCode === 200);
const st = await v.status(A);
ok('status: verified', st.state === 'verified');
ok('Didit session deleted (images gone)', deleted.has(sess1));
const p = (st as { pending?: { statement: Statement; signature: string; disclosures: Disclosures } }).pending!;
ok('statement waiting for the node', !!p);
ok('statement signed by Big Dipper', checkSig(identity.publicKey, p.statement, p.signature));
ok('every fact matches its digest', Object.entries(p.disclosures).every(([f, d]) => p.statement.facts[f] === factDigest(d.salt, f, d.value)));
ok('no name or birth date in the signed part', !JSON.stringify(p.statement).includes('Jane') && !JSON.stringify(p.statement).includes('1990'));
ok('over 21 worked out', p.disclosures.over21.value === true && p.disclosures.legalName.value === 'Jane Smith');
ok('owner told', told.some((t) => t.startsWith(A) && t.includes('verified')));
ok('a repeated webhook changes nothing', (await webhook(sess1, 'Approved')).statusCode === 200 && (await v.status(A)).statementId === p.statement.id);
const pub = await app.inject({ url: `/verify/status/${p.statement.id}` });
ok('public status: active', pub.json().status === 'active');
ok('public status: nothing personal', !/Jane|1990|X1234567|ldn_a/.test(pub.body));
ok('no name sent: the one name for agent ID is the name on the ID', p.disclosures.name?.value === 'Jane Smith');
{ const { signature, ...body } = pub.json(); ok('public status is signed by Big Dipper, so a node can hand it on', checkSig(identity.publicKey, body, signature) && Date.parse(body.validUntil) > Date.now()); }
await v.collected(A, p.statement.id);
ok('collected: values forgotten', !(await v.status(A) as { pending?: unknown }).pending);
ok('no ID number stored anywhere', ![...mem.values()].some((x) => x.includes('X1234567') || x.includes('Jane')));
let err = await v.start(A, 'https://jane.test', null, J).catch((e) => e.code);
ok('can’t check again until renewal', err === 'already_verified');

// 2. The same ID on another node.
const B = 'ldn_bbbbbbbbbbbbbbbbbbbbbbbbbb';
await v.start(B, 'https://other.test', null, J);
const sess2 = [...decisions.keys()].at(-1)!;
decisions.set(sess2, approved(B, 'x-1234-567'));
await webhook(sess2, 'Approved');
ok('same ID on a second node: refused', (await v.status(B)).state === 'duplicate');

// 3. A failure, then the free retry, then no more.
const C = 'ldn_cccccccccccccccccccccccccc';
for (const [i, want] of [[1, 'declined'], [2, 'declined']] as const) {
  await v.start(C, 'https://c.test', null, J);
  const s = [...decisions.keys()].at(-1)!;
  decisions.set(s, { ...approved(C, 'Z9'), status: 'Declined', face_matches: [{ status: 'Declined' }] });
  await webhook(s, 'Declined');
  ok(`check ${i}: ${want}`, (await v.status(C)).state === want);
}
err = await v.start(C, 'https://c.test', null, J).catch((e) => e.code);
ok('after the free retry: write to support', err === 'retry_used');

// 4. Approved, but a part didn't pass: not signed.
const D = 'ldn_dddddddddddddddddddddddddd';
await v.start(D, 'https://d.test', null, J);
const sess4 = [...decisions.keys()].at(-1)!;
decisions.set(sess4, { ...approved(D, 'D1'), liveness_checks: [{ status: 'In Review' }] });
await webhook(sess4, 'Approved');
ok('approved overall but liveness unsure: not signed', (await v.status(D)).state === 'failed');

// 4b. Didit wants a person to look: not passed, deleted now, counts as the free retry.
const E = 'ldn_eeeeeeeeeeeeeeeeeeeeeeeeee';
await v.start(E, 'https://e.test', null, J);
const sess4b = [...decisions.keys()].at(-1)!;
decisions.set(sess4b, { ...approved(E, 'E1'), status: 'In Review' });
await webhook(sess4b, 'In Review');
const e1 = await v.status(E);
ok('in review: not passed, nobody looks', e1.state === 'declined' && !e1.statementId && e1.retryLeft && e1.canStart);
ok('in review: Didit session deleted', deleted.has(sess4b));
decisions.set(sess4b, approved(E, 'E1'));
await webhook(sess4b, 'Approved');
ok('a late approval after review changes nothing', !(await v.status(E)).statementId);

// 4c. The ID passes but doesn't match the profile: no statement (owner, Dec 26).
const F = 'ldn_ffffffffffffffffffffffffff';
await v.start(F, 'https://f.test', null, { legalName: 'Janet Smith', birthDate: '1990-04-02' });
const sess4c = [...decisions.keys()].at(-1)!;
decisions.set(sess4c, approved(F, 'F1'));
await webhook(sess4c, 'Approved');
const f1 = await v.status(F);
ok('name doesn’t match: not signed', f1.state === 'declined' && !f1.statementId && !(f1 as { pending?: unknown }).pending && /legal name/.test(f1.reason || ''));
ok('name doesn’t match: Didit session deleted', deleted.has(sess4c));
ok('name doesn’t match: free retry left', f1.retryLeft && f1.canStart);
ok('the profile’s name is forgotten when the check ends', ![...mem.values()].some((x) => x.includes('Janet')));
await v.start(F, 'https://f.test', null, { legalName: 'jane  smith', birthDate: '1990-04-03' });
const sess4d = [...decisions.keys()].at(-1)!;
decisions.set(sess4d, approved(F, 'F1'));
await webhook(sess4d, 'Approved');
const f2 = await v.status(F);
ok('birth date doesn’t match: not signed', f2.state === 'declined' && !f2.statementId && /date of birth/.test(f2.reason || '') && !/legal name/.test(f2.reason || ''));
ok('two misses use up the free retry', !f2.retryLeft);
const G = 'ldn_gggggggggggggggggggggggggg';
await v.start(G, 'https://g.test', null, J);
const sess4e = [...decisions.keys()].at(-1)!;
decisions.set(sess4e, approved(G, 'F1'));
await webhook(sess4e, 'Approved');
ok('a mismatched check didn’t claim the ID: it verifies elsewhere', (await v.status(G)).state === 'verified');

// 5. Removing it.
await v.remove(A);
ok('removed: public status says withdrawn', (await app.inject({ url: `/verify/status/${p.statement.id}` })).json().status === 'withdrawn');
await v.start(B, 'https://other.test', null, J);
const sess5 = [...decisions.keys()].at(-1)!;
decisions.set(sess5, approved(B));
await webhook(sess5, 'Approved');
ok('after removal the ID can verify on the other node', (await v.status(B)).state === 'verified');
ok('unknown statement: 404', (await app.inject({ url: '/verify/status/vst_nope' })).statusCode === 404);
ok('the finish page answers', (await app.inject({ url: '/verify/back' })).body.includes('go back to it'));

// 6. A node we don't host pays per check (owner, Dec 27). A payment covers one check and its free retry.
const P = 'ldn_pppppppppppppppppppppppppp';
const paidAt = () => new Date(Date.now() - 1000).toISOString();
ok('not paid: asked to pay', (await v.status(P, 'pay')).needsPayment === true);
ok('not paid: the check won’t start', (await v.start(P, 'https://p.test', null, J, 'pay').catch((e) => e.code)) === 'payment_needed');
ok('hosted nodes never pay', (await v.status(P)).needsPayment === false);
await v.addPayment(P, 'https://p.test', { id: 'cs_one', at: paidAt() });
await v.addPayment(P, 'https://p.test', { id: 'cs_one', at: paidAt() });
ok('the same checkout counts once', JSON.parse(mem.get('verify/nodes/ldn_pppppppppppppppppppppppppp.json')!).payments.length === 1);
ok('paid: no longer asked', (await v.status(P, 'pay')).needsPayment === false);
const decline = async () => {
  await v.start(P, 'https://p.test', null, J, 'pay');
  const s = [...decisions.keys()].at(-1)!;
  decisions.set(s, { status: 'Declined', vendor_data: P });
  await webhook(s, 'Declined');
};
await decline();
const p1 = await v.status(P, 'pay');
ok('paid, one miss: the free retry is covered', p1.state === 'declined' && p1.retryLeft && !p1.needsPayment && p1.canStart);
await decline();
const p2 = await v.status(P, 'pay');
ok('paid, two misses: pay again for a fresh check and retry', p2.needsPayment && p2.retryLeft);
await new Promise((r) => setTimeout(r, 20));
await v.addPayment(P, 'https://p.test', { id: 'cs_two', at: new Date().toISOString() });
await new Promise((r) => setTimeout(r, 20));
await v.start(P, 'https://p.test', null, J, 'pay');
const sess6 = [...decisions.keys()].at(-1)!;
decisions.set(sess6, approved(P, 'P1'));
await webhook(sess6, 'Approved');
const p3 = await v.status(P, 'pay');
ok('paid again: verified', p3.state === 'verified' && !!p3.statementId);
ok('the payment is used once it verifies', p3.needsPayment && !p3.canStart);

await v.openCheckout(P, 'https://p.test', 'cs_three');
ok('an open checkout is remembered', (await v.openCheckout(P, 'https://p.test')) === 'cs_three');
await v.addPayment(P, 'https://p.test', { id: 'cs_three', at: new Date().toISOString() });
ok('and forgotten once it’s paid', (await v.openCheckout(P, 'https://p.test')) === null);

didit.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
