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
async function followShortLink(url: string, init: RequestInit = {}, overrides: Partial<Env> = {}) {
  const response = await call(url, init, overrides);
  if (response.status !== 302) return response;
  const location = response.headers.get('Location');
  if (!location) throw new Error('Short-link redirect had no location.');
  return call(location, init, overrides);
}
async function upload(overrides: Partial<Env> = {}, body: BodyInit = pdf, headerOverrides: Record<string, string> = {}) {
  const response = await call('/api/uploads', { method: 'POST', body, headers: {
    'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent('hello "world".pdf'), 'CF-Connecting-IP': `192.0.2.${++ip}`, ...headerOverrides,
  } }, overrides);
  return response;
}
async function saved(body: BodyInit = pdf, headers: Record<string, string> = {}) {
  const response = await upload({}, body, headers);
  expect(response.status).toBe(201);
  const data = await response.json() as { url: string; deleteUrl: string; expiresAt: string };
  const code = new URL(data.url).pathname.slice(1);
  const id = (await env.DB.prepare('SELECT id FROM files WHERE public_code = ?').bind(code).first<{id: string}>())!.id;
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

it.each(['/privacy', '/support'])('serves %s on the app host', async path => {
  const response = await call(path);
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Type')).toContain('text/html');
  expect(await response.text()).toContain('quickshare@mail.atbaughman.com');
  expect((await call('https://pdf.test' + path, {}, { PDF_ORIGIN: 'https://pdf.test' })).status).toBe(404);
});

describe('native verification assets', () => {
  it('keeps invisible iOS verification separate from the website', async () => {
    const origin = 'https://share.test';
    const production = { APP_ORIGIN: origin, PDF_ORIGIN: 'https://pdf.test', LOCAL_DEV: 'false',
      TURNSTILE_SITE_KEY: 'web-public', TURNSTILE_SECRET_KEY: 'web-secret',
      TURNSTILE_IOS_SITE_KEY: 'ios-public', TURNSTILE_IOS_SECRET_KEY: 'ios-secret' };
    const page = await call(origin + '/api/ios/verification', {}, production);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('data-sitekey="ios-public"');
    expect(html).not.toContain('ios-secret');
    expect(await (await call(origin + '/api/config', {}, production)).json()).toMatchObject({ siteKey: 'web-public' });
    const send = (path: string, overrides = production) => call(origin + path, { method: 'POST', body: pdf,
      headers: { Origin: origin, 'X-Turnstile-Token': 'sample', 'CF-Connecting-IP': `192.0.2.${++ip}` } }, overrides);
    const remote = vi.spyOn(globalThis, 'fetch');
    expect((await send('/api/ios/uploads', { ...production, TURNSTILE_IOS_SECRET_KEY: '' })).status).toBe(503);
    expect(remote).not.toHaveBeenCalled();
    for (const [route, secret] of [['/api/ios/uploads', 'ios-secret'], ['/api/uploads', 'web-secret']]) {
      remote.mockResolvedValueOnce(Response.json({ success: true, hostname: 'share.test', action: 'upload' }));
      expect((await send(route)).status).toBe(201);
      expect((remote.mock.lastCall?.[1]?.body as URLSearchParams).get('secret')).toBe(secret);
    }
  });

  it('serves the verification page and script from the app origin with website security headers', async () => {
    for (const path of ['/native-verification.html', '/native-verification.js']) {
      const response = await call(path);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Security-Policy')).toContain("frame-src https://challenges.cloudflare.com");
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    }
  });
});

describe('anonymous upload and direct delivery', () => {
  it('redirects legacy website and deletion links to the new origin', async () => {
    const settings = { APP_ORIGIN: 'https://filesharen.app', PDF_ORIGIN: 'https://files.example', LEGACY_APP_ORIGIN: 'https://old.example', LOCAL_DEV: 'false' };
    for (const path of ['/', '/delete', '/delete.html']) {
      const response = await call(`https://old.example${path}`, {}, settings);
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe(`https://filesharen.app${path}`);
    }
  });
  it('returns five-character app links, a hashed deletion token, and an expiry exactly seven days away', async () => {
    const result = await saved();
    expect(result.url).toMatch(/^http:\/\/localhost:8787\/[A-Z0-9]{5}$/);
    expect(result.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = (await row(result.id))!;
    expect(stored.delete_hash).not.toBe(result.token);
    expect(stored.delete_hash).toHaveLength(64);
    expect(stored.content_type).toBe('application/pdf');
    expect(stored.expires_at - stored.created_at).toBe(WEEK);
    expect(new Date(result.expiresAt).getTime()).toBe(stored.expires_at);
    expect((await saved()).id).not.toBe(result.id);
    const response = await followShortLink(result.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/pdf');
    expect(response.headers.get('Content-Disposition')).toMatch(/^inline; filename=/);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.has('Set-Cookie')).toBe(false);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf);
  });

  it('redirects only well-formed app short links without caching them', async () => {
    const { id, url } = await saved();
    for (const method of ['GET', 'HEAD']) {
      const response = await call(url, { method });
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe(`${app}/p/${id}`);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.text()).toBe('');
    }
    const unsupported = await call(url, { method: 'POST' });
    expect(unsupported.status).toBe(405);
    expect(unsupported.headers.get('Allow')).toBe('GET, HEAD');
    expect(unsupported.headers.get('Cache-Control')).toBe('no-store');
    expect((await call('/not-a-valid-upload-id')).status).toBe(404);
    expect((await call(`/${id}?ignored`)).status).toBe(404);
    expect((await call('/ZZZZZ')).status).toBe(404);
    expect((await call(`/${id}`)).headers.get('Location')).toBe(`${app}/p/${id}`);
  });

  it('serves a legacy PDF row created without a content type', async () => {
    const id = 'legacy'.padEnd(22, '_');
    const now = Date.now();
    await env.PDFS.put(`pdf/${id}`, pdf);
    await env.DB.prepare(`INSERT INTO files (id, object_key, filename, size, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'ready', ?, ?)`).bind(id, `pdf/${id}`, 'legacy.pdf', pdf.length, now, now + WEEK).run();
    expect((await row(id))!.content_type).toBeNull();
    const response = await call(`/p/${id}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/pdf');
    expect(response.headers.get('Content-Disposition')).toMatch(/^inline; filename="legacy\.pdf"/);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf);
  });

  it('continues to serve previously issued workers.dev compact links', async () => {
    const result = await saved();
    await env.DB.prepare('UPDATE files SET public_code = ? WHERE id = ?').bind('abcdefghij', result.id).run();
    const settings = { APP_ORIGIN: 'https://share.test', PDF_ORIGIN: 'https://files.test', LEGACY_PDF_ORIGIN: 'https://legacy-files.test', LOCAL_DEV: 'false' };
    expect((await call('https://legacy-files.test/abcdefghij', {}, settings)).status).toBe(200);
    expect((await call('https://files.test/abcdefghij', {}, settings)).status).toBe(404);
  });

  it('selects an inline type from the bytes even when the browser declares another type', async () => {
    const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7v8AAAAASUVORK5CYII='),
      character => character.charCodeAt(0));
    for (const [filename, type, body] of [
      ['report', 'application/pdf', pdf],
      ['pixel.png', 'image/png', png],
      ['résumé.txt', 'text/plain; charset=utf-8', new TextEncoder().encode('Résumé in UTF-8.\n')],
    ] as const) {
      const { id, url } = await saved(body, { 'X-File-Name': encodeURIComponent(filename), 'Content-Type': 'application/octet-stream' });
      expect((await row(id))!.content_type).toBe(type);
      const response = await followShortLink(url);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe(type);
      expect(response.headers.get('Content-Disposition')).toMatch(/^inline;/);
      expect(response.headers.get('Content-Disposition')).toContain(`filename*=UTF-8''${encodeURIComponent(filename)}`);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
    }
  });

  it('downloads unrecognized files and markup with a safe filename and the original bytes', async () => {
    const text = new TextEncoder();
    const zip = Uint8Array.of(0x50, 0x4b, 5, 6, ...new Uint8Array(18));
    const longName = `${'á'.repeat(125)}.zip`;
    for (const [name, filename, declaredType, body] of [
      [`folder/${longName}`, `${'á'.repeat(116)}.zip`, 'image/png', zip],
      ['document.pdf', 'document.pdf', 'application/pdf', text.encode('%PDF-1.7\ninvalid\n%%EOF')],
      ['outline.html', 'outline.html', 'text/plain', text.encode('<!doctype html><p>Example</p>')],
      ['picture.txt', 'picture.txt', 'image/png', text.encode('\ufeff  <svg xmlns="http://www.w3.org/2000/svg"/>')],
      ['incomplete.txt', 'incomplete.txt', 'text/plain', Uint8Array.of(0x61, 0xc3)],
      ['data.unknown', 'data.unknown', 'text/plain', text.encode('Example data')],
    ] as const) {
      const { url, id, token } = await saved(body, { 'X-File-Name': encodeURIComponent(name), 'Content-Type': declaredType });
      const response = await followShortLink(url);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
      const disposition = response.headers.get('Content-Disposition');
      expect(disposition).toMatch(/^attachment;/);
      expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent(filename)}`);
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
      const head = await followShortLink(url, { method: 'HEAD' });
      const partial = await followShortLink(url, { headers: { Range: 'bytes=0-0' } });
      expect(head.status).toBe(200);
      expect(partial.status).toBe(206);
      for (const result of [head, partial]) {
        expect(result.headers.get('Content-Type')).toBe('application/octet-stream');
        expect(result.headers.get('Content-Disposition')).toBe(disposition);
      }
      expect(new Uint8Array(await partial.arrayBuffer())).toEqual(body.slice(0, 1));
      expect((await call(`/api/files/${id}/delete`, { method: 'POST', body: JSON.stringify({ token }) })).status).toBe(200);
      expect((await followShortLink(url)).status).toBe(410);
    }
  });

  it('accepts raw uploads without a browser-provided filename or type', async () => {
    const body = Uint8Array.of(0, 255, 42);
    const uploaded = await call('/api/uploads', { method: 'POST', body, headers: { 'CF-Connecting-IP': `192.0.2.${++ip}` } });
    expect(uploaded.status).toBe(201);
    const { url } = await uploaded.json<{ url: string }>();
    const response = await followShortLink(url);
    expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(response.headers.get('Content-Disposition')).toMatch(/^attachment; filename="file"/);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(body);
  });

  it('implements HEAD and byte range requests, including suffixes, open ends, and errors', async () => {
    const { url } = await saved();
    for (const [header, start, length] of [['bytes=0-4', 0, 5], ['bytes=-8', pdf.length - 8, 8], ['bytes=5-', 5, pdf.length - 5], ['bytes=0-999999', 0, pdf.length]] as const) {
      const response = await followShortLink(url, { headers: { Range: header } });
      expect(response.status).toBe(206);
      expect(response.headers.get('Content-Length')).toBe(String(length));
      expect(response.headers.get('Content-Range')).toBe(`bytes ${start}-${start + length - 1}/${pdf.length}`);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(pdf.slice(start, start + length));
    }
    for (const header of ['bytes=9999999-', 'bytes=-0', 'bytes=8-2', 'bytes=0-1,4-5', 'garbage']) {
      const response = await followShortLink(url, { headers: { Range: header } });
      expect(response.status).toBe(416);
      expect(response.headers.get('Content-Range')).toBe(`bytes */${pdf.length}`);
      expect(await response.text()).toBe('');
    }
    const head = await followShortLink(url, { method: 'HEAD', headers: { Range: 'bytes=0-4' } });
    expect(head.status).toBe(200);
    expect(head.headers.get('Content-Length')).toBe(String(pdf.length));
    expect(await head.text()).toBe('');
    const ifRange = await followShortLink(url, { headers: { Range: 'bytes=0-4', 'If-Range': '"unknown"' } });
    expect(ifRange.status).toBe(200);
    await ifRange.arrayBuffer();
  });

  it('rejects empty and oversized files', async () => {
    expect((await upload({}, new Uint8Array())).status).toBe(400);
    expect((await upload({}, pdf, { 'Content-Length': String(MAX_BYTES + 1) })).status).toBe(413);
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
    expect((await followShortLink(url)).status).toBe(404);
  });

  it('reports missing storage as unavailable', async () => {
    const { id, url } = await saved();
    await env.PDFS.delete(`pdf/${id}`);
    expect((await followShortLink(url)).status).toBe(503);
    const head = await followShortLink(url, { method: 'HEAD' });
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
    const before = await followShortLink(url);
    expect(before.status).toBe(200); await before.arrayBuffer();
    expect((await row(id))!.expires_at).toBe(expires);
    clock.mockReturnValue(expires);
    for (const init of [{}, { method: 'HEAD' }, { headers: { Range: 'bytes=0-4' } }]) expect((await followShortLink(url, init)).status).toBe(410);
  });

  it('requires a correct token and POST; GET and previews never delete', async () => {
    const { id, token, url } = await saved();
    expect((await call(`/api/files/${id}/delete`)).status).toBe(404);
    expect((await call(`/api/files/${id}/delete`, { method: 'POST', body: JSON.stringify({ token: 'x'.repeat(43) }) })).status).toBe(403);
    expect((await row(id))!.status).toBe('ready');
    const response = await call(`/api/files/${id}/delete`, { method: 'POST', body: JSON.stringify({ token }) });
    expect(response.status).toBe(200);
    expect((await followShortLink(url)).status).toBe(410);
    expect(await env.PDFS.head(`pdf/${id}`)).toBeNull();
  });

  it('confirms object removal across failures, retries and purged history', async () => {
    const { id, token } = await saved();
    const remove = (value = token, bucket = env.PDFS) => call(`/api/files/${id}/delete`, {
      method: 'POST', headers: { 'X-Confirm-Storage': '1' }, body: JSON.stringify({ token: value })
    }, { PDFS: bucket });
    expect((await remove('x'.repeat(43))).status).toBe(403);
    const broken = { delete: async () => { throw new Error('down'); } } as unknown as R2Bucket;
    const pending = await remove(token, broken);
    expect(pending.status).toBe(202);
    expect(await pending.json()).toMatchObject({ storage: 'pending' });
    expect(await env.PDFS.head(`pdf/${id}`)).not.toBeNull();
    expect(await (await remove()).json()).toMatchObject({ storage: 'removed' });
    expect(await env.PDFS.head(`pdf/${id}`)).toBeNull();
    expect(await (await remove()).json()).toMatchObject({ storage: 'removed' });
    await env.DB.prepare('DELETE FROM files WHERE id = ?').bind(id).run();
    expect(await (await remove()).json()).toMatchObject({ storage: 'removed' });
  });

  it('marks inaccessible before failed deletion and retries storage cleanup', async () => {
    const { id, token, url } = await saved();
    const broken = { delete: async () => { throw new Error('down'); } } as unknown as R2Bucket;
    expect((await call(`/api/files/${id}/delete`, { method: 'POST', body: JSON.stringify({ token }) }, { PDFS: broken })).status).toBe(200);
    expect((await followShortLink(url)).status).toBe(410);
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
    expect((await followShortLink(url)).status).toBe(410);
    await cleanup(env, expires + HOUR + WEEK);
    expect(await row(id)).toBeNull();
    expect((await followShortLink(url)).status).toBe(404);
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

  it('keeps the file origin isolated from the upload website', async () => {
    const production = { APP_ORIGIN: 'https://share.test', PDF_ORIGIN: 'https://pdf.test', LOCAL_DEV: 'false' };
    for (const path of ['/', '/api/config', '/delete', '/index.html', '/missing']) expect((await call(`https://pdf.test${path}`, {}, production)).status).toBe(404);
    expect((await call('https://share.test/p/aaaaaaaaaaaaaaaaaaaaaa', {}, production)).status).toBe(404);
    const response = await call('https://pdf.test/p/aaaaaaaaaaaaaaaaaaaaaa', { method: 'HEAD' }, production);
    expect(response.status).toBe(404); expect(await response.text()).toBe('');
    const { id } = await saved(new TextEncoder().encode('Separate origin.'), { 'X-File-Name': 'note.txt' });
    expect((await call(`https://share.test/p/${id}`, {}, production)).status).toBe(404);
    const file = await call(`https://pdf.test/p/${id}`, {}, production);
    expect(file.status).toBe(200);
    expect(file.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(file.headers.has('Access-Control-Allow-Origin')).toBe(false);
    expect(await file.text()).toBe('Separate origin.');
  });
});
