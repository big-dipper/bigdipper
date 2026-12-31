/**
 * The rules for checking an agent ID, in one place: the check page runs them in the visitor's browser
 * (thebigdipper.org/check#agent=…, and "Check a request"), and the echo address runs the very same code on the
 * service. Plain JavaScript in a string, so the page can carry it inline and the service can run it as is; it uses
 * only Web Crypto and fetch. (No backticks or dollar-brace in it: it's inlined into a template literal.)
 *
 * Two things can be checked:
 *   - A vouch: what a Little Dipper says at /public/agent/<id>. The node signs it over a one-time code with its own
 *     key; the identity inside is Big Dipper's signed statement, with only the facts the owner shows.
 *   - A signed request: HTTP Message Signatures (RFC 9421) in the Web Bot Auth format, checked against the key
 *     directory at the address in Signature-Agent, then the vouch its Agent-ID points to.
 */
import dns from 'node:dns/promises';
import net from 'node:net';

export const AGENT_CHECK_JS = String.raw`
function makeAgentCheck(deps) {
  var subtle = deps.subtle, doFetch = deps.fetch, keys = deps.keys, issuers = deps.issuers, now = deps.now || function () { return Date.now(); };
  var canon = function (v) { return v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : '{' + Object.keys(v).filter(function (k) { return v[k] !== undefined; }).sort().map(function (k) { return JSON.stringify(k) + ':' + canon(v[k]); }).join(',') + '}'; };
  var enc = function (s) { return new TextEncoder().encode(s); };
  var unb64 = function (s) { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; var bin = atob(s), out = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out; };
  var b64 = function (buf) { var a = new Uint8Array(buf), s = ''; for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]); return btoa(s); };
  var b64url = function (buf) { return b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
  var sha = function (bytes) { return subtle.digest('SHA-256', bytes); };
  var B32 = 'abcdefghijklmnopqrstuvwxyz234567';
  var base32 = function (buf) { var bits = 0, val = 0, out = '', a = new Uint8Array(buf); for (var i = 0; i < a.length; i++) { val = (val << 8) | a[i]; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits > 0) out += B32[(val << (5 - bits)) & 31]; return out; };
  var idOf = async function (spkiB64) { return 'ldn_' + base32(await sha(unb64(spkiB64))).slice(0, 26); };
  var verifyRaw = async function (spkiB64, bytes, sigBytes) { try { var k = await subtle.importKey('spki', unb64(spkiB64), { name: 'Ed25519' }, false, ['verify']); return await subtle.verify({ name: 'Ed25519' }, k, sigBytes, bytes); } catch (e) { return false; } };
  var sigOk = function (spkiB64, payload, sigB64) { return verifyRaw(spkiB64, enc(canon(payload)), unb64(sigB64)); };
  var spkiFromJwkX = function (x) { var raw = unb64(x), pre = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00], out = new Uint8Array(44); out.set(pre); out.set(raw, 12); return b64(out); };
  var words = function (v) { return String(v || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean); };
  var sameName = function (a, b) { var p = words(a), q = words(b); if (!p.length || !q.length || p[0] !== q[0] || p[p.length - 1] !== q[q.length - 1]) return false; var i = 0; for (var j = 0; j < q.length; j++) if (q[j] === p[i]) i++; return i === p.length; };
  var PURPOSES = { 'look-things-up': 'Look things up', 'ask-questions': 'Ask questions', 'compare-prices': 'Compare prices', 'create-free-accounts': 'Create free accounts', 'book-appointments': 'Book appointments', 'cancel-free-trials': 'Cancel free trials', 'request-quotes': 'Request quotes' };
  var json = async function (url) { var r = await doFetch(url, { cache: 'no-store', referrerPolicy: 'no-referrer' }); var body = null; try { body = await r.json(); } catch (e) {} return { status: r.status, ok: r.ok, body: body }; };

  // ── a vouch ─────────────────────────────────────────────────────────────
  async function checkVouch(where) {
    var steps = [], out = { steps: steps, ok: false, verdict: '', vouch: null, received: {} };
    var step = function (state, title, why) { steps.push({ state: state, title: title, why: why }); return state !== 'bad'; };
    var fail = function (title, why) { step('bad', title, why); out.verdict = 'This didn’t check out.'; return out; };
    var m = String(where || '').match(/^(https?:\/\/)?([^\/#?]+)\/([A-Za-z0-9_-]{8,32})$/);
    if (!m) return fail('That isn’t an agent ID link', 'It should look like jane.mylittledipper.org/a/k3J9x2.');
    var origin = (m[1] || 'https://') + m[2], id = m[3];
    if (!/^https:\/\//.test(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return fail('That isn’t a secure address', origin);
    var challenge = b64url(crypto.getRandomValues(new Uint8Array(24)));
    var v, desc;
    try { v = await json(origin + '/public/agent/' + id + '?challenge=' + challenge); desc = (await json(origin + '/.well-known/little-dipper')).body; }
    catch (e) { return fail('We couldn’t reach this Little Dipper', String(e && e.message || e)); }
    out.received = { vouch: v.body, nodeKey: desc && desc.signingKey, from: origin };
    if (v.status === 410) return fail(v.body && v.body.code === 'expired' ? 'This agent ID link has expired' : 'The owner withdrew this agent ID link', v.body && v.body.recipient ? 'It was sent to ' + v.body.recipient + '.' : '');
    if (v.status === 404) return fail('This Little Dipper never made this link', 'Check the address for typos.');
    if (!v.ok || !v.body || !desc || !desc.signingKey) return fail('We couldn’t read this agent ID', 'It answered ' + v.status + '.');
    var x = v.body; out.vouch = x;
    if (x.type !== 'littledipper.agent-vouch' || x.version !== 1) return fail('This is a kind of agent ID this page doesn’t know', String(x.type) + ' version ' + x.version);

    // 1. The node answers for itself, with its own key, over our one-time code.
    var nodeId = await idOf(desc.signingKey);
    var body = {}; for (var k in x) if (k !== 'proof') body[k] = x[k];
    var proofOk = x.proof && x.proof.challenge === challenge && x.node && x.node.nodeId === nodeId && new URL(x.node.address).origin === origin
      && await sigOk(desc.signingKey, Object.assign({}, body, { proof: { challenge: x.proof.challenge, at: x.proof.at } }), x.proof.signature);
    if (!proofOk) return fail('This Little Dipper didn’t vouch for it with its own key', 'We sent it a one-time code to sign, and the answer didn’t check out. A copy served from somewhere else fails here.');
    step('ok', 'The sender’s Little Dipper vouched for it', 'It signed a one-time code we sent, with its own key (' + nodeId + ').');
    if (Date.parse(x.expiresAt) < now()) return fail('This agent ID link has expired', 'It was good until ' + new Date(x.expiresAt).toLocaleDateString() + '.');

    var who = x.shown && x.shown.name || 'Someone';
    if (!x.identity) {
      step('warn', 'The name isn’t verified', 'This person hasn’t verified their identity with Big Dipper, so “' + who + '” is the name they give, not one Big Dipper checked.');
      out.ok = true; out.verified = false; out.name = who;
      out.verdict = 'Sent by ' + who + '’s assistant. The name isn’t verified.';
      return out;
    }

    // 2. Big Dipper signed the identity statement, with one of its published keys.
    var s = x.identity.statement, key = null;
    for (var i = 0; i < keys.length; i++) if (keys[i].id === s.issuer) key = keys[i];
    if (!key || !(await sigOk(key.publicKey, s, x.identity.signature))) return fail('Big Dipper didn’t sign this identity', 'The signature doesn’t match any of Big Dipper’s published keys.');
    if (key.compromised) return fail('This identity was signed with a key Big Dipper no longer trusts', 'The owner can verify again for free.');
    if (key.until && s.issuedAt > key.until) return fail('This identity was signed after its key was retired', '');
    if (s.subject !== nodeId) return fail('The identity is about a different Little Dipper', 'Big Dipper signed it for ' + s.subject + '.');
    step('ok', 'Big Dipper verified this person', 'Checked ' + new Date(s.issuedAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) + ' through ' + s.checked.by + ': a government ID, a live selfie, and the selfie matched to the ID photo.');

    // 3. Each fact shown is the one signed.
    var d = x.identity.disclosures || {}, names = Object.keys(d), facts = [];
    for (var j = 0; j < names.length; j++) {
      var f = names[j], signed = (s.facts || {})[f];
      var digest = b64url(await sha(enc(canon([d[f].salt, f, d[f].value]))));
      facts.push({ fact: f, value: d[f].value, salt: d[f].salt, recomputed: digest, signed: signed || null, match: digest === signed });
      if (digest !== signed) { out.facts = facts; return fail('A fact was changed', f + ' isn’t what Big Dipper signed.'); }
    }
    out.facts = facts;
    // The name the vouch shows is the one Big Dipper signed (its own name fact, or the legal name on older ones).
    var signedName = d.name ? d.name.value : d.legalName ? d.legalName.value : null;
    if (!x.shown || !x.shown.nameVerified || !signedName || x.shown.name !== signedName) return fail('The name isn’t the one Big Dipper verified', 'It says “' + who + '”.');
    step('ok', 'Each fact matches what Big Dipper signed', names.length + ' shown. Everything else stays private, and can’t be worked out from the statement.');

    // 4. Big Dipper still stands by it: the signed status the node attached, or Big Dipper's own answer.
    var st = x.identity.status || null;
    if (st && !(key && st.id === s.id && Date.parse(st.validUntil) > now() && await sigOk(key.publicKey, (function () { var b = {}; for (var q in st) if (q !== 'signature') b[q] = st[q]; return b; })(), st.signature))) st = null;
    if (!st) {
      var okUrl = typeof s.status === 'string' && issuers.some(function (a) { return s.status.indexOf(a + '/verify/status/') === 0; });
      if (!okUrl) return fail('The statement’s status link isn’t Big Dipper’s', String(s.status));
      st = (await json(s.status)).body;
    }
    if (!st) return fail('Big Dipper couldn’t say whether it still stands', 'Try again in a minute.');
    if (st.status !== 'active') return fail('The owner withdrew their verification', 'Big Dipper no longer stands by it.');
    step(st.renewalOverdue ? 'warn' : 'ok', st.renewalOverdue ? 'Big Dipper still stands by it, but its renewal is overdue' : 'Big Dipper still stands by it', 'Renewal due ' + new Date(st.renewalDue).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) + '.');
    out.ok = true; out.verified = true; out.name = signedName; out.statement = s;
    out.verdict = '✓ Sent by ' + signedName + ', verified by Big Dipper';
    return out;
  }

  // ── a signed request ────────────────────────────────────────────────────
  var sfStr = function (v) { var m = String(v || '').trim().match(/^"((?:[^"\\]|\\.)*)"$/); return m ? m[1].replace(/\\(.)/g, '$1') : null; };
  async function checkRequest(r) {
    var steps = [], out = { steps: steps, ok: false, verdict: '', purpose: null, assistant: null, vouch: null };
    var step = function (state, title, why) { steps.push({ state: state, title: title, why: why }); };
    var fail = function (title, why) { step('bad', title, why); out.verdict = 'This didn’t check out.'; return out; };
    var h = {}; for (var k in (r.headers || {})) h[k.toLowerCase()] = String(r.headers[k]);
    var url; try { url = new URL(r.url); } catch (e) { return fail('That isn’t a web address', String(r.url)); }
    var input = h['signature-input'] || '', sigH = h['signature'] || '';
    var mi = input.match(/^\s*sig1=(\(([^)]*)\)(.*))$/), ms = sigH.match(/sig1=:([A-Za-z0-9+\/=]+):/);
    if (!mi || !ms) return fail('It isn’t signed', 'There’s no Signature-Input and Signature for sig1.');
    var raw = mi[1], covered = (mi[2].match(/"[^"]+"/g) || []).map(function (c) { return c.slice(1, -1); }), params = {};
    (mi[3].match(/;[a-z]+=("[^"]*"|\d+)/g) || []).forEach(function (p) { var kv = p.slice(1).split('='); params[kv[0]] = kv.slice(1).join('=').replace(/^"|"$/g, ''); });
    if (params.tag !== 'web-bot-auth') return fail('It isn’t an agent signature', 'Its tag is “' + (params.tag || 'none') + '”, not web-bot-auth.');
    if (params.alg && params.alg !== 'ed25519') return fail('It uses a signing method this page doesn’t check', params.alg);
    var t = Math.floor(now() / 1000);
    if (!(Number(params.expires) > t)) return fail('The signature has expired', 'Signed requests are good for 5 minutes.');
    if (Number(params.created) > t + 60) return fail('The signature is dated in the future', '');
    var need = ['@method', '@authority', '@path', 'signature-agent', 'agent-purpose', 'agent-id'];
    var missing = need.filter(function (c) { return covered.indexOf(c) < 0; });
    if (missing.length) return fail('Some of what matters isn’t signed', missing.join(', '));
    var agent = sfStr(h['signature-agent']);
    if (!agent || !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(agent.replace(/\/$/, ''))) return fail('It doesn’t say which Little Dipper sent it', String(h['signature-agent']));
    var origin = new URL(agent).origin;
    var dir = await json(origin + '/.well-known/http-message-signatures-directory').catch(function () { return { ok: false }; });
    if (!dir.ok || !dir.body || !Array.isArray(dir.body.keys)) return fail('We couldn’t read the sender’s key directory', origin + '/.well-known/http-message-signatures-directory');
    var jwk = dir.body.keys.filter(function (k2) { return k2.kid === params.keyid && k2.kty === 'OKP' && k2.crv === 'Ed25519'; })[0];
    if (!jwk) return fail('The key it was signed with isn’t in the sender’s key directory', String(params.keyid));
    var val = function (c) { if (c === '@method') return String(r.method || 'GET').toUpperCase(); if (c === '@authority') return url.host.toLowerCase(); if (c === '@path') return url.pathname || '/'; if (c === '@query') return url.search || '?'; return h[c] === undefined ? null : h[c].trim(); };
    var lines = []; for (var i = 0; i < covered.length; i++) { var vv = val(covered[i]); if (vv === null) return fail('A signed header is missing', covered[i]); lines.push('"' + covered[i] + '": ' + vv); }
    lines.push('"@signature-params": ' + raw);
    var base = lines.join('\n');
    out.signatureBase = base;
    // A body has to be covered by the signature, through its digest, and has to match it.
    var bodyBytes = r.body === undefined || r.body === null ? null : typeof r.body === 'string' ? enc(r.body) : r.body;
    var hasBody = !!bodyBytes && bodyBytes.length > 0;
    if (hasBody && covered.indexOf('content-digest') < 0) return fail('The body isn’t signed', 'It has a body, but its digest isn’t covered by the signature, so it could have been changed.');
    var bodyOk = false;
    if (hasBody) {
      var dg = 'sha-256=:' + b64(await sha(bodyBytes)) + ':';
      if (h['content-digest'] !== dg) return fail('The body was changed', 'We hashed the body we received, and it doesn’t match the digest that was signed.');
      bodyOk = true;
    }
    var spki = spkiFromJwkX(jwk.x);
    if (!(await verifyRaw(spki, enc(base), unb64(ms[1])))) return fail('The signature doesn’t match', 'Either it was changed on the way, or it wasn’t signed by ' + origin.replace(/^https?:\/\//, '') + '.');
    step('ok', 'Signed by ' + origin.replace(/^https?:\/\//, ''), 'RFC 9421 signature, checked against the key in its key directory (' + params.keyid + ').');
    if (bodyOk) step('ok', 'The message wasn’t changed', 'We hashed the body we received (SHA-256), and it matches the digest the sender signed.');
    out.purpose = h['agent-purpose']; out.assistant = sfStr(h['agent-assistant']);
    step('ok', 'It says what it’s for', (PURPOSES[out.purpose] || out.purpose) + (out.assistant ? ', sent by ' + out.assistant : '') + '. Both are covered by the signature.');
    var agentId = sfStr(h['agent-id']);
    var am = agentId && agentId.match(/^(https?:\/\/[^\/]+)\/a\/([A-Za-z0-9_-]{8,32})$/);
    if (!am || new URL(am[1]).origin !== origin) return fail('Its agent ID link isn’t from the same Little Dipper', String(agentId));
    var v = await checkVouch(am[1] + '/' + am[2]);
    for (var j = 0; j < v.steps.length; j++) steps.push(v.steps[j]);
    out.vouch = v.vouch; out.facts = v.facts;
    if (!v.ok) { out.verdict = v.verdict; return out; }
    if (v.vouch && v.vouch.purpose !== out.purpose) return fail('The purpose doesn’t match the agent ID', 'The request says ' + out.purpose + ', the agent ID says ' + v.vouch.purpose + '.');
    if (spki !== (out.nodeKey = v.received.nodeKey)) return fail('The key directory and the Little Dipper don’t agree', 'They give different keys.');
    out.ok = true; out.verified = v.verified; out.name = v.name;
    out.verdict = v.verified ? '✓ Sent by ' + v.name + ', verified by Big Dipper' : 'Sent by ' + v.name + '’s assistant. The name isn’t verified.';
    return out;
  }

  return { checkVouch: checkVouch, checkRequest: checkRequest, PURPOSES: PURPOSES };
}
`;

type Step = { state: 'ok' | 'warn' | 'bad'; title: string; why: string };
export type AgentCheck = {
  checkVouch(where: string): Promise<{ steps: Step[]; ok: boolean; verdict: string; vouch: unknown }>;
  checkRequest(r: { method: string; url: string; headers: Record<string, string>; body?: string | Uint8Array | null }): Promise<{ steps: Step[]; ok: boolean; verdict: string; purpose: string | null; assistant: string | null; signatureBase?: string; vouch: unknown }>;
};

/** The same rules, on the service (the echo address). */
export function agentCheck(o: { keys: { id: string; publicKey: string; until?: string | null; compromised?: boolean }[]; issuers: string[]; fetch?: typeof fetch }): AgentCheck {
  // eslint-disable-next-line no-new-func
  const make = new Function('deps', `${AGENT_CHECK_JS}\nreturn makeAgentCheck(deps);`) as (d: unknown) => AgentCheck;
  return make({ subtle: globalThis.crypto.subtle, fetch: o.fetch ?? fetch, keys: o.keys, issuers: o.issuers });
}

/**
 * What the echo address may fetch while checking: the sender's key directory, descriptor, vouch and Big Dipper's
 * status. Anyone can send to the echo, so the addresses come from strangers: https only, a public name (no numeric
 * address), nothing that looks up to a private or internal address, 5 seconds, 64 KB.
 */
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]] as const) blocked.addSubnet(a, p, 'ipv6');
const isPrivate = (ip: string) => { const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i); return m ? blocked.check(m[1], 'ipv4') : blocked.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4'); };

export function guardedFetch(allowLocal = false): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const local = allowLocal && ['localhost', '127.0.0.1'].includes(u.hostname);
    if (!local) {
      if (u.protocol !== 'https:' || net.isIP(u.hostname) || u.username || (u.port && u.port !== '443')) throw new Error(`Won’t fetch ${u.origin}`);
      const all = await dns.lookup(u.hostname, { all: true });
      if (!all.length || all.some((a) => isPrivate(a.address))) throw new Error(`${u.hostname} isn’t a public address`);
    }
    const r = await fetch(u, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) });
    const buf = new Uint8Array(await r.arrayBuffer()).slice(0, 64 * 1024);
    return new Response(buf, { status: r.status, headers: r.headers });
  }) as typeof fetch;
}
