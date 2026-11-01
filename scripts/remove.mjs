// Credentialed operator action. Public deletion always uses a separate token.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const [environment, id] = process.argv.slice(2);
if (!['local', 'staging', 'production'].includes(environment) || !/^[A-Za-z0-9_-]{22}$/.test(id || '')) {
  console.error('Usage: npm run remove -- <local|staging|production> <public-id>');
  process.exit(1);
}
const now = Date.now();
const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
function wrangler(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status || 1);
}
// Mark inaccessible first, then delete the object. A failed delete remains queued
// for Cron, so never remove the database record before storage is cleaned up.
wrangler(['d1', 'execute', 'DB', '--env', environment, environment === 'local' ? '--local' : '--remote', '--command',
  `UPDATE files SET status = 'deleted', deleted_at = COALESCE(deleted_at, ${now}) WHERE id = '${id}'`]);
if (environment === 'local') {
  console.log('Access revoked. Run local scheduled cleanup to remove the stored object.');
} else {
  // Native R2 commands access remote storage; the bucket names match wrangler.jsonc.
  wrangler(['r2', 'object', 'delete', `pdfshare-${environment}/pdf/${id}`, '--remote', '--env', environment]);
  console.log('Access revoked and object removed. Hourly cleanup will finalize its tombstone.');
}
