import { hashToken, HttpError, json, readLimited } from './http';
import { removeObject } from './cleanup';
import type { Env, FileRow } from './types';

export async function deleteFile(request: Request, env: Env, id: string): Promise<Response> {
  let token: string;
  try {
    const data = JSON.parse(new TextDecoder().decode(await readLimited(request, 1024)));
    token = data.token;
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'A valid deletion token is required.');
  }
  const confirmStorage = request.headers.get('X-Confirm-Storage') === '1';
  // Cleanup clears the token hash and eventually purges the row after object removal.
  const row = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first<FileRow>();
  if (!row || row.object_deleted_at != null) {
    return confirmStorage ? json({ deleted: true, storage: 'removed' }) : json({ deleted: true, alreadyDeleted: true }, 410);
  }
  if (!row || !row.delete_hash || await hashToken(token) !== row.delete_hash) {
    throw new HttpError(403, 'This deletion link is invalid or no longer available.');
  }
  const now = Date.now();
  await env.DB.prepare("UPDATE files SET status = 'deleted', deleted_at = COALESCE(deleted_at, ?) WHERE id = ?")
    .bind(now, id).run();
  try { if (row.object_key) await removeObject(env, id, row.object_key, now); }
  catch {
    console.error('early_delete_storage_retry_needed');
    if (confirmStorage) return json({ deleted: true, storage: 'pending' }, 202);
  }
  if (confirmStorage) return json({ deleted: true, storage: 'removed' });
  return json({ deleted: true });
}
