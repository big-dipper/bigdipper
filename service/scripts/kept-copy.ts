/**
 * Support: a download link for a removed node's kept copy (the owner wrote in, wanting it back).
 *   R2_ENDPOINT=... R2_BUCKET=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... npx tsx scripts/kept-copy.ts <nodeId>
 * The copy is sealed: only the owner's recovery kit opens it, so the link is safe to email. It works for 7 days.
 */
import { backupStoreFromEnv } from '../src/backups.js';

const nodeId = process.argv[2];
const store = backupStoreFromEnv();
if (!store || !nodeId) throw new Error('Set the R2_* settings and give a node ID (ldn_…)');
const key = await store.kept(nodeId) ?? (await store.list(`nodes/${nodeId}/`)).sort().at(-1);
if (!key) { console.log(`No copy of ${nodeId} is kept.`); process.exit(1); }
console.log(`${key}\n${store.downloadUrl(key, 7 * 86400)}`);
