import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

async function openUploadPage(page) {
  await page.goto(origin);
  await page.waitForFunction(() => document.getElementById('abuse-link').hasAttribute('href'));
}

async function shareSelectedFile(page) {
  await page.locator('#upload-button').click();
  await page.waitForSelector('#result-panel:not([hidden])');
  const url = await page.locator('#share-url').inputValue();
  assert.match(url, /\/[A-Z0-9]{5}$/);
  return url;
}

async function shareFile(page, name, mimeType, buffer) {
  await openUploadPage(page);
  await page.locator('#file').setInputFiles({ name, mimeType, buffer });
  return shareSelectedFile(page);
}

function createWav() {
  const sampleRate = 8000;
  const sampleBytes = 2;
  const dataLength = 2 * sampleRate * sampleBytes;
  const wav = Buffer.alloc(44 + dataLength);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // One channel
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * sampleBytes, 28);
  wav.writeUInt16LE(sampleBytes, 32);
  wav.writeUInt16LE(8 * sampleBytes, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataLength, 40);
  return wav;
}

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
  const verificationPage = await browser.newPage();
  await verificationPage.route('**/api/config', route => route.fulfill({ json: { siteKey: 'test', local: false, maxBytes: 26214400, uploadsEnabled: true, abuseEmail: '' } }));
  await verificationPage.route('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', route => route.fulfill({ contentType: 'application/javascript', body: 'window.turnstile = { render: (element, options) => { window.testVerification = options; element.textContent = "Verification"; return "widget"; }, reset: () => {} };' }));
  await verificationPage.goto(origin);
  await verificationPage.waitForFunction(() => window.turnstile);
  assert.equal(await verificationPage.locator('#turnstile').isVisible(), false);
  await verificationPage.locator('#file').setInputFiles({ name: 'test.txt', mimeType: 'text/plain', buffer: Buffer.from('test') });
  await verificationPage.waitForFunction(() => window.testVerification);
  assert.equal(await verificationPage.locator('#turnstile').isVisible(), true);
  assert.match(await verificationPage.locator('#upload-hint').textContent(), /verification below/);
  assert.equal(await verificationPage.locator('#upload-button').isDisabled(), true);
  await verificationPage.evaluate(() => window.testVerification.callback('verified'));
  assert.equal(await verificationPage.locator('#upload-button').isEnabled(), true);
  await verificationPage.evaluate(() => window.testVerification['expired-callback']());
  assert.equal(await verificationPage.locator('#upload-button').isDisabled(), true);
  await verificationPage.locator('#file').setInputFiles([]);
  assert.equal(await verificationPage.locator('#turnstile').isVisible(), false);
  await verificationPage.close();
  const page = await browser.newPage();
  await page.context().grantPermissions(['clipboard-write'], { origin });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const pdf = await PDFDocument.create();
  pdf.addPage([400, 400]).drawText('PDFshare browser smoke test');
  const bytes = Buffer.from(await pdf.save());
  const url = await shareFile(page, 'browser-test.pdf', 'application/pdf', bytes);
  const deleteUrl = await page.locator('#delete-url').inputValue();
  assert.match(url, /\/[A-Z0-9]{5}$/);
  assert.notEqual(await page.evaluate(() => document.activeElement?.id), 'share-url');
  assert.equal(await page.title(), 'Quickshare — Share a file');
  await page.locator('#copy-link').click();
  await page.waitForFunction(() => document.getElementById('copy-link').textContent === 'Copied!');
  assert.equal(await page.locator('#open-file').getAttribute('href'), url);
  assert.equal(await page.locator('#remember-share').isChecked(), false);
  await page.locator('#remember-share').check();
  assert.equal(await page.locator('#recent-list a').getAttribute('href'), url);
  await page.locator('#copy-delete').click();
  await page.waitForFunction(() => document.getElementById('copy-delete').textContent === 'Copied!');
  await page.waitForFunction(() => document.getElementById('download-qr').hasAttribute('href'));
  const image = await page.locator('#qr').evaluate(canvas => {
    const ctx = canvas.getContext('2d');
    return { data: [...ctx.getImageData(0, 0, canvas.width, canvas.height).data], width: canvas.width, height: canvas.height };
  });
  assert.equal(jsQR(new Uint8ClampedArray(image.data), image.width, image.height)?.data, url, 'QR must encode the public URL');
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#download-qr').click();
  const download = await downloadEvent;
  assert.equal(download.suggestedFilename(), 'quickshare-qr.png');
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
  await page.goto(deleteUrl);
  await page.waitForFunction(() => !location.hash);
  assert.equal((await fetch(url, { method: 'HEAD' })).status, 200, 'Opening delete page must not delete');
  await page.locator('#delete-button').click();
  await page.waitForFunction(() => document.getElementById('delete-button').textContent === 'File deleted');
  assert.equal((await fetch(url)).status, 410);
  const unavailable = await fetch(url, { headers: { Accept: 'text/html' } });
  assert.equal(unavailable.status, 410);
  assert.match(await unavailable.text(), /Ask the sender for a new link/);
  await page.goto(origin);
  assert.equal(await page.locator('#recent-list a').getAttribute('href'), url);
  await page.locator('#clear-recent').click();
  assert.equal(await page.locator('#recent-shares').isHidden(), true);
  const cron = await fetch(`${origin}/__scheduled?cron=0+*+*+*+*`);
  assert.equal(cron.status, 200);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7v8AAAAASUVORK5CYII=', 'base64');
  const imageUrl = await shareFile(page, 'pixel.png', 'image/png', png);
  assert.equal((await viewer.goto(imageUrl)).headers()['content-type'], 'image/png');
  await viewer.waitForFunction(() => document.querySelector('img')?.naturalWidth === 1);

  const text = 'Résumé · こんにちは';
  const textUrl = await shareFile(page, 'notes.txt', 'text/plain', Buffer.from(text));
  assert.equal((await viewer.goto(textUrl)).headers()['content-type'], 'text/plain; charset=utf-8');
  assert.ok((await viewer.locator('body').textContent()).includes(text));

  const wav = createWav();
  const audioUrl = await shareFile(page, 'audio.wav', 'audio/wav', wav);
  assert.equal((await viewer.goto(audioUrl)).headers()['content-type'], 'audio/wav');
  await viewer.waitForFunction(() => document.querySelector('audio, video')?.readyState >= 1);
  await viewer.locator('audio, video').evaluate(media => { media.pause(); media.currentTime = 1.5; });
  await viewer.waitForFunction(() => {
    const media = document.querySelector('audio, video');
    return !media.seeking && Math.abs(media.currentTime - 1.5) < 0.1;
  });
  const audioRange = await fetch(audioUrl, { headers: { Range: 'bytes=44-99' } });
  assert.equal(audioRange.status, 206);
  assert.equal(audioRange.headers.get('Content-Range'), `bytes 44-99/${wav.length}`);
  assert.deepEqual(Buffer.from(await audioRange.arrayBuffer()), wav.subarray(44, 100));

  // Drop an empty ZIP archive. This exercises file selection without a FileList
  // and a real browser download with a UTF-8 filename.
  const zip = Buffer.from(`504b0506${'00'.repeat(18)}`, 'hex');
  const zipName = 'café.zip';
  await openUploadPage(page);
  await page.locator('#dropzone').evaluate((zone, data) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(data.bytes)], data.name, { type: 'application/zip' }));
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  }, { bytes: [...zip], name: zipName });
  const zipUrl = await shareSelectedFile(page);
  await viewer.goto('about:blank');
  const zippedFile = viewer.waitForEvent('download');
  await viewer.evaluate(url => { location.href = url; }, zipUrl);
  const zipDownload = await zippedFile;
  assert.equal(zipDownload.suggestedFilename(), zipName);
  assert.deepEqual(await readFile(await zipDownload.path()), zip);
  await viewer.close();

  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile layout must not overflow horizontally');
  assert.deepEqual(errors, [], 'Browser should have no uncaught errors');
  console.log('PASS: file picker and drag/drop, QR, inline PDF/image/text/audio, media seeking, ZIP download, HEAD/ranges, deletion, Cron, and mobile layout.');
} finally {
  await browser?.close();
  if (server && server.exitCode === null) {
    server.kill('SIGTERM');
    await new Promise(resolve => { server.once('exit', resolve); setTimeout(() => { server.kill('SIGKILL'); resolve(); }, 4000).unref(); });
  }
  await rm(persist, { recursive: true, force: true });
}
