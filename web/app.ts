import QRCode from 'qrcode';

type Config = { siteKey: string; local: boolean; maxBytes: number; uploadsEnabled: boolean; abuseEmail: string; supportUrl: string; feedbackEmail: string };
type UploadResult = { url: string; deleteUrl: string; expiresAt: string };
type SavedLink = UploadResult & { name: string };
interface Turnstile {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  reset(id: string): void;
}
declare global { interface Window { turnstile?: Turnstile } }
const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const message = (text: string, error = false) => {
  el('message').textContent = text;
  el('message').classList.toggle('error', error);
};
const copyTimers = new WeakMap<HTMLButtonElement, number>();
async function copy(value: string, button: HTMLButtonElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    const label = button.dataset.copyLabel ||= button.textContent || 'Copy';
    const previous = copyTimers.get(button);
    if (previous) clearTimeout(previous);
    button.textContent = 'Copied!';
    copyTimers.set(button, window.setTimeout(() => { button.textContent = label; copyTimers.delete(button); }, 2000));
  }
  catch { message('Select the link and copy it manually.', true); }
}

async function deletionPage(): Promise<void> {
  const button = el<HTMLButtonElement>('delete-button');
  const match = /^#([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
  // Clear the fragment from the address bar/history after capturing it in memory.
  history.replaceState(null, '', location.pathname);
  if (!match) { button.disabled = true; message('Open the complete deletion link saved after upload.', true); return; }
  button.addEventListener('click', async () => {
    button.disabled = true;
    message('Deleting…');
    try {
      const response = await fetch(`/api/files/${match[1]}/delete`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: match[2] }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok && !(response.status === 410 && (result as { deleted?: boolean }).deleted === true)) throw new Error(result.error || 'Deletion failed. Please try again.');
      button.textContent = 'File deleted';
      message('The link and QR code no longer provide access.');
    } catch (error) { button.disabled = false; message((error as Error).message, true); }
  });
}

async function uploadPage(): Promise<void> {
  const storageKey = 'quickshare-saved-links-v1';
  let activeRequest: XMLHttpRequest | undefined;
  let deleting = false;
  const readSaved = (): SavedLink[] => {
    const data: unknown = JSON.parse(localStorage.getItem(storageKey) || '[]');
    if (!Array.isArray(data)) throw new Error('Invalid saved links');
    return data.filter((item): item is SavedLink => {
      if (!item || typeof item.name !== 'string' || typeof item.url !== 'string' || typeof item.deleteUrl !== 'string' || typeof item.expiresAt !== 'string' || !Number.isFinite(Date.parse(item.expiresAt))) return false;
      try { const publicUrl = new URL(item.url); const privateUrl = new URL(item.deleteUrl); return publicUrl.origin === location.origin && privateUrl.origin === location.origin && privateUrl.pathname === '/delete' && /^#[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/.test(privateUrl.hash); } catch { return false; }
    });
  };
  const saveEntries = (entries: SavedLink[]) => { localStorage.setItem(storageKey, JSON.stringify(entries)); renderSaved(entries); };
  const deleteSaved = async (entries: SavedLink[]) => {
    if (deleting || !window.confirm(`Delete ${entries.length === 1 ? 'this file' : `all ${entries.length} files`}? Links and QR codes will stop working. Downloaded copies cannot be removed.`)) return;
    deleting = true;
    document.querySelectorAll<HTMLButtonElement>('#saved-list button, #clear-saved').forEach(button => { button.disabled = true; });
    let failures = 0;
    for (const entry of entries) {
      try {
        const match = /^#([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(new URL(entry.deleteUrl).hash);
        if (!match) throw new Error('Invalid deletion link');
        const response = await fetch(`/api/files/${match[1]}/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Confirm-Storage': '1' }, body: JSON.stringify({ token: match[2] }) });
        const result = await response.json() as { deleted?: boolean; storage?: string };
        if (response.status !== 200 || result.deleted !== true || result.storage !== 'removed') throw new Error('Deletion not confirmed');
        saveEntries(readSaved().filter(item => item.deleteUrl !== entry.deleteUrl));
      } catch { failures++; }
    }
    deleting = false;
    try { renderSaved(readSaved()); } catch { /* Keep the existing display if storage is unavailable. */ }
    message(failures ? `Could not complete deletion for ${failures} ${failures === 1 ? 'file' : 'files'}. Saved links remain so you can retry.` : 'File deletion complete.', failures > 0);
  };
  const share = (url: string, button: HTMLButtonElement) => { if (typeof navigator.share !== 'function') { void copy(url, button); return; } void navigator.share({ url }).catch((error: unknown) => { if (!(error instanceof DOMException && error.name === 'AbortError')) message('Sharing failed. Copy the link instead.', true); }); };
  const renderSaved = (entries: SavedLink[]) => {
    const list = el('saved-list'); list.replaceChildren();
    el('saved-empty').hidden = entries.length > 0; el('clear-saved').hidden = entries.length === 0;
    for (const entry of entries) {
      const li = document.createElement('li'); const details = document.createElement('details'); details.className = 'saved-item';
      const summary = document.createElement('summary');
      const title = document.createElement('span'); title.className = 'saved-name'; title.textContent = entry.name;
      const expiry = document.createElement('span'); expiry.className = 'saved-expiry'; expiry.textContent = `${Date.parse(entry.expiresAt) <= Date.now() ? 'Expired' : 'Expires'} ${new Date(entry.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`; summary.append(title, expiry);
      const body = document.createElement('div'); body.className = 'saved-detail';
      const field = (labelText: string, value: string) => {
        const label = document.createElement('label'); label.textContent = labelText;
        const input = document.createElement('input'); input.readOnly = true; input.value = value; label.append(input); body.append(label);
        const button = document.createElement('button'); button.type = 'button'; button.className = 'secondary'; button.textContent = `Copy ${labelText.toLowerCase()}`; button.addEventListener('click', () => void copy(value, button)); body.append(button);
        const shareButton = document.createElement('button'); shareButton.type = 'button'; shareButton.className = 'secondary'; shareButton.textContent = `Share ${labelText.toLowerCase()}`; shareButton.addEventListener('click', () => share(value, shareButton)); body.append(shareButton);
      };
      field('Link', entry.url);
      const view = document.createElement('a'); view.className = 'secondary saved-view'; view.textContent = 'View file'; view.href = entry.url; view.target = '_blank'; view.rel = 'noopener noreferrer'; body.append(view);
      const canvas = document.createElement('canvas'); canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', `QR code for ${entry.name}`); body.append(canvas); void QRCode.toCanvas(canvas, entry.url, { width: 160, margin: 3 }).catch(() => message('Unable to create the QR code.', true));
      field('Deletion link', entry.deleteUrl);
      const description = document.createElement('p'); description.textContent = 'Anyone with this link can delete the file. Save it somewhere safe.'; body.append(description);
      details.append(summary, body);
      const actions = document.createElement('div'); actions.className = 'saved-actions';
      const quickCopy = document.createElement('button'); quickCopy.type = 'button'; quickCopy.className = 'secondary'; quickCopy.textContent = '⧉'; quickCopy.title = 'Copy link'; quickCopy.setAttribute('aria-label', `Copy link for ${entry.name}`); quickCopy.addEventListener('click', () => void copy(entry.url, quickCopy));
      const quickShare = document.createElement('button'); quickShare.type = 'button'; quickShare.className = 'secondary'; quickShare.textContent = '↗'; quickShare.title = 'Share link'; quickShare.setAttribute('aria-label', `Share link for ${entry.name}`); quickShare.addEventListener('click', () => share(entry.url, quickShare));
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'secondary'; remove.textContent = '🗑'; remove.title = 'Delete file'; remove.setAttribute('aria-label', `Delete file ${entry.name}`); remove.addEventListener('click', () => void deleteSaved([entry]));
      actions.append(quickCopy, quickShare, remove); li.append(details, actions); list.append(li);
    }
  };
  try { renderSaved(readSaved()); } catch { message('Saved links are unavailable in this browser.', true); }
  el('clear-saved').addEventListener('click', () => { try { void deleteSaved(readSaved()); } catch { message('Unable to read saved links.', true); } });
  el('cancel-upload').addEventListener('click', () => activeRequest?.abort());
  let config: Config;
  try {
    const response = await fetch('/api/config');
    if (!response.ok) throw new Error();
    config = await response.json() as Config;
  } catch { message('Unable to connect. Please reload the page.', true); return; }
  try {
    const url = new URL(config.supportUrl);
    if (url.protocol === 'https:' && !url.username && !url.password) {
      const support = el<HTMLAnchorElement>('support-link');
      support.href = url.href; support.hidden = false;
    }
  } catch { /* Leave the link hidden when not configured. */ }
  if (/^[^\s@?&#]+@[^\s@?&#]+\.[^\s@?&#]+$/.test(config.feedbackEmail)) {
    const feedback = el<HTMLAnchorElement>('feedback-link');
    feedback.href = `mailto:${config.feedbackEmail}?subject=Quickshare%20feedback`;
    feedback.hidden = false;
  }
  const abuse = el<HTMLAnchorElement>('abuse-link');
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.abuseEmail)) {
    abuse.href = `mailto:${config.abuseEmail}?subject=Quickshare%20abuse%20report`;
    abuse.hidden = false;
  }
  const input = el<HTMLInputElement>('file');
  const button = el<HTMLButtonElement>('upload-button');
  let selected: File | undefined;
  let token = '';
  let widget: string | undefined;
  let busy = false;
  const showVerification = () => {
    const container = el('turnstile');
    container.hidden = !selected || config.local || !config.uploadsEnabled;
    if (!container.hidden && widget === undefined && window.turnstile) {
      widget = window.turnstile.render(container, {
        sitekey: config.siteKey, action: 'upload',
        callback: (value: string) => { token = value; update(); },
        'expired-callback': () => { token = ''; update(); },
        'error-callback': () => { token = ''; update(); message('Verification failed. Please reload or try again.', true); },
      });
    }
  };
  const update = () => {
    button.disabled = busy || !config.uploadsEnabled || !selected || (!config.local && !token);
    el('upload-hint').textContent = busy ? 'Creating your sharing link…'
      : !config.uploadsEnabled ? 'Uploads are temporarily paused.'
      : !selected ? 'Choose a file to get started.'
      : !config.local && !token ? 'Complete the verification below to enable sharing.'
      : 'Ready to create your sharing link.';
  };
  update();
  if (!config.uploadsEnabled) message('Uploads are temporarily paused.', true);
  function select(file?: File) {
    selected = undefined;
    if (!file) { showVerification(); update(); return; }
    if (file.size > config.maxBytes || file.size === 0) {
      input.value = '';
      el('file-label').textContent = 'Drop your file here';
      el('file-detail').textContent = 'or browse files';
      message('Choose a non-empty file up to 25 MiB.', true); showVerification(); update(); return;
    }
    selected = file;
    el('file-label').textContent = file.name;
    el('file-detail').textContent = `${(file.size / 1024 / 1024).toFixed(2)} MiB · select another file to change`;
    message(''); showVerification(); update();
  }
  input.addEventListener('change', () => select(input.files?.[0]));
  const dropzone = el('dropzone');
  for (const event of ['dragenter', 'dragover']) dropzone.addEventListener(event, (e) => { e.preventDefault(); dropzone.classList.add('dragging'); });
  for (const event of ['dragleave', 'drop']) dropzone.addEventListener(event, (e) => { e.preventDefault(); dropzone.classList.remove('dragging'); });
  dropzone.addEventListener('drop', (e) => { if (!busy) select((e as DragEvent).dataTransfer?.files[0]); });
  if (!config.local && config.uploadsEnabled) {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = showVerification;
    script.onerror = () => message('Verification could not load. Please reload the page.', true);
    document.head.append(script);
  }
  el('upload-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (button.disabled || !selected) return;
    busy = true; update(); input.disabled = true; message('');
    el('progress-wrap').hidden = false;
    const xhr = new XMLHttpRequest();
    activeRequest = xhr;
    xhr.open('POST', '/api/uploads');
    xhr.timeout = 120_000;
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(selected.name));
    if (token) xhr.setRequestHeader('X-Turnstile-Token', token);
    xhr.upload.onprogress = (event) => {
      const progress = event.lengthComputable ? Math.round(event.loaded / event.total * 100) : 0;
      el<HTMLProgressElement>('progress').value = progress;
      el('progress-label').textContent = progress === 100 ? 'Saving your file…' : `Uploading… ${progress}%`;
    };
    const finish = () => {
      busy = false; activeRequest = undefined; input.disabled = false; el('progress-wrap').hidden = true;
      token = ''; if (widget) window.turnstile?.reset(widget); update();
    };
    xhr.onload = async () => {
      finish();
      try {
        const result = JSON.parse(xhr.responseText) as UploadResult & { error?: string };
        if (xhr.status !== 201) throw new Error(result.error || 'Upload failed. Please try again.');
        el<HTMLInputElement>('share-url').value = result.url;
        el<HTMLInputElement>('delete-url').value = result.deleteUrl;
        el<HTMLAnchorElement>('open-link').href = result.url;
        el<HTMLButtonElement>('share-link').hidden = false;
        el<HTMLButtonElement>('share-delete').hidden = false;
        const expires = el<HTMLTimeElement>('expires');
        expires.dateTime = result.expiresAt;
        expires.textContent = new Date(result.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
        el('upload-panel').hidden = true; el('result-panel').hidden = false;
        try { saveEntries([{ ...result, name: selected!.name }, ...readSaved().filter(item => item.url !== result.url)]); }
        catch { message('Could not save your links in this browser. Copy both links before leaving this page.', true); }
        try {
          await QRCode.toCanvas(el<HTMLCanvasElement>('qr'), result.url, { width: 240, margin: 3, errorCorrectionLevel: 'M', color: { dark: '#182d25', light: '#ffffff' } });
          el<HTMLAnchorElement>('download-qr').href = el<HTMLCanvasElement>('qr').toDataURL('image/png');
        } catch { message('Your file is ready, but the QR code could not be created. Keep the links above.', true); }
        el('result-title').focus();
      } catch (error) { message((error as Error).message, true); }
    };
    const failed = () => { finish(); message('Upload interrupted. Please try again. An upload that completed on the server will expire automatically.', true); };
    xhr.onerror = failed; xhr.ontimeout = failed; xhr.onabort = () => { finish(); message('Upload cancelled. If the server already saved the file, it will expire automatically.'); };
    xhr.send(selected);
  });
  const copyLink = el<HTMLButtonElement>('copy-link');
  const copyDelete = el<HTMLButtonElement>('copy-delete');
  copyLink.addEventListener('click', () => void copy(el<HTMLInputElement>('share-url').value, copyLink));
  copyDelete.addEventListener('click', () => void copy(el<HTMLInputElement>('delete-url').value, copyDelete));
  el<HTMLButtonElement>('share-link').addEventListener('click', (event) => share(el<HTMLInputElement>('share-url').value, event.currentTarget as HTMLButtonElement));
  el<HTMLButtonElement>('share-delete').addEventListener('click', (event) => share(el<HTMLInputElement>('delete-url').value, event.currentTarget as HTMLButtonElement));
  el('another').addEventListener('click', () => location.reload());
}
void (location.pathname === '/delete' || location.pathname === '/delete.html' ? deletionPage() : uploadPage());
