/**
 * Email in (LD-128): Cloudflare's Email Worker for the node zone (mylittledipper.org). Every address there is a hosted
 * Little Dipper's. This passes each message, untouched, to Big Dipper's service, which hands it to that node; the node
 * decides whether it's from its owner. If it's turned away, the sender hears why straight away (setReject).
 *
 * It does no work of its own (the free plan allows very little time per message): the message is streamed straight on.
 * Secrets: RELAY_SECRET (the same as Big Dipper's BD_EMAIL_RELAY_SECRET). Vars: RELAY_URL.
 */
const MAX = 15 * 1024 * 1024;

export default {
  async email(message, env) {
    if (message.rawSize > MAX) return message.setReject('This email is too big for a Little Dipper (15 MB at most).');
    let answer = {};
    try {
      const r = await fetch(env.RELAY_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${env.RELAY_SECRET}`, 'content-type': 'message/rfc822', 'x-rcpt-to': message.to, 'x-mail-from': message.from },
        body: message.raw,
      });
      answer = await r.json().catch(() => ({}));
      if (r.ok && answer.accepted) return;
    } catch {
      answer = {};
    }
    message.setReject(answer.message || 'This Little Dipper couldn’t take this email right now. Please try again later.');
  },
};
