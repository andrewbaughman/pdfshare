import { PDFDocument } from 'pdf-lib';
import { hashToken, HttpError, json, randomToken, readLimited, safeFilename } from './http';
import { removeObject } from './cleanup';
import { localMode, MAX_BYTES, WEEK, type Env } from './types';

async function verifyTurnstile(request: Request, env: Env): Promise<void> {
  // A local-only bypass keeps offline development independent of Cloudflare APIs.
  if (localMode(env)) return;
  if (!env.TURNSTILE_SECRET_KEY) throw new HttpError(503, 'Uploads are not configured.');
  const token = request.headers.get('X-Turnstile-Token');
  if (!token || token.length > 2048) throw new HttpError(400, 'Please complete the verification.');
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token });
  const ip = request.headers.get('CF-Connecting-IP');
  if (ip) body.set('remoteip', ip);
  let result: { success: boolean; hostname?: string; action?: string };
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body, signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error('verification unavailable');
    result = await response.json();
  } catch { throw new HttpError(503, 'Verification is unavailable. Please try again.'); }
  if (!result.success || result.hostname !== new URL(env.APP_ORIGIN).hostname || result.action !== 'upload') {
    throw new HttpError(400, 'Verification failed. Please try again.');
  }
}

export async function validatePdf(bytes: Uint8Array): Promise<void> {
  if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-' ||
      !new TextDecoder().decode(bytes.subarray(-1024)).includes('%%EOF')) {
    throw new HttpError(400, 'Choose a valid PDF file.');
  }
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: true });
    const pages = pdf.getPageCount();
    if (pdf.isEncrypted || pages < 1 || pages > 2000) throw new Error('Unsupported PDF');
  } catch { throw new HttpError(400, 'This PDF cannot be read. Use an unencrypted PDF with 1–2,000 pages.'); }
}

export async function upload(request: Request, env: Env): Promise<Response> {
  if (env.UPLOADS_ENABLED !== 'true') throw new HttpError(503, 'Uploads are temporarily paused.');
  const limited = await env.UPLOAD_LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') || 'local' });
  if (!limited.success) return json({ error: 'Too many uploads. Try again in a minute.' }, 429);
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/pdf') {
    throw new HttpError(415, 'Upload a PDF file.');
  }
  await verifyTurnstile(request, env);
  const bytes = await readLimited(request, MAX_BYTES);
  await validatePdf(bytes);
  const budget = Number(env.STORAGE_BUDGET_BYTES);
  if (!Number.isSafeInteger(budget) || budget < 1) throw new HttpError(503, 'Uploads are not configured.');
  const id = randomToken(16);
  const token = randomToken(32);
  const key = `pdf/${id}`;
  const now = Date.now();
  const filename = safeFilename(request.headers.get('X-File-Name'));
  // D1 serializes this single statement: concurrent uploads cannot oversubscribe
  // the budget. Pending uploads reserve capacity before an R2 write starts.
  const reserved = await env.DB.prepare(`
    INSERT INTO files (id, object_key, filename, size, delete_hash, status, created_at, expires_at)
    SELECT ?, ?, ?, ?, ?, 'pending', ?, ?
    WHERE (SELECT COALESCE(SUM(size), 0) FROM files WHERE object_deleted_at IS NULL) + ? <= ?
  `).bind(id, key, filename, bytes.length, await hashToken(token), now, now + WEEK, bytes.length, budget).run();
  if (!reserved.meta.changes) throw new HttpError(503, 'Storage is currently full. Please try again later.');
  let created: number;
  try {
    await env.PDFS.put(key, bytes, { httpMetadata: { contentType: 'application/pdf' } });
    created = Date.now();
    const ready = await env.DB.prepare(`UPDATE files SET status = 'ready', created_at = ?, expires_at = ?
      WHERE id = ? AND status = 'pending'`).bind(created, created + WEEK, id).run();
    if (!ready.meta.changes) throw new Error('reservation no longer available');
  } catch {
    // Retain the row until R2 deletion is confirmed; Cron retries either failure.
    try {
      await env.DB.prepare("UPDATE files SET status = 'deleted', deleted_at = ? WHERE id = ?")
        .bind(Date.now(), id).run();
      await removeObject(env, id, key, Date.now());
    } catch { console.error('upload_rollback_failed'); }
    throw new HttpError(503, 'The upload could not be saved. Please try again.');
  }
  console.log(JSON.stringify({ event: 'upload_saved', bytes: bytes.length }));
  return json({
    url: `${env.PDF_ORIGIN}/p/${id}`,
    deleteUrl: `${env.APP_ORIGIN}/delete#${id}.${token}`,
    expiresAt: new Date(created + WEEK).toISOString(),
  }, 201);
}
