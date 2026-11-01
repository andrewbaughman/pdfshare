import QRCode from 'qrcode';

type Config = { siteKey: string; local: boolean; maxBytes: number; uploadsEnabled: boolean; abuseEmail: string };
type UploadResult = { url: string; deleteUrl: string; expiresAt: string };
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
async function copy(value: string): Promise<void> {
  try { await navigator.clipboard.writeText(value); message('Copied to clipboard.'); }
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
      button.textContent = 'PDF deleted';
      message('The public link and QR code no longer provide access.');
    } catch (error) { button.disabled = false; message((error as Error).message, true); }
  });
}

async function uploadPage(): Promise<void> {
  let config: Config;
  try {
    const response = await fetch('/api/config');
    if (!response.ok) throw new Error();
    config = await response.json() as Config;
  } catch { message('Unable to connect. Please reload the page.', true); return; }
  const abuse = el<HTMLAnchorElement>('abuse-link');
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.abuseEmail)) {
    abuse.href = `mailto:${config.abuseEmail}?subject=PDFshare%20abuse%20report`;
    abuse.hidden = false;
  }
  const input = el<HTMLInputElement>('file');
  const button = el<HTMLButtonElement>('upload-button');
  let selected: File | undefined;
  let token = '';
  let widget: string | undefined;
  let busy = false;
  const update = () => {
    button.disabled = busy || !config.uploadsEnabled || !selected || (!config.local && !token);
    el('upload-hint').textContent = busy ? 'Creating your sharing link…'
      : !config.uploadsEnabled ? 'Uploads are temporarily paused.'
      : !selected ? 'Choose a PDF to get started.'
      : !config.local && !token ? 'Complete the verification above to enable sharing.'
      : 'Ready to create your sharing link.';
  };
  update();
  if (!config.uploadsEnabled) message('Uploads are temporarily paused.', true);
  function select(file?: File) {
    selected = undefined;
    if (!file) { update(); return; }
    if (!/\.pdf$/i.test(file.name) || file.size > config.maxBytes || file.size === 0) {
      input.value = '';
      el('file-label').textContent = 'Drop your PDF here';
      el('file-detail').textContent = 'or browse files';
      message('Choose a non-empty PDF up to 25 MiB.', true); update(); return;
    }
    selected = file;
    el('file-label').textContent = file.name;
    el('file-detail').textContent = `${(file.size / 1024 / 1024).toFixed(2)} MiB · select another file to change`;
    message(''); update();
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
    script.onload = () => {
      widget = window.turnstile!.render(el('turnstile'), {
        sitekey: config.siteKey, action: 'upload',
        callback: (value: string) => { token = value; update(); },
        'expired-callback': () => { token = ''; update(); },
        'error-callback': () => { token = ''; update(); message('Verification failed. Please reload or try again.', true); },
      });
    };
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
    xhr.setRequestHeader('Content-Type', 'application/pdf');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(selected.name));
    if (token) xhr.setRequestHeader('X-Turnstile-Token', token);
    xhr.upload.onprogress = (event) => {
      const progress = event.lengthComputable ? Math.round(event.loaded / event.total * 100) : 0;
      el<HTMLProgressElement>('progress').value = progress;
      el('progress-label').textContent = progress === 100 ? 'Checking and saving your PDF…' : `Uploading… ${progress}%`;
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
        el<HTMLInputElement>('delete-url').value = result.deleteUrl;
        const expires = el<HTMLTimeElement>('expires');
        expires.dateTime = result.expiresAt;
        expires.textContent = new Date(result.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
        el('upload-panel').hidden = true; el('result-panel').hidden = false;
        try {
          await QRCode.toCanvas(el<HTMLCanvasElement>('qr'), result.url, { width: 240, margin: 3, errorCorrectionLevel: 'M', color: { dark: '#182d25', light: '#ffffff' } });
          el<HTMLAnchorElement>('download-qr').href = el<HTMLCanvasElement>('qr').toDataURL('image/png');
        } catch { message('Your PDF is ready, but the QR code could not be created. Keep the links above.', true); }
        el<HTMLInputElement>('share-url').focus();
      } catch (error) { message((error as Error).message, true); }
    };
    const failed = () => { finish(); message('Upload interrupted. Please try again. An upload that completed on the server will expire automatically.', true); };
    xhr.onerror = failed; xhr.ontimeout = failed; xhr.onabort = failed;
    xhr.send(selected);
  });
  el('copy-link').addEventListener('click', () => void copy(el<HTMLInputElement>('share-url').value));
  el('copy-delete').addEventListener('click', () => void copy(el<HTMLInputElement>('delete-url').value));
  el('another').addEventListener('click', () => location.reload());
}
void (location.pathname === '/delete' || location.pathname === '/delete.html' ? deletionPage() : uploadPage());
