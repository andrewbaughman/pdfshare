// workers.dev assigns one hostname per Worker. This small forwarding Worker
// provides a separate file origin without requiring a purchased custom domain.
// All storage, expiry checks, and range handling remain in the application.
export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== env.PDF_ORIGIN || url.pathname === '/delete' || !/^(?:\/p\/[A-Za-z0-9_-]{22}|\/(?:[A-Za-z0-9_-]{4}|[A-Z0-9]{5}|[A-Za-z0-9_-]{6}|[A-Za-z0-9_-]{10}))$/.test(url.pathname)) {
      return new Response('Not found.', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    return env.APP.fetch(request);
  },
} satisfies ExportedHandler<{ APP: Fetcher; PDF_ORIGIN: string }>;
