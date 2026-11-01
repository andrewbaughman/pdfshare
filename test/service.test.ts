import { env as bindings } from 'cloudflare:workers';
import { applyD1Migrations, createExecutionContext } from 'cloudflare:test';
import { beforeAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import worker from '../src/index';
import { cleanup } from '../src/cleanup';
import { readLimited } from '../src/http';
import { HOUR, WEEK, MAX_BYTES, type Env, type FileRow } from '../src/types';

const env = bindings as unknown as Env & { TEST_MIGRATIONS: unknown };
const app = 'http://localhost:8787';
let pdf: Uint8Array;
let ip = 0;
function settings(overrides: Partial<Env> = {}): Env {
  return { ...env, ...overrides };
}
async function call(path: string, init: RequestInit = {}, overrides: Partial<Env> = {}) {
  const headers = new Headers(init.headers);
  if (init.method === 'POST' && !headers.has('Origin')) headers.set('Origin', app);
  return worker.fetch(new Request(new URL(path, app), { ...init, headers }), settings(overrides), createExecutionContext());
}
async function upload(overrides: Partial<Env> = {}, body: BodyInit = pdf, headerOverrides: Record<string, string> = {}) {
  const response = await call('/api/uploads', { method: 'POST', body, headers: {
    'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent('hello "world".pdf'), 'CF-Connecting-IP': `192.0.2.${++ip}`, ...headerOverrides,
  } }, overrides);
  return response;
}
async function saved() {
  const response = await upload();
  expect(response.status).toBe(201);
  const data = await response.json() as { url: string; deleteUrl: string; expiresAt: string };
  const id = new URL(data.url).pathname.split('/').pop()!;
  const token = new URL(data.deleteUrl).hash.split('.')[1];
  return { ...data, id, token };
}
async function row(id: string) { return env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first<FileRow>(); }

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS as never);
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]).drawText('Hello, PDFshare.');
  pdf = await doc.save();
});
beforeEach(async () => {
  await env.DB.exec('DELETE FROM files; DELETE FROM maintenance;');
  const objects = await env.PDFS.list();
  if (objects.objects.length) await env.PDFS.delete(objects.objects.map(o => o.key));
});
afterEach(() => { vi.restoreAllMocks(); });

describe('anonymous upload and direct delivery', () => {
  it('returns random links, a hashed deletion token, and an expiry exactly seven days away', async () => {
    const result = await saved();
    expect(result.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = (await row(result.id))!;
    expect(stored.delete_hash).not.toBe(result.token);
    expect(stored.delete_hash).toHaveLength(64);
    expect(stored.expires_at - stored.created_at).toBe(WEEK);
    expect(new Date(result.expiresAt).getTime()).toBe(stored.expires_at);
    expect((await saved()).id).not.toBe(result.id);
    const response = await call(result.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/pdf');
    expect(response.headers.get('Content-Disposition')).toMatch(/^inline; filename=/);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.has('Set-Cookie')).toBe(false);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf);
  });

  it('implements HEAD and byte range requests, including suffixes, open ends, and errors', async () => {
    const { url } = await saved();
    for (const [header, start, length] of [['bytes=0-4', 0, 5], ['bytes=-8', pdf.length - 8, 8], ['bytes=5-', 5, pdf.length - 5], ['bytes=0-999999', 0, pdf.length]] as const) {
      const response = await call(url, { headers: { Range: header } });
      expect(response.status).toBe(206);
      expect(response.headers.get('Content-Length')).toBe(String(length));
      expect(response.headers.get('Content-Range')).toBe(`bytes ${start}-${start + length - 1}/${pdf.length}`);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf.slice(start, start + length));
    }
    for (const header of ['bytes=9999999-', 'bytes=-0', 'bytes=8-2', 'bytes=0-1,4-5', 'garbage']) {
      const response = await call(url, { headers: { Range: header } });
      expect(response.status).toBe(416);
      expect(response.headers.get('Content-Range')).toBe(`bytes */${pdf.length}`);
      expect(await response.text()).toBe('');
    }
    const head = await call(url, { method: 'HEAD', headers: { Range: 'bytes=0-4' } });
    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Length')).toBe(String(pdf.length));
    expect(await head.text()).toBe('');
    const ifRange = await call(url, { headers: { Range: 'bytes=0-4', 'If-Range': '"unknown"' } });
    expect(ifRange.status).toBe(200);
    await ifRange.arrayBuffer();
  });

  it('rejects invalid, encrypted, empty and oversized files', async () => {
    for (const bytes of [new Uint8Array(), new TextEncoder().encode('not pdf'), new TextEncoder().encode('%PDF-1.7\ninvalid\n%%EOF')]) {
      expect((await upload({}, bytes)).status).toBe(400);
    }
    expect((await upload({}, pdf, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await upload({}, pdf, { 'Content-Length': String(MAX_BYTES + 1) })).status).toBe(413);
    const encrypted = await PDFDocument.create();
    encrypted.addPage();
    // An Encrypt entry is sufficient to exercise pdf-lib's encrypted-document
    // rejection, without introducing an encryption dependency just for tests.
    const plain = new TextDecoder().decode(await encrypted.save({ useObjectStreams: false }));
    const encryptionMarked = new TextEncoder().encode(plain.replace('/Root', '/Encrypt << /Filter /Standard >> /Root'));
    expect((await upload({}, encryptionMarked)).status).toBe(400);
    expect((await env.DB.prepare('SELECT COUNT(*) AS count FROM files').first<{count:number}>())!.count).toBe(0);
  });

  it('bounds chunked bodies without trusting a missing or forged length', async () => {
    const stream = () => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4)); c.enqueue(new Uint8Array(4)); c.close(); } });
    for (const headers of [{}, { 'Content-Length': '1' }]) {
      await expect(readLimited(new Request(app, { method: 'POST', body: stream(), headers }), 6)).rejects.toMatchObject({ status: 413 });
    }
  });

  it('enforces origin, pause switch, rate limits, and a concurrency-safe storage budget', async () => {
    expect((await upload({}, pdf, { Origin: 'https://other.example' })).status).toBe(403);
    expect((await upload({ UPLOADS_ENABLED: 'false' })).status).toBe(503);
    expect((await upload({ UPLOAD_LIMITER: { limit: async () => ({ success: false }) } })).status).toBe(429);
    const results = await Promise.all([upload({ STORAGE_BUDGET_BYTES: String(pdf.length) }), upload({ STORAGE_BUDGET_BYTES: String(pdf.length) })]);
    expect(results.map(r => r.status).sort()).toEqual([201, 503]);
  });

  it('rolls back a failed R2 write and keeps failures inaccessible', async () => {
    const bucket = { put: async () => { throw new Error('storage down'); }, delete: env.PDFS.delete.bind(env.PDFS) } as unknown as R2Bucket;
    expect((await upload({ PDFS: bucket })).status).toBe(503);
    const rows = await env.DB.prepare('SELECT * FROM files').all<FileRow>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].status).toBe('deleted');
    expect(rows.results[0].object_deleted_at).not.toBeNull();
    expect((await call(`/p/${rows.results[0].id}`)).status).toBe(410);
  });

  it('removes stored bytes when metadata publication fails after an R2 write', async () => {
    const brokenDB = {
      prepare(sql: string) {
        if (sql.includes("SET status = 'ready'")) return { bind: () => ({ run: async () => { throw new Error('database unavailable'); } }) };
        return env.DB.prepare(sql);
      },
    } as unknown as D1Database;
    expect((await upload({ DB: brokenDB })).status).toBe(503);
    expect((await env.PDFS.list()).objects).toHaveLength(0);
    const failed = await env.DB.prepare('SELECT * FROM files').first<FileRow>();
    expect(failed?.status).toBe('deleted');
    expect(failed?.size).toBe(0);
  });

  it('does not expose a reservation while its object is being written', async () => {
    const { id, url } = await saved();
    await env.DB.prepare("UPDATE files SET status = 'pending' WHERE id = ?").bind(id).run();
    expect((await call(url)).status).toBe(404);
  });

  it('reports missing storage as unavailable rather than returning an empty PDF', async () => {
    const { id, url } = await saved();
    await env.PDFS.delete(`pdf/${id}`);
    expect((await call(url)).status).toBe(503);
    const head = await call(url, { method: 'HEAD' });
    expect(head.status).toBe(503);
    expect(await head.text()).toBe('');
  });

  it('requires real Turnstile verification outside local mode and checks hostname/action', async () => {
    const production = { APP_ORIGIN: 'https://share.test', PDF_ORIGIN: 'https://pdf.test', LOCAL_DEV: 'false', TURNSTILE_SECRET_KEY: 'test-secret' };
    const send = () => call('https://share.test/api/uploads', { method: 'POST', body: pdf, headers: {
      Origin: 'https://share.test', 'Content-Type': 'application/pdf', 'X-Turnstile-Token': 'test-token', 'CF-Connecting-IP': `192.0.2.${++ip}`,
    } }, production);
    const remote = vi.spyOn(globalThis, 'fetch');
    const mock = (result: unknown) => remote.mockResolvedValueOnce(new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } }));
    mock({ success: true, hostname: 'evil.test', action: 'upload' });
    expect((await send()).status).toBe(400);
    mock({ success: true, hostname: 'share.test', action: 'wrong' });
    expect((await send()).status).toBe(400);
    mock({ success: true, hostname: 'share.test', action: 'upload' });
    expect((await send()).status).toBe(201);
    expect(remote).toHaveBeenCalledTimes(3);
    expect(remote.mock.calls[0][0]).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
  });
});

describe('expiration, deletion, and cleanup', () => {
  it('blocks GET, ranges and HEAD exactly at expiry without extending retention', async () => {
    const { url, id } = await saved();
    const expires = (await row(id))!.expires_at;
    const clock = vi.spyOn(Date, 'now');
    clock.mockReturnValue(expires - 1);
    const before = await call(url);
    expect(before.status).toBe(200); await before.arrayBuffer();
    expect((await row(id))!.expires_at).toBe(expires);
    clock.mockReturnValue(expires);
    for (const init of [{}, { method: 'HEAD' }, { headers: { Range: 'bytes=0-4' } }]) expect((await call(url, init)).status).toBe(410);
  });

  it('requires a correct token and POST; GET and previews never delete', async () => {
    const { id, token, url } = await saved();
    expect((await call(`/api/files/${id}/delete`)).status).toBe(404);
    expect((await call(`/api/files/${id}/delete`, { method: 'POST', body: JSON.stringify({ token: 'x'.repeat(43) }) })).status).toBe(403);
    expect((await row(id))!.status).toBe('ready');
    const response = await call(`/api/files/${id}/delete`, { method: 'POST', body: JSON.stringify({ token }) });
    expect(response.status).toBe(200);
    expect((await call(url)).status).toBe(410);
    expect(await env.PDFS.head(`pdf/${id}`)).toBeNull();
  });

  it('marks inaccessible before failed deletion and retries storage cleanup', async () => {
    const { id, token, url } = await saved();
    const broken = { delete: async () => { throw new Error('down'); } } as unknown as R2Bucket;
    expect((await call(`/api/files/${id}/delete`, { method: 'POST', body: JSON.stringify({ token }) }, { PDFS: broken })).status).toBe(200);
    expect((await call(url)).status).toBe(410);
    expect(await env.PDFS.head(`pdf/${id}`)).not.toBeNull();
    await cleanup(env);
    await cleanup(env);
    expect(await env.PDFS.head(`pdf/${id}`)).toBeNull();
  });

  it('expires files, retries cleanup failures, and purges tombstones after seven more days', async () => {
    const { id, url } = await saved();
    const expires = (await row(id))!.expires_at;
    const broken = { delete: async () => { throw new Error('down'); }, list: env.PDFS.list.bind(env.PDFS) } as unknown as R2Bucket;
    await expect(cleanup(settings({ PDFS: broken }), expires)).rejects.toThrow('Cleanup incomplete');
    expect((await row(id))!.status).toBe('deleted');
    await cleanup(env, expires + HOUR);
    expect(await env.PDFS.head(`pdf/${id}`)).toBeNull();
    expect((await call(url)).status).toBe(410);
    await cleanup(env, expires + HOUR + WEEK);
    expect(await row(id)).toBeNull();
    expect((await call(url)).status).toBe(404);
  });

  it('reconciles old orphan objects and abandoned reservations, preserving active uploads', async () => {
    const { id } = await saved();
    await env.PDFS.put('pdf/orphan', pdf);
    await env.DB.prepare("UPDATE files SET status = 'pending', created_at = ? WHERE id = ?").bind(Date.now() - HOUR * 2, id).run();
    await cleanup(env, Date.now() + HOUR * 2);
    expect(await env.PDFS.head('pdf/orphan')).toBeNull();
    expect(await env.PDFS.head(`pdf/${id}`)).toBeNull();
    expect((await row(id))!.status).toBe('deleted');
    const active = await saved();
    await cleanup(env);
    expect(await env.PDFS.head(`pdf/${active.id}`)).not.toBeNull();
  });

  it('keeps the PDF origin isolated and never falls back to the upload website', async () => {
    const production = { APP_ORIGIN: 'https://share.test', PDF_ORIGIN: 'https://pdf.test', LOCAL_DEV: 'false' };
    for (const path of ['/', '/api/config', '/delete', '/index.html', '/missing']) expect((await call(`https://pdf.test${path}`, {}, production)).status).toBe(404);
    expect((await call('https://share.test/p/aaaaaaaaaaaaaaaaaaaaaa', {}, production)).status).toBe(404);
    const response = await call('https://pdf.test/p/aaaaaaaaaaaaaaaaaaaaaa', { method: 'HEAD' }, production);
    expect(response.status).toBe(404); expect(await response.text()).toBe('');
  });
});
