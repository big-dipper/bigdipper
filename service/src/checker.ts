/**
 * The identity checker: one page, served in two places.
 *   - On the service, at /verify/check: what a profile's "Check it yourself" link opens.
 *   - On thebigdipper.org/check, built into the static site with Big Dipper's keys written into the site's own code.
 *     That copy doesn't depend on the service at all for the keys, so even someone who took over the service
 *     couldn't make it vouch for a statement they signed. It's the one to bookmark.
 *
 * Everything is checked in the visitor's browser, with keys anyone can see: nothing is taken on trust from the
 * profile, and the node's address stays after # so Big Dipper's server never learns whose profile is checked (it
 * only answers "does statement vst_… still stand?").
 *   1. The node answers a one-time challenge with its own key, and that key is the node the statement is about.
 *   2. Big Dipper's signature on the statement holds, with one of Big Dipper's published keys.
 *   3. Each fact shown matches the digest Big Dipper signed.
 *   4. The name the node signs into its proof matches the legal name, when the legal name is shown.
 *   5. Big Dipper still stands by it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { COUNTRY_A2 } from './countries.js';
import { AGENT_CHECK_JS } from './agentCheck.js';

/** One of Big Dipper's signing keys. A retired key still checks statements it signed before `until`. */
export type IssuerKey = { id: string; publicKey: string; from?: string | null; until?: string | null; compromised?: boolean };

/** A key's fingerprint: SHA-256 of the key, in groups of four, the way people compare keys by eye. */
export function fingerprint(publicKeyB64: string) {
  const hex = crypto.createHash('sha256').update(Buffer.from(publicKeyB64, 'base64')).digest('hex').toUpperCase();
  return hex.match(/.{4}/g)!.join(' ');
}

/**
 * Where each claim on the page is done in the code, at the exact commit that's running (Render says which), so the
 * lines don't move. The places are marked "claim: <name>" in the source.
 */
const REPO = 'https://github.com/big-dipper/bigdipper';
export function claimLinks(commit: string | null | undefined, dir = new URL('.', import.meta.url)) {
  const ref = commit && /^[0-9a-f]{7,40}$/i.test(commit) ? commit : 'main';
  const out: Record<string, string> = {};
  for (const file of ['verify.ts', 'checker.ts']) {
    let src = '';
    try { src = fs.readFileSync(new URL(file, dir), 'utf8'); } catch { continue; }
    src.split('\n').forEach((line, i) => {
      const m = line.match(/\/\/ claim: ([a-z-]+)/);
      if (m && !out[m[1]]) out[m[1]] = `${REPO}/blob/${ref}/service/src/${file}#L${i + 1}`;
    });
  }
  return out;
}

export type CheckerConfig = {
  /** Big Dipper's keys, current first. */
  keys: IssuerKey[];
  /** Big Dipper's own addresses: a statement's status link must be at one of them. */
  issuers: string[];
  /** Links to the code behind each claim (claimLinks). */
  code?: Record<string, string>;
  /** Where the keys are published, to compare. */
  keysUrl: string;
  /** Built into thebigdipper.org (the copy to trust most), or served by the service. */
  standalone?: boolean;
};

export function checkerHtml(cfg: CheckerConfig) {
  const json = JSON.stringify({ ...cfg, countries: COUNTRY_A2 }).replace(/</g, '\\u003c');
  const see = (k: string) => cfg.code?.[k] ? ` <a class="code" href="${cfg.code[k]}" target="_blank" rel="noopener noreferrer">See the code</a>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Check a verified identity · Big Dipper</title>
<meta name="referrer" content="no-referrer">
<style>
body{font:17px/1.55 system-ui,sans-serif;background:#0d1020;color:#f1ead8;margin:0;padding:32px 20px;box-sizing:border-box}
main{max-width:38rem;margin:0 auto}h1{font-size:1.7rem;font-weight:650;margin:0 0 .25rem}h2{font-size:1.05rem;margin:1.8rem 0 .5rem;color:#f1ead8}
p{color:#cfc7b3;margin:.45rem 0}.muted{color:#9c957f;font-size:.9rem}a{color:#f3c46b}a.code{font-size:.82rem;white-space:nowrap}
ol{list-style:none;padding:0;margin:1rem 0;display:grid;gap:.6rem}li{display:flex;gap:.7rem;align-items:flex-start;background:#161a30;border-radius:14px;padding:.75rem 1rem}
.mark{flex:none;width:1.6rem;height:1.6rem;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:.9rem;background:#2a2f4a;color:#9c957f}
.ok .mark{background:#3f8f6b;color:#fff}.bad .mark{background:#b34a3c;color:#fff}.warn .mark{background:#c08a2e;color:#fff}
li b{display:block;font-weight:600}li span.why{display:block;color:#9c957f;font-size:.88rem}
.facts{display:flex;flex-wrap:wrap;gap:.4rem;margin:.6rem 0}.facts span{border:1px solid #3a3f5c;border-radius:999px;padding:.2rem .7rem;font-size:.92rem}
.verdict{font-size:1.15rem;font-weight:600;margin:1.2rem 0 .3rem}code{font-size:.78rem;word-break:break-all;color:#9c957f}
.claims{padding-left:1.1rem;color:#cfc7b3;margin:.4rem 0}.claims li{display:list-item;background:none;padding:.15rem 0;border-radius:0}
form{display:flex;gap:.5rem;margin:1rem 0;flex-wrap:wrap}input{flex:1;min-width:14rem;font:inherit;padding:.55rem .9rem;border-radius:999px;border:1px solid #3a3f5c;background:#161a30;color:#f1ead8}
details.tech{margin:1.8rem 0 .5rem;border-top:1px solid #2a2f4a;padding-top:1rem}details.tech summary{cursor:pointer;font-weight:600;color:#f1ead8}
.tech h3{font-size:.9rem;margin:1.1rem 0 .3rem;color:#f1ead8}.tech pre{background:#161a30;border-radius:10px;padding:.7rem .9rem;overflow-x:auto;font-size:.76rem;line-height:1.45;color:#cfc7b3;margin:.3rem 0;white-space:pre-wrap;word-break:break-all}
.tech .fact{background:#161a30;border-radius:10px;padding:.6rem .9rem;margin:.4rem 0;font-size:.8rem}.tech .fact b{color:#f1ead8}.tech .fact div{word-break:break-all;color:#9c957f}.tech .fact .m{color:#7fd1a8}.tech .fact .x{color:#e88a7c}
button{font:inherit;font-weight:600;padding:.55rem 1.1rem;border-radius:999px;border:0;background:#f3c46b;color:#0d1020;cursor:pointer}
[hidden]{display:none!important}
.fp{font-family:ui-monospace,monospace;font-size:.85rem;color:#f1ead8;letter-spacing:.02em}
</style></head><body><main>
<h1>Check a verified identity</h1>
<p id="who" class="muted">Checking…</p>
<form id="ask" hidden><input id="addr" placeholder="jane.mylittledipper.org" aria-label="A Little Dipper’s address" autocomplete="off"><button>Check</button></form>
<form id="askreq" hidden style="display:grid;gap:.5rem"><textarea id="rawreq" rows="10" aria-label="The request" placeholder="POST https://example.com/ask&#10;Signature-Agent: &quot;https://jane.mylittledipper.org&quot;&#10;Signature-Input: sig1=(…)&#10;Signature: sig1=:…:&#10;…&#10;&#10;{&quot;the&quot;: &quot;body&quot;}" style="font:13px/1.4 ui-monospace,monospace;padding:.7rem .9rem;border-radius:14px;border:1px solid #3a3f5c;background:#161a30;color:#f1ead8"></textarea><button style="justify-self:start">Check this request</button></form>
<p id="modes" class="muted" hidden><a href="#request" id="toreq">Check a signed request instead</a></p>
<div class="verdict" id="verdict"></div>
<div class="facts" id="facts"></div>
<ol id="steps"></ol>
<section id="agentmeans" hidden><h2>What this means</h2>
<p>An AI assistant sent this for the person named above. Their Little Dipper (their own personal data server) vouched for it, and only for what they allow their assistant to do. Anything with money, contracts, sensitive details or that’s hard to undo, their assistant has to ask them first.</p>
<p id="agentverified">Big Dipper checked this person once, through an ID verification company: a government ID, a live selfie, and the selfie matched to the ID photo. Big Dipper signs only the facts it checked, and the person chooses which ones their assistant shows.</p>
<p class="muted">Every step above ran in your browser. <a href="https://thebigdipper.org/agents">How agent IDs work</a></p>
<p class="muted"><a href="https://thebigdipper.org/start">Get an agent ID for your own assistant →</a></p>
</section>
<section id="idmeans"><h2>What this means</h2>
<p id="means">Big Dipper checked this person through an ID verification company:</p>
<ul class="claims">
<li>A government ID, and a selfie to show they were really holding it. Every part had to pass.${see('all-parts')}</li>
<li>The ID had to say the same legal name and date of birth as their profile.${see('matches-profile')}</li>
<li>Big Dipper signed a statement of what it found, one fact at a time.${see('signed')}</li>
<li>The photos were deleted as soon as the result was in.${see('photos-deleted')}</li>
</ul>
<p>The owner of this Little Dipper chose which facts to show here, and nothing else. A checkmark says nothing about who they are beyond these facts: it means Big Dipper checked them, they haven’t been changed since, and Big Dipper still stands by them. Their Little Dipper shows the checkmark only while the name and birth date on the profile match the ID.</p>
<p class="muted">Every step above ran in your browser.${see('in-browser')}</p></section>
<h2>Big Dipper’s key</h2>
<p class="muted">The signature was checked against this key. Compare its fingerprint with the one published at <a href="${cfg.keysUrl}">${cfg.keysUrl.replace(/^https?:\/\//, '')}</a> and in Big Dipper’s code.${cfg.standalone ? '' : ' For the strongest check, use <a href="https://thebigdipper.org/check">thebigdipper.org/check</a>: its copy of the key is built into the site, not served by this service.'}</p>
<p class="fp" id="fp"></p>
<details class="tech" id="tech" hidden><summary>Technical details</summary>
<p class="muted">What this page received and checked, for anyone who wants to check it another way. Signatures are Ed25519 over the canonical JSON (keys sorted, no spaces) of what’s signed. Each fact’s hash is base64url(SHA-256(canonical JSON of [salt, fact, value])).</p>
<h3>Facts</h3><p class="muted">Each fact the owner shows comes with its salt, so you can recompute its hash. Hidden facts show only the hash Big Dipper signed.</p><div id="tfacts"></div>
<h3>Statement Big Dipper signed</h3><pre id="tstatement"></pre>
<h3>Big Dipper’s signature</h3><pre id="tsig"></pre>
<h3>Key it was checked with</h3><pre id="tkey"></pre>
<h3>This Little Dipper’s answer to our one-time code</h3><pre id="tproof"></pre>
<h3>This Little Dipper’s signature on it</h3><pre id="tproofsig"></pre>
<div id="tagent" hidden><h3>The agent ID this Little Dipper sent</h3><pre id="tvouch"></pre><h3>Signature base (RFC 9421)</h3><pre id="tbase"></pre></div>
<p class="muted">This Little Dipper’s key, from <span id="tdescurl"></span></p><pre id="tnodekey"></pre>
</details>
<p class="muted"><a href="https://thebigdipper.org">thebigdipper.org</a></p>
</main>
<script>
${AGENT_CHECK_JS}
(async () => {
  const CFG = ${json};
  const $ = (id) => document.getElementById(id);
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
  const fpOf = async (keyB64) => [...new Uint8Array(await sha(unb64(keyB64)))].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase().match(/.{4}/g).join(' ');
  // claim: in-browser
  const sigOk = async (keyB64, payload, sigB64) => { try { const k = await crypto.subtle.importKey('spki', unb64(keyB64), { name: 'Ed25519' }, false, ['verify']); return await crypto.subtle.verify({ name: 'Ed25519' }, k, unb64(sigB64), enc(canon(payload))); } catch { return false; } };
  const day = (v) => { const [y, m, d] = String(v).split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }); };
  const country = (c) => { const a2 = CFG.countries[String(c || '').toUpperCase()]; try { return a2 ? new Intl.DisplayNames([navigator.language || 'en'], { type: 'region' }).of(a2) : c; } catch { return c; } };
  const LABELS = { person: 'A real person', name: 'Name', legalName: 'Legal name', birthDate: 'Date of birth', over18: 'Over 18', over21: 'Over 21', documentCountry: 'ID issued by' };
  const factText = (k, v) => typeof v === 'boolean' ? (v ? LABELS[k] : 'Not ' + LABELS[k].toLowerCase()) : LABELS[k] + ': ' + (k === 'birthDate' ? day(v) : k === 'documentCountry' ? country(v) : v);
  $('fp').textContent = await fpOf(CFG.keys[0].publicKey);

  // ── Agent ID: a link from a message (#agent=), or a signed request pasted in (#request) ──
  const agentHash = decodeURIComponent((location.hash.match(/agent=([^&]+)/) || [])[1] || '');
  const wantsReq = location.hash === '#request';
  if (agentHash || wantsReq) {
    document.title = 'Check an agent ID · Big Dipper';
    document.querySelector('h1').textContent = wantsReq ? 'Check a signed request' : 'Check an agent ID';
    $('idmeans').hidden = true;
    const checker = makeAgentCheck({ subtle: crypto.subtle, fetch: (u, o) => fetch(u, o), keys: CFG.keys, issuers: CFG.issuers });
    const show = (r) => {
      for (const x of r.steps) step(x.state, x.title, x.why);
      $('verdict').textContent = r.verdict;
      const v = r.vouch;
      if (v && r.ok) {
        const chip = (t) => { const e = document.createElement('span'); e.textContent = t; $('facts').append(e); };
        chip('For: ' + (checker.PURPOSES[v.purpose] || v.purpose));
        chip('Sent by ' + v.assistant);
        if (v.recipient) chip((v.kind === 'request' ? 'To ' : 'Sent to ') + v.recipient);
        chip(new Date(v.createdAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }));
        if (v.shown && r.verified) { if (v.shown.over21 === true) chip('✓ Over 21'); else if (v.shown.over18 === true) chip('✓ Over 18'); if (v.shown.birthDate) chip('✓ Born ' + day(v.shown.birthDate)); if (v.shown.documentCountry) chip('✓ ID issued by ' + country(v.shown.documentCountry)); }
        if (v.summary) $('who').textContent = '“' + v.summary + '”';
        $('agentverified').hidden = !r.verified;
      }
      $('agentmeans').hidden = false;
      // A failed check vouches for nothing: no "Big Dipper checked this person", no "checked against this key".
      if (!r.ok || !r.verified) $('agentverified').hidden = true;
      if (!r.ok || !r.verified) { const k = $('fp').closest('main').querySelectorAll('h2'); for (const h of k) if (h.textContent === 'Big Dipper’s key') { h.hidden = true; let n = h.nextElementSibling; while (n && n.tagName !== 'H2' && n.tagName !== 'DETAILS' && !(n.tagName === 'P' && n.querySelector('a[href="https://thebigdipper.org"]'))) { n.hidden = true; n = n.nextElementSibling; } } }
      if (v) { $('tvouch').textContent = JSON.stringify(v, null, 2); $('tagent').hidden = false; $('tech').hidden = false; }
      if (r.signatureBase) { $('tbase').textContent = r.signatureBase; $('tagent').hidden = false; $('tech').hidden = false; }
      for (const f of r.facts || []) { const b = document.createElement('div'); b.className = 'fact'; b.innerHTML = ''; const h = document.createElement('b'); h.textContent = f.fact; b.append(h); for (const t of ['value: ' + JSON.stringify(f.value), 'salt: ' + f.salt, 'recomputed: ' + f.recomputed, 'signed: ' + f.signed]) { const d = document.createElement('div'); d.textContent = t; b.append(d); } const m = document.createElement('div'); m.className = f.match ? 'm' : 'x'; m.textContent = f.match ? '✓ match' : '✗ different'; b.append(m); $('tfacts').append(b); }
    };
    if (agentHash) {
      $('who').textContent = agentHash.split('/')[0];
      show(await checker.checkVouch(agentHash));
      return;
    }
    $('who').textContent = 'Paste a request your site received: the first line is the method and the full address, then the headers, a blank line, and the body.';
    $('askreq').hidden = false;
    $('askreq').addEventListener('submit', async (e) => {
      e.preventDefault();
      steps.textContent = ''; $('facts').textContent = ''; $('tfacts').textContent = ''; $('verdict').textContent = 'Checking…';
      const text = $('rawreq').value.replace(/\\r/g, '');
      const cut = text.indexOf('\\n\\n');
      const head = (cut < 0 ? text : text.slice(0, cut)).split('\\n').filter((l) => l.trim());
      const body = cut < 0 ? null : text.slice(cut + 2);
      const [method, url] = (head.shift() || '').trim().split(/ +/);
      const headers = {};
      for (const l of head) { const i = l.indexOf(':'); if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
      show(await checker.checkRequest({ method, url, headers, body: body && body.length ? body : null }));
    });
    return;
  }

  let node = '';
  try { const raw = decodeURIComponent((location.hash.match(/node=([^&]+)/) || [])[1] || ''); node = new URL(/^https?:\\/\\//.test(raw) ? raw : 'https://' + raw).origin; } catch {}
  if (!/^https:\\/\\//.test(node) && !/^http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?$/.test(node)) {
    $('who').textContent = 'Enter the address of a Little Dipper with a verified identity, or open this page from the “Check it yourself” link on its profile.';
    $('ask').hidden = false; $('modes').hidden = false; $('toreq').addEventListener('click', () => setTimeout(() => location.reload(), 0));
    $('ask').addEventListener('submit', (e) => { e.preventDefault(); location.hash = 'node=' + encodeURIComponent($('addr').value.trim()); location.reload(); });
    return;
  }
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
  {
    const put = (id, v) => { $(id).textContent = typeof v === 'string' ? v : JSON.stringify(v, null, 2); };
    put('tstatement', s); put('tsig', String(j.signature || '')); put('tproof', j.proof || {}); put('tproofsig', String(j.proofSignature || ''));
    put('tnodekey', String(desc.signingKey || '')); put('tdescurl', node + '/.well-known/little-dipper');
    const k = CFG.keys.find((x) => x.id === s.issuer);
    put('tkey', k ? k.id + '\\n' + k.publicKey : 'None of Big Dipper’s keys has the ID ' + s.issuer);
    $('tech').hidden = false;
  }
  const nodeKeyId = await idOf(desc.signingKey);
  const proofOk = j.proof && j.proof.challenge === challenge && new URL(j.proof.address).origin === node && j.proof.nodeId === nodeKeyId && await sigOk(desc.signingKey, j.proof, j.proofSignature);
  if (!proofOk) return fail('This page didn’t prove it’s the Little Dipper the statement is about', 'We sent it a one-time code to sign with its own key, and the answer didn’t check out. A copy of someone else’s statement fails here.');
  step('ok', 'This Little Dipper answered for itself', 'It signed a one-time code we sent, with its own key (' + nodeKeyId + ').');

  // 2. Big Dipper signed it, with one of its published keys (a retired key only for what it signed before it retired).
  const key = CFG.keys.find((k) => k.id === s.issuer);
  if (!key || !(await sigOk(key.publicKey, s, j.signature))) return fail('Big Dipper didn’t sign this statement', 'The signature doesn’t match any of Big Dipper’s published keys, or the statement was changed after it was signed.');
  if (key.compromised) return fail('This statement was signed with a key Big Dipper no longer trusts', 'That key was retired after a security problem. The owner can verify again for free.');
  if (key.until && s.issuedAt > key.until) return fail('This statement was signed after its key was retired', 'Big Dipper stopped using that key on ' + new Date(key.until).toLocaleDateString() + '.');
  if (key !== CFG.keys[0]) $('fp').textContent = await fpOf(key.publicKey) + ' (a retired key, still good for what it signed)';
  {
    // Who checked comes from the signed statement, so an older statement keeps naming the company that checked it.
    const by = String(s.checked.by || ''), site = { Didit: 'https://didit.me' }[by], m = $('means');
    m.textContent = 'On ' + new Date(s.issuedAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }) + ', Big Dipper checked this person through ';
    if (site) { const a = document.createElement('a'); a.href = site; a.rel = 'noopener'; a.textContent = by; m.append(a); } else m.append(by || 'an ID verification company');
    m.append(by ? ', an ID verification company:' : ':');
  }
  step('ok', 'Big Dipper signed this statement', 'Checked ' + new Date(s.issuedAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) + ' through ' + s.checked.by + ': ' + (s.checked.what || []).map((w) => ({ id_document: 'a government ID', liveness: 'a live selfie', face_match: 'the selfie matched to the ID photo' })[w] || w).join(', ') + '.');
  if (s.subject !== nodeKeyId) return fail('The statement is about a different Little Dipper', 'Big Dipper signed it for ' + s.subject + ', not for this one.');
  step('ok', 'It’s about this Little Dipper', 'The statement names this Little Dipper’s key, and nobody else’s.');

  // 3. Each fact shown is the one signed.
  const shown = Object.entries(j.disclosures || {});
  let changed = '';
  for (const [k, signed] of Object.entries(s.facts || {})) {
    const d = (j.disclosures || {})[k], box = document.createElement('div'), line = (cls, t) => { const e = document.createElement('div'); if (cls) e.className = cls; e.textContent = t; box.append(e); };
    box.className = 'fact'; const h = document.createElement('b'); h.textContent = k + (d ? '' : ' (hidden)'); box.append(h);
    if (d) {
      const digest = b64url(await sha(enc(canon([d.salt, k, d.value]))));
      line('', 'value: ' + JSON.stringify(d.value)); line('', 'salt: ' + d.salt); line('', 'recomputed: ' + digest);
      line('', 'signed: ' + signed); line(digest === signed ? 'm' : 'x', digest === signed ? '✓ match' : '✗ different');
      if (digest !== signed && !changed) changed = k;
    } else line('', 'signed: ' + signed);
    $('tfacts').append(box);
  }
  for (const [k] of shown) if (!(k in (s.facts || {})) && !changed) changed = k;
  if (changed) return fail('A fact was changed', (LABELS[changed] || changed) + ' isn’t what Big Dipper signed.');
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

  // 5. Big Dipper still stands by it. The status link is part of what Big Dipper signed, and must be Big Dipper's own.
  const statusOk = typeof s.status === 'string' && CFG.issuers.some((a) => s.status.startsWith(a + '/verify/status/'));
  if (!statusOk) return fail('The statement’s status link isn’t Big Dipper’s', String(s.status));
  const st = await fetch(s.status, { cache: 'no-store', referrerPolicy: 'no-referrer' }).then((r) => r.ok ? r.json() : null).catch(() => null);
  if (!st) return fail('Big Dipper couldn’t say whether it still stands', 'Try again in a minute.');
  if (st.status !== 'active') return fail('The owner withdrew this statement', 'Big Dipper no longer stands by it.');
  if (st.renewalOverdue) { step('warn', 'Big Dipper still stands by it, but its renewal is overdue', 'Renewal was due ' + new Date(st.renewalDue).toLocaleDateString() + '.'); $('verdict').textContent = 'Verified, renewal overdue.'; return; }
  step('ok', 'Big Dipper still stands by it', 'Renewal due ' + new Date(st.renewalDue).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) + '.');
  $('verdict').textContent = '✓ Verified by Big Dipper';
})();
</script></body></html>`;
}
