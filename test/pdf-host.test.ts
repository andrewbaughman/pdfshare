import { describe, it, expect, vi } from 'vitest';
import { createExecutionContext } from 'cloudflare:test';
import host from '../src/pdf-host';

const origin = 'https://pdfshare-files.example.workers.dev';
describe('File hostname forwarder', () => {
  it('forwards current file links', async () => {
    const fetch = vi.fn(async () => new Response('file'));
    const request = new Request(`${origin}/p/abcdefghijklmnopqrstuv`);
    const response = await host.fetch(request, { APP: { fetch } as unknown as Fetcher, PDF_ORIGIN: origin }, createExecutionContext());
    expect(fetch).toHaveBeenCalledWith(request);
    expect(response.status).toBe(200);
  });
  it('continues to forward compact and /p links from the legacy hostname', async () => {
    const fetch = vi.fn(async () => new Response('file'));
    const env = { APP: { fetch } as unknown as Fetcher, PDF_ORIGIN: 'https://files.example', LEGACY_PDF_ORIGIN: origin };
    for (const path of ['/AB123', '/abcdefghij', '/p/abcdefghijklmnopqrstuv']) {
      expect((await host.fetch(new Request(`${origin}${path}`), env, createExecutionContext())).status).toBe(200);
    }
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('forwards file requests unchanged and preserves streaming response headers', async () => {
    const fetch = vi.fn(async (request: Request) => new Response('hello', { status: 206,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Range': 'bytes 0-4/100', 'Cache-Control': 'private, no-store' } }));
    const request = new Request(`${origin}/p/abcdefghijklmnopqrstuv`, { headers: { Range: 'bytes=0-4' } });
    const response = await host.fetch(request, { APP: { fetch } as unknown as Fetcher, PDF_ORIGIN: origin }, createExecutionContext());
    expect(fetch).toHaveBeenCalledWith(request);
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 0-4/100');
    expect(await response.text()).toBe('hello');
  });
  it('never exposes the app, APIs, or a different origin through the forwarder', async () => {
    const fetch = vi.fn();
    for (const url of [origin, `${origin}/AB123`, `${origin}/api/config`, `${origin}/delete`, `${origin}/p/short`, 'https://other.test/p/abcdefghijklmnopqrstuv']) {
      const response = await host.fetch(new Request(url), { APP: { fetch } as unknown as Fetcher, PDF_ORIGIN: origin }, createExecutionContext());
      expect(response.status).toBe(404);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
