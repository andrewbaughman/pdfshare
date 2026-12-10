'use strict';
(async () => {
  const message = document.getElementById('message');
  const fail = text => { message.textContent = text; };
  try {
    const response = await fetch('/api/config', { cache: 'no-store' });
    if (!response.ok) throw new Error();
    const config = await response.json();
    if (!config.uploadsEnabled) {
      fail('Uploads are temporarily paused.');
      return;
    }
    const send = token => {
      if (window.webkit?.messageHandlers?.quickshareVerification) {
        window.webkit.messageHandlers.quickshareVerification.postMessage(token);
        message.textContent = 'Verification complete.';
      } else {
        fail('Open this page in the Quickshare app.');
      }
    };
    if (config.local) { send('local-development'); return; }
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onerror = () => fail('Verification could not load. Close this screen and try again.');
    script.onload = () => {
      window.turnstile.render('#turnstile', {
        sitekey: config.siteKey,
        action: 'upload',
        callback: send,
        'expired-callback': () => fail('Verification expired. Close this screen and try again.'),
        'error-callback': () => fail('Verification failed. Close this screen and try again.')
      });
      message.textContent = 'Complete the verification above.';
    };
    document.head.append(script);
  } catch {
    fail('Unable to load verification. Check your connection and try again.');
  }
})();
