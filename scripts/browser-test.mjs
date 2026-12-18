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
  const failurePage = await browser.newPage();
  await failurePage.addInitScript(() => { Storage.prototype.setItem = () => { throw new Error('storage unavailable'); }; });
  await openUploadPage(failurePage);
  await failurePage.locator('#file').setInputFiles({ name: 'storage.txt', mimeType: 'text/plain', buffer: Buffer.from('storage test') });
  await failurePage.locator('#upload-button').click();
  await failurePage.waitForSelector('#result-panel:not([hidden])');
  assert.match(await failurePage.locator('#message').textContent(), /Copy both links/);
  const failureDeleteUrl = await failurePage.locator('#delete-url').inputValue();
  await failurePage.goto(failureDeleteUrl);
  await failurePage.locator('#delete-button').click();
  await failurePage.waitForFunction(() => document.getElementById('delete-button').textContent === 'File deleted');
  await failurePage.close();
  const cancelPage = await browser.newPage();
  let releaseUpload;
  const uploadGate = new Promise(resolve => { releaseUpload = resolve; });
  await cancelPage.route('**/api/uploads', async route => { await uploadGate; await route.abort().catch(() => {}); });
  await openUploadPage(cancelPage);
  await cancelPage.locator('#file').setInputFiles({ name: 'cancel.txt', mimeType: 'text/plain', buffer: Buffer.from('cancel test') });
  await cancelPage.locator('#upload-button').click();
  await cancelPage.locator('#cancel-upload').click();
  await cancelPage.waitForFunction(() => document.getElementById('message').textContent.includes('Upload cancelled'));
  assert.equal(await cancelPage.locator('#upload-button').isEnabled(), true);
  releaseUpload();
  await cancelPage.close();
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
  assert.equal(await page.locator('#delete-url').isVisible(), true);
  await page.locator('#copy-delete').click();
  await page.waitForFunction(() => document.getElementById('copy-delete').textContent === 'Copied!');
  assert.equal(await page.locator('#saved-list > li').count(), 1);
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
  await page.reload();
  assert.equal(await page.locator('#saved-list .saved-name').first().textContent(), 'browser-test.pdf');
  assert.equal(await page.getByRole('button', { name: 'Copy link for browser-test.pdf' }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Share link for browser-test.pdf' }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Delete file browser-test.pdf' }).isVisible(), true);
  assert.equal(await page.locator('#saved-list canvas').isVisible(), false);
  await page.locator('#saved-list summary').first().click();
  assert.equal(await page.locator('#saved-list input').nth(0).inputValue(), url);
  assert.equal(await page.locator('#saved-list input').nth(1).inputValue(), deleteUrl);
  await page.waitForFunction(() => document.querySelector('#saved-list canvas')?.width === 160);
  assert.equal(await page.locator('#saved-list canvas').isVisible(), true);
  assert.equal(await page.locator('#saved-list button', { hasText: 'Copy link' }).isVisible(), true);
  assert.equal(await page.locator('#saved-list button', { hasText: 'Share link' }).isVisible(), true);
  page.once('dialog', dialog => dialog.dismiss());
  await page.locator('#clear-saved').click();
  assert.equal(await page.locator('#saved-list > li').count(), 1);
  assert.equal(await page.locator('#saved-list a', { hasText: 'View file' }).getAttribute('href'), url);
  await page.evaluate(() => { const items = JSON.parse(localStorage.getItem('quickshare-saved-links-v1')); items[0].expiresAt = '2000-01-01T00:00:00Z'; localStorage.setItem('quickshare-saved-links-v1', JSON.stringify(items)); });
  await page.reload();
  assert.match(await page.locator('#saved-list > li').innerText(), /Expired/);
  await page.route('**/api/files/*/delete', route => route.fulfill({ status: 503, json: { error: 'Unavailable' } }));
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Delete file browser-test.pdf' }).click();
  await page.waitForFunction(() => document.getElementById('message').textContent.includes('Could not complete deletion'));
  assert.equal(await page.locator('#saved-list > li').count(), 1);
  assert.equal((await fetch(url)).status, 200);
  await page.unroute('**/api/files/*/delete');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Delete file browser-test.pdf' }).click();
  await page.waitForFunction(() => document.getElementById('saved-empty').hidden === false);
  assert.equal(await page.locator('#saved-empty').isVisible(), true);
  assert.equal((await fetch(url)).status, 410, 'Deleting saved link must revoke the file');
  await page.goto(deleteUrl);
  await page.waitForFunction(() => !location.hash);
  assert.equal((await fetch(url, { method: 'HEAD' })).status, 410);
  await page.locator('#delete-button').click();
  await page.waitForFunction(() => document.getElementById('delete-button').textContent === 'File deleted');
  assert.equal((await fetch(url)).status, 410);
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

  let deleteAttempts = 0;
  await page.route('**/api/files/*/delete', route => {
    deleteAttempts++;
    return deleteAttempts === 1 ? route.fulfill({ status: 503, json: { error: 'Unavailable' } }) : route.continue();
  });
  const beforeBulk = await page.locator('#saved-list > li').count();
  assert.ok(beforeBulk > 1);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#clear-saved').click();
  await page.waitForFunction(() => document.getElementById('message').textContent.includes('Could not complete deletion for 1 file'));
  assert.equal(await page.locator('#saved-list > li').count(), 1, 'Bulk deletion must retain only the failed entry');
  await page.unroute('**/api/files/*/delete');

  const desktopUpload = await page.locator('main > .card').boundingBox();
  const desktopSaved = await page.locator('.saved-section').boundingBox();
  const desktopIntro = await page.locator('.intro').boundingBox();
  assert.ok(desktopUpload && desktopSaved && desktopSaved.x >= desktopUpload.x + desktopUpload.width, 'Saved links should be to the right of the upload card');
  assert.ok(desktopIntro && desktopUpload && desktopIntro.y + desktopIntro.height <= desktopUpload.y && desktopIntro.width > desktopUpload.width, 'Explanation should span the top row');
  assert.ok(desktopUpload && desktopSaved && Math.abs(desktopUpload.y - desktopSaved.y) < 2, 'Upload and saved links should share the top row on wide screens');
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileUpload = await page.locator('main > .card').boundingBox();
  const mobileSaved = await page.locator('.saved-section').boundingBox();
  assert.ok(mobileUpload && mobileSaved && mobileSaved.y >= mobileUpload.y + mobileUpload.height, 'Saved links should follow the upload card on mobile');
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
