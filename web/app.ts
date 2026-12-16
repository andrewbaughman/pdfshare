import QRCode from 'qrcode';

type Config = { siteKey: string; local: boolean; maxBytes: number; uploadsEnabled: boolean; abuseEmail: string; supportUrl: string; feedbackEmail: string };
type UploadResult = { url: string; deleteUrl: string; expiresAt: string };
type RecentShare = { url: string; expiresAt: string };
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
  if (!match) { button.disabled = true; message('Open the complete private deletion link saved after upload.', true); return; }
  button.addEventListener('click', async () => {
    button.disabled = true;
    message('Deleting…');
    try {
      const response = await fetch(`/api/files/${match[1]}/delete`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: match[2] }),
      });
      const result = await response.json() as { error?: string };
      if (!response.ok) throw new Error(result.error || 'Deletion failed. Please try again.');
      button.textContent = 'File deleted';
      message('The public link and QR code no longer provide access.');
    } catch (error) { button.disabled = false; message((error as Error).message, true); }
  });
}

async function uploadPage(): Promise<void> {
  const storageKey = 'quickshare-recent-v1';
  let current: RecentShare | undefined;
  const readRecent = (): RecentShare[] => {
    try {
      const data: unknown = JSON.parse(localStorage.getItem(storageKey) || '[]');
      return Array.isArray(data) ? data.filter((item): item is RecentShare => {
        if (!item || typeof item.url !== 'string' || typeof item.expiresAt !== 'string' || Date.parse(item.expiresAt) <= Date.now() || !Number.isFinite(Date.parse(item.expiresAt))) return false;
        try { return new URL(item.url).origin === location.origin; } catch { return false; }
      }) : [];
    } catch { return []; }
  };
  const renderRecent = (items: RecentShare[]) => {
    const list = el('recent-list'); list.replaceChildren();
    el('recent-shares').hidden = items.length === 0;
    for (const item of items) {
      const li = document.createElement('li');
      const link = document.createElement('a'); link.href = item.url; link.textContent = item.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
      const expiry = document.createElement('span'); expiry.textContent = `Expires ${new Date(item.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'secondary'; remove.textContent = 'Remove'; remove.setAttribute('aria-label', `Remove ${item.url} from recent shares`);
      remove.addEventListener('click', () => { saveRecent(readRecent().filter(entry => entry.url !== item.url)); if (current?.url === item.url) el<HTMLInputElement>('remember-share').checked = false; });
      li.append(link, expiry, remove); list.append(li);
    }
  };
  const saveRecent = (items: RecentShare[]) => {
    try { if (items.length) localStorage.setItem(storageKey, JSON.stringify(items)); else localStorage.removeItem(storageKey); renderRecent(items); }
    catch { message('Recent shares could not be saved in this browser.', true); el<HTMLInputElement>('remember-share').checked = false; }
  };
  saveRecent(readRecent());
  el('clear-recent').addEventListener('click', () => { saveRecent([]); el<HTMLInputElement>('remember-share').checked = false; });
  el<HTMLInputElement>('remember-share').addEventListener('change', (event) => {
    if (!current) return;
    const items = readRecent().filter(item => item.url !== current!.url);
    if ((event.target as HTMLInputElement).checked) items.unshift(current);
    saveRecent(items);
  });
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
      busy = false; input.disabled = false; el('progress-wrap').hidden = true;
      token = ''; if (widget) window.turnstile?.reset(widget); update();
    };
    xhr.onload = async () => {
      finish();
      try {
        const result = JSON.parse(xhr.responseText) as UploadResult & { error?: string };
        if (xhr.status !== 201) throw new Error(result.error || 'Upload failed. Please try again.');
        el<HTMLInputElement>('share-url').value = result.url;
        current = { url: result.url, expiresAt: result.expiresAt };
        el<HTMLAnchorElement>('open-file').href = result.url;
        el<HTMLButtonElement>('share-file').hidden = typeof navigator.share !== 'function';
        el<HTMLInputElement>('delete-url').value = result.deleteUrl;
        const expires = el<HTMLTimeElement>('expires');
        expires.dateTime = result.expiresAt;
        expires.textContent = new Date(result.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
        el('upload-panel').hidden = true; el('result-panel').hidden = false;
        try {
          await QRCode.toCanvas(el<HTMLCanvasElement>('qr'), result.url, { width: 240, margin: 3, errorCorrectionLevel: 'M', color: { dark: '#182d25', light: '#ffffff' } });
          el<HTMLAnchorElement>('download-qr').href = el<HTMLCanvasElement>('qr').toDataURL('image/png');
        } catch { message('Your file is ready, but the QR code could not be created. Keep the links above.', true); }
        el('result-title').focus();
      } catch (error) { message((error as Error).message, true); }
    };
    const failed = () => { finish(); message('Upload interrupted. Please try again. An upload that completed on the server will expire automatically.', true); };
    xhr.onerror = failed; xhr.ontimeout = failed; xhr.onabort = failed;
    xhr.send(selected);
  });
  const copyLink = el<HTMLButtonElement>('copy-link');
  const copyDelete = el<HTMLButtonElement>('copy-delete');
  copyLink.addEventListener('click', () => void copy(el<HTMLInputElement>('share-url').value, copyLink));
  copyDelete.addEventListener('click', () => void copy(el<HTMLInputElement>('delete-url').value, copyDelete));
  el('share-file').addEventListener('click', () => { if (current) void navigator.share({ url: current.url }).catch((error: unknown) => { if (!(error instanceof DOMException && error.name === 'AbortError')) message('Unable to share. Copy the link instead.', true); }); });
  el('another').addEventListener('click', () => location.reload());
}
void (location.pathname === '/delete' || location.pathname === '/delete.html' ? deletionPage() : uploadPage());
