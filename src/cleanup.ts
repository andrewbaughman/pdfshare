import { HOUR, WEEK, type Env, type FileRow } from './types';

const BATCH = 200;

export async function removeObject(env: Env, id: string, key: string, now: number): Promise<void> {
  await env.PDFS.delete(key);
  await env.DB.prepare(`UPDATE files SET status = 'deleted',
    deleted_at = COALESCE(deleted_at, ?), object_deleted_at = ?,
    object_key = NULL, filename = NULL, content_type = NULL, size = 0, delete_hash = NULL WHERE id = ?`)
    .bind(now, now, id).run();
}

export async function cleanup(env: Env, now = Date.now()): Promise<void> {
  const due = await env.DB.prepare(`SELECT * FROM files WHERE object_deleted_at IS NULL AND
    (status = 'deleted' OR (status = 'ready' AND expires_at <= ?) OR (status = 'pending' AND created_at <= ?))
    ORDER BY expires_at LIMIT ?`).bind(now, now - HOUR, BATCH).all<FileRow>();
  let removed = 0;
  let failures = 0;
  for (const row of due.results) {
    try {
      // Mark first: a storage failure must not leave the file accessible.
      await env.DB.prepare("UPDATE files SET status = 'deleted', deleted_at = COALESCE(deleted_at, ?) WHERE id = ?")
        .bind(now, row.id).run();
      if (row.object_key) await removeObject(env, row.id, row.object_key, now);
      removed++;
    } catch { failures++; }
  }
  await env.DB.prepare('DELETE FROM files WHERE id IN (SELECT id FROM files WHERE object_deleted_at <= ? LIMIT ?)')
    .bind(now - WEEK, BATCH).run();

  // One bounded page per run. Persist the cursor so large buckets get a full
  // sweep without repeatedly scanning every object or allocating a queue.
  const cursor = await env.DB.prepare("SELECT value FROM maintenance WHERE key = 'r2_cursor'").first<{ value: string }>();
  const page = await env.PDFS.list({ prefix: 'pdf/', limit: 100, cursor: cursor?.value || undefined });
  if (page.objects.length) {
    const keys = page.objects.map((object) => object.key);
    const rows = await env.DB.prepare(`SELECT object_key FROM files WHERE object_key IN (${keys.map(() => '?').join(',')})`)
      .bind(...keys).all<{ object_key: string }>();
    const known = new Set(rows.results.map((row) => row.object_key));
    for (const object of page.objects) {
      if (!known.has(object.key) && object.uploaded.getTime() < now - HOUR) {
        try { await env.PDFS.delete(object.key); } catch { failures++; }
      }
    }
  }
  await env.DB.prepare("INSERT INTO maintenance(key, value) VALUES ('r2_cursor', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(page.truncated ? page.cursor : '').run();
  const stats = await env.DB.prepare(`SELECT COALESCE(SUM(size), 0) AS bytes,
    COALESCE(SUM(CASE WHEN object_deleted_at IS NULL AND (status = 'deleted' OR expires_at <= ?) THEN 1 ELSE 0 END), 0) AS backlog FROM files`)
    .bind(now).first();
  console.log(JSON.stringify({ event: 'cleanup', removed, failures, ...stats }));
  if (failures) throw new Error('Cleanup incomplete; next run will retry.');
}
