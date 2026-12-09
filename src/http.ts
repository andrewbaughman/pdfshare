export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

// Read at most limit bytes even for chunked requests or forged Content-Length.
export async function readLimited(request: Request, limit: number): Promise<Uint8Array> {
  const declared = request.headers.get('Content-Length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    throw new HttpError(413, 'The uploaded file is too large.');
  }
  if (!request.body) throw new HttpError(400, 'A request body is required.');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > limit) {
        await reader.cancel();
        throw new HttpError(413, 'The uploaded file is too large.');
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function randomToken(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomShareCode(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = '';
  while (code.length < 5) {
    for (const byte of crypto.getRandomValues(new Uint8Array(8))) {
      // 252 is the largest multiple of 36 below 256; discard the rest to avoid bias.
      if (byte < 252) code += alphabet[byte % 36];
      if (code.length === 5) break;
    }
  }
  return code;
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function safeFilename(encoded: string | null): string | null {
  let name = '';
  try { if (encoded) name = decodeURIComponent(encoded); } catch { /* use default */ }
  name = name.split(/[\\/]/).pop()!.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (!name || name === '.' || name === '..') return null;
  const limit = 120;
  const characters = Array.from(name);
  if (characters.length <= limit) return name;
  const dot = characters.lastIndexOf('.');
  const extensionLength = characters.length - dot;
  if (dot > 0 && extensionLength < limit) {
    return characters.slice(0, limit - extensionLength).join('') + characters.slice(dot).join('');
  }
  return characters.slice(0, limit).join('');
}

export function disposition(name: string, mode: 'inline' | 'attachment'): string {
  const fallback = name.replace(/[^a-zA-Z0-9 ._-]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${mode}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
