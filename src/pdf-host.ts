import { ID_PATTERN, PUBLIC_CODE_PATTERN } from './types';

// The forwarding Worker owns both the current custom file hostname and the
// former workers.dev hostname. Storage, expiry checks, and ranges stay in APP.
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const currentOrigin = new URL(env.PDF_ORIGIN).origin;
    const legacyOrigin = env.LEGACY_PDF_ORIGIN && new URL(env.LEGACY_PDF_ORIGIN).origin;
    const fileRoute = /^\/p\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    const compactRoute = /^\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    const currentFile = url.origin === currentOrigin && fileRoute && ID_PATTERN.test(fileRoute[1]);
    const legacyFile = url.origin === legacyOrigin && ((fileRoute && ID_PATTERN.test(fileRoute[1])) || (compactRoute && PUBLIC_CODE_PATTERN.test(compactRoute[1])));
    if (!currentFile && !legacyFile) {
      return new Response('Not found.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    return env.APP.fetch(request);
  },
} satisfies ExportedHandler<{ APP: Fetcher; PDF_ORIGIN: string; LEGACY_PDF_ORIGIN?: string }>;
