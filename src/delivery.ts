import { deliveryContentType, DOWNLOAD_TYPE, PDF_TYPE } from './file-type';
import { disposition, HttpError } from './http';
import type { Env, FileRow } from './types';

export function parseRange(header: string, size: number): { offset: number; length: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    const length = Math.min(size, suffix);
    return { offset: size - length, length };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return null;
  return { offset: start, length: Math.min(end, size - 1) - start + 1 };
}

export async function deliver(request: Request, env: Env, id: string, publicCode = false): Promise<Response> {
  const query = publicCode ? 'SELECT * FROM files WHERE public_code = ?' : 'SELECT * FROM files WHERE id = ?';
  const row = await env.DB.prepare(query).bind(id).first<FileRow>();
  if (!row || row.status === 'pending') throw new HttpError(404, 'File not found.');
  if (row.status === 'deleted' || Date.now() >= row.expires_at) throw new HttpError(410, 'This file has expired or been deleted.');
  const contentType = deliveryContentType(row.content_type);
  const filename = row.filename || (contentType === PDF_TYPE ? 'document.pdf' : 'file');
  const headers = new Headers({
    'Content-Type': contentType,
    'Content-Disposition': disposition(filename, contentType === DOWNLOAD_TYPE ? 'attachment' : 'inline'),
    'Content-Length': String(row.size),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
  });
  // RFC 9110 defines Range on GET. Ignore it on HEAD, and send the full
  // representation when If-Range cannot be validated (we expose no validators).
  const rangeHeader = request.method === 'GET' && !request.headers.has('If-Range') ? request.headers.get('Range') : null;
  const range = rangeHeader ? parseRange(rangeHeader, row.size) : undefined;
  if (range === null) {
    headers.set('Content-Range', `bytes */${row.size}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }
  if (request.method === 'HEAD') {
    if (!await env.PDFS.head(row.object_key!)) throw new HttpError(503, 'The file is temporarily unavailable.');
    return new Response(null, { headers });
  }
  const object = await env.PDFS.get(row.object_key!, range ? { range } : undefined);
  if (!object) throw new HttpError(503, 'The file is temporarily unavailable.');
  if (range) {
    headers.set('Content-Length', String(range.length));
    headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${row.size}`);
  }
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
