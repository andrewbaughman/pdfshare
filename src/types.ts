export interface Env {
  DB: D1Database;
  PDFS: R2Bucket;
  ASSETS: Fetcher;
  UPLOAD_LIMITER: RateLimit;
  APP_ORIGIN: string;
  LEGACY_APP_ORIGIN?: string;
  PDF_ORIGIN: string;
  LEGACY_PDF_ORIGIN?: string;
  TURNSTILE_SITE_KEY: string;
  TURNSTILE_SECRET_KEY?: string;
  TURNSTILE_IOS_SITE_KEY?: string;
  TURNSTILE_IOS_SECRET_KEY?: string;
  ABUSE_EMAIL: string;
  SUPPORT_URL: string;
  FEEDBACK_EMAIL: string;
  STORAGE_BUDGET_BYTES: string;
  UPLOADS_ENABLED: string;
  LOCAL_DEV?: string;
}

export interface FileRow {
  id: string;
  public_code: string | null;
  content_type: string | null;
  object_key: string | null;
  filename: string | null;
  size: number;
  delete_hash: string | null;
  status: 'pending' | 'ready' | 'deleted';
  created_at: number;
  expires_at: number;
  deleted_at: number | null;
  object_deleted_at: number | null;
}

export const MAX_BYTES = 25 * 1024 * 1024;
export const WEEK = 7 * 24 * 60 * 60 * 1000;
export const PUBLIC_CODE_PATTERN = /^(?:[A-Za-z0-9_-]{4}|[A-Z0-9]{5}|[A-Za-z0-9_-]{6}|[A-Za-z0-9_-]{10})$/;
export const HOUR = 60 * 60 * 1000;
export const ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export function localMode(env: Env): boolean {
  const app = new URL(env.APP_ORIGIN);
  return env.LOCAL_DEV === 'true' && app.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(app.hostname);
}
