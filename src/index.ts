import { cleanup } from './cleanup';
import { deleteFile } from './deletion';
import { deliver } from './delivery';
import { HttpError, json } from './http';
import { ID_PATTERN, PUBLIC_CODE_PATTERN, localMode, MAX_BYTES, type Env } from './types';
import { upload } from './upload';

function websiteHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  return new Response(response.body, { status: response.status, headers });
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const appOrigin = new URL(env.APP_ORIGIN).origin;
  const fileOrigin = new URL(env.PDF_ORIGIN).origin;
  const legacyFileOrigin = env.LEGACY_PDF_ORIGIN && new URL(env.LEGACY_PDF_ORIGIN).origin;
  if (env.LEGACY_APP_ORIGIN && url.origin === new URL(env.LEGACY_APP_ORIGIN).origin &&
      ['GET', 'HEAD'].includes(request.method) && ['/', '/delete', '/delete.html'].includes(url.pathname)) {
    return Response.redirect(new URL(url.pathname + url.search, appOrigin).href, 302);
  }
  if (!localMode(env) && (appOrigin === fileOrigin || !appOrigin.startsWith('https:') || !fileOrigin.startsWith('https:'))) {
    throw new HttpError(503, 'The service is not configured.');
  }
  const fileRoute = /^\/p\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
  if ((url.origin === fileOrigin || url.origin === legacyFileOrigin) && fileRoute && ID_PATTERN.test(fileRoute[1])) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
    return deliver(request, env, fileRoute[1]);
  }
  const shortRoute = /^\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
  // Compact links were issued on the former workers.dev file host. Keep them
  // alive until their normal deletion or expiry, but never issue new ones.
  if (url.origin === legacyFileOrigin && shortRoute && PUBLIC_CODE_PATTERN.test(shortRoute[1])) {
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
    return deliver(request, env, shortRoute[1], true);
  }
  // The file hostname has no website fallback, APIs, cookies, or CORS headers.
  if (url.origin !== appOrigin || url.pathname.startsWith('/p/')) throw new HttpError(404, 'Not found.');
  if (!url.search && shortRoute && (ID_PATTERN.test(shortRoute[1]) || /^[A-Z0-9]{5}$/.test(shortRoute[1]))) {
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } });
    }
    const id = ID_PATTERN.test(shortRoute[1]) ? shortRoute[1] :
      (await env.DB.prepare('SELECT id FROM files WHERE public_code = ?').bind(shortRoute[1]).first<{ id: string }>())?.id;
    if (!id) throw new HttpError(404, 'File not found.');
    return new Response(null, {
      status: 302,
      headers: { Location: `${fileOrigin}/p/${id}`, 'Cache-Control': 'no-store' },
    });
  }
  if (url.pathname.startsWith('/api/')) {
    if (request.method === 'POST' && request.headers.get('Origin') !== appOrigin) {
      throw new HttpError(403, 'Upload and deletion requests must come from this website.');
    }
    if (url.pathname === '/api/config' && request.method === 'GET') {
      return json({ siteKey: env.TURNSTILE_SITE_KEY, local: localMode(env), maxBytes: MAX_BYTES,
        uploadsEnabled: env.UPLOADS_ENABLED === 'true', abuseEmail: env.ABUSE_EMAIL,
        supportUrl: env.SUPPORT_URL || '', feedbackEmail: env.FEEDBACK_EMAIL || '' });
    }
    if (url.pathname === '/api/ios/verification' && request.method === 'GET') {
      if (env.UPLOADS_ENABLED !== 'true') throw new HttpError(503, 'Uploads are temporarily paused.');
      const key = env.TURNSTILE_IOS_SITE_KEY;
      if (!key || !/^[A-Za-z0-9_-]+$/.test(key) || !env.TURNSTILE_IOS_SECRET_KEY) {
        throw new HttpError(503, 'iOS verification is unavailable.');
      }
      // The app installs these callbacks before the hosted document loads.
      return websiteHeaders(new Response(`<!doctype html><html lang="en"><head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>Quickshare verification</title>
        <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" defer></script>
        </head><body><div class="cf-turnstile" data-sitekey="${key}" data-action="upload"
        data-callback="uploadVerified" data-error-callback="verificationFailed"
        data-expired-callback="verificationFailed"></div></body></html>`, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      }));
    }
    if (url.pathname === '/api/uploads' && request.method === 'POST') return upload(request, env);
    if (url.pathname === '/api/ios/uploads' && request.method === 'POST') return upload(request, env, 'ios');
    const deletion = /^\/api\/files\/([A-Za-z0-9_-]+)\/delete$/.exec(url.pathname);
    if (deletion && ID_PATTERN.test(deletion[1]) && request.method === 'POST') return deleteFile(request, env, deletion[1]);
    throw new HttpError(404, 'Not found.');
  }
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  const path = url.pathname === '/' ? '/index.html' : ['/delete', '/privacy', '/support'].includes(url.pathname)
    ? url.pathname + '.html' : url.pathname;
  const assets = new Set(['/index.html', '/delete.html', '/privacy.html', '/support.html', '/app.js', '/styles.css', '/favicon.svg', '/native-verification.html', '/native-verification.js']);
  if (!assets.has(path)) throw new HttpError(404, 'Not found.');
  const assetUrl = new URL(path, url);
  return websiteHeaders(await env.ASSETS.fetch(new Request(assetUrl, request)));
}

export default {
  async fetch(request, env): Promise<Response> {
    let response: Response;
    try { response = await route(request, env); }
    catch (error) {
      if (error instanceof HttpError) response = json({ error: error.message }, error.status);
      else {
        console.error('request_failed'); // Do not log URLs, tokens, filenames, or file contents.
        response = json({ error: 'The service is temporarily unavailable. Please try again.' }, 503);
      }
    }
    if (request.method === 'HEAD') return new Response(null, { status: response.status, headers: response.headers });
    return response;
  },
  async scheduled(_controller, env): Promise<void> { await cleanup(env); },
} satisfies ExportedHandler<Env>;
