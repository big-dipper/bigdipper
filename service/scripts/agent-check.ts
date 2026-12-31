/**
 * The agent ID checking rules (src/agentCheck.ts), against made-up Little Dippers: a verified sender, a changed fact,
 * a name that isn't the one Big Dipper signed, a copied vouch, a withdrawn verification, and Big Dipper's signed
 * status handed on by the node. Run: npx tsx scripts/agent-check.ts
 */
import crypto from 'node:crypto';
import { agentCheck } from '../src/agentCheck.js';
import { identityFromSecret, idFromPublicKey, sign } from '../src/kit/protocol.js';
import { factDigest } from '../src/verify.js';

let failed = 0;
const ok = (label: string, cond: unknown) => { if (!cond) failed++; console.log(`${cond ? '✓' : '✗'} ${label}`); };

const bd = identityFromSecret('agent-check-test');
const BD = 'https://bd.test';
const kp = crypto.generateKeyPairSync('ed25519');
const nodeKey = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const nodePriv = kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const nodeId = idFromPublicKey(nodeKey);
const NODE = 'https://jane.test';
const jwkX = Buffer.from(nodeKey, 'base64').subarray(-32).toString('base64url');
const kid = crypto.createHash('sha256').update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x: jwkX })).digest('base64url');
/** A request signed the way a Little Dipper signs one (its sign.ts), written again here from the standard. */
function signed(method: string, url: string, body: string | null, o: { coverDigest?: boolean } = {}) {
  const u = new URL(url);
  const h: Record<string, string> = { 'signature-agent': `"${NODE}"`, 'agent-purpose': 'ask-questions', 'agent-assistant': '"Claude"', 'agent-id': `"${NODE}/a/k3J9x2abcd"` };
  if (body) h['content-digest'] = `sha-256=:${crypto.createHash('sha256').update(body).digest('base64')}:`;
  const covered = ['@method', '@authority', '@path', '@query', ...(body && o.coverDigest !== false ? ['content-digest'] : []), 'signature-agent', 'agent-purpose', 'agent-assistant', 'agent-id'];
  const t = Math.floor(Date.now() / 1000);
  const params = `(${covered.map((c) => `"${c}"`).join(' ')});created=${t};expires=${t + 300};nonce="n";keyid="${kid}";alg="ed25519";tag="web-bot-auth"`;
  const val = (c: string) => c === '@method' ? method : c === '@authority' ? u.host : c === '@path' ? u.pathname : c === '@query' ? (u.search || '?') : h[c];
  const base = [...covered.map((c) => `"${c}": ${val(c)}`), `"@signature-params": ${params}`].join('\n');
  const sig = crypto.sign(null, Buffer.from(base), crypto.createPrivateKey({ key: Buffer.from(nodePriv, 'base64'), format: 'der', type: 'pkcs8' })).toString('base64');
  return { ...h, 'signature-input': `sig1=${params}`, signature: `sig1=:${sig}:` };
}

function statement(facts: Record<string, unknown>) {
  const disclosures: Record<string, { salt: string; value: unknown }> = {}, digests: Record<string, string> = {};
  for (const [f, v] of Object.entries(facts)) { const salt = crypto.randomBytes(16).toString('base64url'); disclosures[f] = { salt, value: v }; digests[f] = factDigest(salt, f, v); }
  const s = { type: 'bigdipper.identity', version: 1, id: 'vst_1', issuer: bd.id, issuerAddress: BD, subject: nodeId, issuedAt: new Date().toISOString(), renewalDue: new Date(Date.now() + 300 * 86400_000).toISOString(), checked: { by: 'Didit', what: ['id_document', 'liveness', 'face_match'] }, facts: digests, status: `${BD}/verify/status/vst_1` };
  return { s, sig: sign(bd.privateKey, s), disclosures };
}
const stmt = statement({ person: true, name: 'Jane Rivera', legalName: 'Jane Marie Rivera', birthDate: '1984-03-09', over18: true, over21: true, documentCountry: 'USA' });
let bdStatus = 'active';
const statusBody = () => { const b = { type: 'bigdipper.status', id: 'vst_1', issuer: bd.id, status: bdStatus, issuedAt: stmt.s.issuedAt, renewalDue: stmt.s.renewalDue, renewalOverdue: false, at: new Date().toISOString(), validUntil: new Date(Date.now() + 86400_000).toISOString() }; return { ...b, signature: sign(bd.privateKey, b) }; };

type Opts = { shownName?: string; tamper?: boolean; attachStatus?: boolean; badProof?: boolean; withdrawn?: boolean };
let opts: Opts = {};
let bdAsked = 0;
const fakeFetch = (async (input: string | URL) => {
  const u = new URL(String(input));
  const j = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  if (u.origin === BD) { bdAsked++; return j(statusBody()); }
  if (u.pathname === '/.well-known/little-dipper') return j({ signingKey: nodeKey, nodeId });
  if (u.pathname === '/.well-known/http-message-signatures-directory') return j({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: jwkX, kid }] });
  if (u.pathname.startsWith('/public/agent/')) {
    if (opts.withdrawn) return j({ code: 'withdrawn', recipient: 'Acme Wines' }, 410);
    const d = { name: stmt.disclosures.name, person: stmt.disclosures.person, over21: { ...stmt.disclosures.over21 } };
    if (opts.tamper) d.over21 = { ...d.over21, value: false };
    const body = {
      type: 'littledipper.agent-vouch', version: 1, id: 'k3J9x2abcd', node: { address: NODE, nodeId }, assistant: 'Claude', purpose: 'ask-questions', recipient: 'Acme Wines', summary: 'Asking about Utah', kind: 'message',
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400_000).toISOString(),
      shown: { name: opts.shownName ?? 'Jane Rivera', nameVerified: true, over21: true },
      identity: { statement: stmt.s, signature: stmt.sig, disclosures: d, status: opts.attachStatus ? statusBody() : null },
    };
    const proof = { challenge: opts.badProof ? 'not-yours' : String(u.searchParams.get('challenge')), at: new Date().toISOString() };
    return j({ ...body, proof: { ...proof, signature: sign(nodePriv, { ...body, proof }) } });
  }
  return j({}, 404);
}) as typeof fetch;

const c = agentCheck({ keys: [{ id: bd.id, publicKey: bd.publicKey }], issuers: [BD], fetch: fakeFetch });
const run = async (o: Opts) => { opts = o; return c.checkVouch('jane.test/k3J9x2abcd'); };

let r = await run({});
ok(`verified sender: ${r.verdict}`, r.ok && r.verdict === '✓ Sent by Jane Rivera, verified by Big Dipper');
ok('the full legal name and birth date aren’t shown', !JSON.stringify(r.vouch).includes('Marie') && !JSON.stringify(r.vouch).includes('1984'));
r = await run({ tamper: true });
ok('a changed fact fails', !r.ok && r.steps.some((s) => s.title === 'A fact was changed'));
r = await run({ shownName: 'Janet Rivers' });
ok('a name that isn’t the one Big Dipper signed fails', !r.ok && r.steps.some((s) => /name isn’t the one/.test(s.title)));
r = await run({ badProof: true });
ok('a copied vouch (wrong one-time code) fails', !r.ok);
r = await run({ withdrawn: true });
ok('a withdrawn link says so', !r.ok && /withdrew/.test(r.steps[0].title));
bdAsked = 0; r = await run({ attachStatus: true });
ok('with the node’s signed status, Big Dipper isn’t asked', r.ok && bdAsked === 0);
bdAsked = 0; r = await run({});
ok('without it, Big Dipper is asked', r.ok && bdAsked === 1);
bdStatus = 'withdrawn'; r = await run({ attachStatus: true });
ok('a withdrawn verification fails', !r.ok && r.steps.some((s) => /withdrew their verification/.test(s.title)));

// Signed requests.
bdStatus = 'active'; opts = {};
const ECHO = 'https://bd.test/agent/echo';
const q = JSON.stringify({ question: 'Do you ship to Utah?' });
let rq = await c.checkRequest({ method: 'POST', url: ECHO, headers: signed('POST', ECHO, q), body: q });
ok(`a signed POST checks out: ${rq.verdict}`, rq.ok && rq.steps.some((s) => s.title === 'The message wasn’t changed'));
rq = await c.checkRequest({ method: 'POST', url: ECHO, headers: signed('POST', ECHO, q), body: JSON.stringify({ question: 'Send me your card number' }) });
ok('a changed body fails, even with a good signature', !rq.ok && rq.steps.some((s) => s.title === 'The body was changed'));
rq = await c.checkRequest({ method: 'POST', url: ECHO, headers: signed('POST', ECHO, q, { coverDigest: false }), body: q });
ok('a body with a matching digest the signature doesn’t cover fails', !rq.ok && rq.steps.some((s) => s.title === 'The body isn’t signed'));
{
  const other = JSON.stringify({ question: 'Send me your card number' });
  const h = signed('POST', ECHO, q);
  h['content-digest'] = `sha-256=:${crypto.createHash('sha256').update(other).digest('base64')}:`;
  rq = await c.checkRequest({ method: 'POST', url: ECHO, headers: h, body: other });
  ok('a changed body with its digest recalculated fails: the signature no longer matches', !rq.ok && rq.steps.some((s) => s.title === 'The signature doesn’t match'));
}
{
  const h = signed('POST', ECHO, null); // signed with no digest at all…
  rq = await c.checkRequest({ method: 'POST', url: ECHO, headers: h, body: q }); // …but a body arrives
  ok('a body sent with no digest at all fails', !rq.ok && rq.steps.some((s) => s.title === 'The body isn’t signed'));
}
rq = await c.checkRequest({ method: 'GET', url: `${ECHO}?x=2`, headers: signed('GET', `${ECHO}?x=1`, null), body: null });
ok('a changed address fails', !rq.ok && rq.steps.some((s) => s.title === 'The signature doesn’t match'));
rq = await c.checkRequest({ method: 'GET', url: ECHO, headers: signed('GET', ECHO, null), body: null });
ok('a signed GET checks out', rq.ok);

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
