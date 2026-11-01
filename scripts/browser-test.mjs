import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { PDFDocument } from 'pdf-lib';
import jsQR from 'jsqr';

const origin = 'http://localhost:8791';
const persist = await mkdtemp(join(tmpdir(), 'pdfshare-browser-'));
const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
let server;
let browser;
let logs = '';
try {
  const migration = spawnSync(process.execPath, [cli, 'd1', 'migrations', 'apply', 'DB', '--env', 'local', '--local', '--persist-to', persist], { stdio: 'pipe', encoding: 'utf8' });
  assert.equal(migration.status, 0, migration.stderr || migration.stdout);
  server = spawn(process.execPath, [cli, 'dev', '--env', 'local', '--port', '8791', '--test-scheduled', '--persist-to', persist,
    '--var', `APP_ORIGIN:${origin}`, '--var', `PDF_ORIGIN:${origin}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', data => { logs += data; });
  server.stderr.on('data', data => { logs += data; });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${origin}/api/config`)).ok) { ready = true; break; } } catch {}
    if (server.exitCode !== null) throw new Error(logs);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.ok(ready, `Server did not start: ${logs}`);
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 400]).drawText('PDFshare browser smoke test');
  const bytes = Buffer.from(await pdf.save());
  await page.goto(origin);
  await page.waitForSelector('#file');
  await page.locator('#file').setInputFiles({ name: 'browser-test.pdf', mimeType: 'application/pdf', buffer: bytes });
  await page.waitForFunction(() => !document.getElementById('upload-button').disabled);
  await page.locator('#upload-button').click();
  await page.waitForSelector('#result-panel:not([hidden])');
  const url = await page.locator('#share-url').inputValue();
  const deleteUrl = await page.locator('#delete-url').inputValue();
  assert.match(url, /\/p\/[A-Za-z0-9_-]{22}$/);
  await page.waitForFunction(() => document.getElementById('download-qr').hasAttribute('href'));
  const image = await page.locator('#qr').evaluate(canvas => {
    const ctx = canvas.getContext('2d');
    return { data: [...ctx.getImageData(0, 0, canvas.width, canvas.height).data], width: canvas.width, height: canvas.height };
  });
  assert.equal(jsQR(new Uint8ClampedArray(image.data), image.width, image.height)?.data, url, 'QR must encode the public URL');
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#download-qr').click();
  const download = await downloadEvent;
  assert.equal(download.suggestedFilename(), 'pdfshare-qr.png');
  assert.equal(await download.failure(), null);
  const response = await fetch(url);
  assert.equal(response.headers.get('Content-Type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200);
  const range = await fetch(url, { headers: { Range: 'bytes=0-4' } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), '%PDF-');
  const viewer = await browser.newPage();
  const opened = await viewer.goto(url);
  assert.equal(opened.status(), 200);
  assert.equal(opened.headers()['content-type'], 'application/pdf');
  await viewer.close();
  await page.goto(deleteUrl);
  await page.waitForFunction(() => !location.hash);
  assert.equal((await fetch(url, { method: 'HEAD' })).status, 200, 'Opening delete page must not delete');
  await page.locator('#delete-button').click();
  await page.waitForFunction(() => document.getElementById('delete-button').textContent === 'PDF deleted');
  assert.equal((await fetch(url)).status, 410);
  const cron = await fetch(`${origin}/__scheduled?cron=0+*+*+*+*`);
  assert.equal(cron.status, 200);
  // Exercise a dropped file too: a drag/drop selection must not be blocked by
  // native file-input validation when its FileList is empty.
  await page.goto(origin);
  await page.waitForFunction(() => document.getElementById('abuse-link').getAttribute('href'));
  await page.locator('#dropzone').evaluate((zone, data) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(data)], 'dropped.pdf', { type: 'application/pdf' }));
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  }, [...bytes]);
  await page.locator('#upload-button').click();
  await page.waitForSelector('#result-panel:not([hidden])');
  assert.match(await page.locator('#share-url').inputValue(), /\/p\/[A-Za-z0-9_-]{22}$/);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile layout must not overflow horizontally');
  assert.deepEqual(errors, [], 'Browser should have no uncaught errors');
  console.log('PASS: browser upload, QR decoding/download, PDF viewer, HEAD/ranges, explicit deletion, Cron, drag/drop, and mobile layout.');
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await new Promise(resolve => { server.once('exit', resolve); setTimeout(() => { server.kill('SIGKILL'); resolve(); }, 4000).unref(); });
  }
  await rm(persist, { recursive: true, force: true });
}
