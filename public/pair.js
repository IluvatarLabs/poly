// Pairing page for remote devices (`/pair`): redeems one-time QR secret from `location.hash`
// (immediately stripping it from the address bar) or lets the user enter the 8-character fallback code.

const form = document.getElementById('pair-form');
const codeInput = document.getElementById('pair-code');
const nameInput = document.getElementById('pair-name');
const submitBtn = document.getElementById('pair-submit');
const statusBox = document.getElementById('pair-status');
const statusText = document.getElementById('pair-status-text');
const errorBox = document.getElementById('pair-error');

function guessDeviceName() {
  const ua = navigator.userAgent || '';
  const platform = navigator.platform || '';
  const touchPoints = typeof navigator.maxTouchPoints === 'number' ? navigator.maxTouchPoints : 0;

  let device = 'Browser';
  if (/iPhone/i.test(ua)) device = 'iPhone';
  else if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && touchPoints > 1)) device = 'iPad';
  else if (/Android/i.test(ua)) device = 'Android';
  else if (/Mac/i.test(platform) || /Macintosh/i.test(ua)) device = 'Mac';
  else if (/Win/i.test(platform) || /Windows/i.test(ua)) device = 'Windows';
  else if (/Linux/i.test(platform) || /Linux/i.test(ua)) device = 'Linux';

  let browser = '';
  if (/CriOS|Chrome/i.test(ua) && !/Edg|OPR/i.test(ua)) browser = 'Chrome';
  else if (/FxiOS|Firefox/i.test(ua)) browser = 'Firefox';
  else if (/EdgiOS|Edg/i.test(ua)) browser = 'Edge';
  else if (/Safari/i.test(ua)) browser = 'Safari';

  if (device === 'Browser') return browser || 'Remote Browser';
  return browser ? `${device} ${browser}` : `${device} Browser`;
}

function formatCode(raw) {
  const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

function redirectTarget() {
  const params = new URLSearchParams(location.search);
  const chat = params.get('chat');
  return chat ? `/?chat=${encodeURIComponent(chat)}` : '/';
}

function showError(message) {
  errorBox.textContent = message || '';
  errorBox.hidden = !message;
}

function setBusy(busy, message = 'Pairing this device…') {
  statusText.textContent = message;
  statusBox.hidden = !busy;
  submitBtn.disabled = busy;
  codeInput.disabled = busy;
  nameInput.disabled = busy;
}

async function claim(payload) {
  showError('');
  setBusy(true);
  try {
    const response = await fetch('/api/remote-access/claim', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Poly': '1',
      },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      statusText.textContent = 'Paired. Opening Poly…';
      location.replace(redirectTarget());
      return true;
    }
    let detail = {};
    try {
      detail = await response.json();
    } catch {
      detail = {};
    }
    const msg = typeof detail?.error === 'string' && detail.error
      ? detail.error
      : `Could not pair this device (${response.status}).`;
    setBusy(false);
    showError(msg);
    return false;
  } catch {
    setBusy(false);
    showError('Could not reach Poly on your Mac. Check that Remote Access is on and try again.');
    return false;
  }
}

const defaultName = guessDeviceName();
nameInput.value = defaultName;
nameInput.placeholder = defaultName;

codeInput.addEventListener('input', () => {
  const start = codeInput.selectionStart ?? codeInput.value.length;
  const before = codeInput.value;
  const formatted = formatCode(before);
  if (formatted !== before) {
    codeInput.value = formatted;
    const delta = formatted.length - before.length;
    const nextPos = Math.max(0, Math.min(formatted.length, start + delta));
    try {
      codeInput.setSelectionRange(nextPos, nextPos);
    } catch {
      // Ignore selection range failures on unsupported input states.
    }
  }
  showError('');
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  const formatted = formatCode(codeInput.value);
  codeInput.value = formatted;
  const rawChars = formatted.replace(/-/g, '');
  if (rawChars.length < 8) {
    showError('Enter the 8-character pairing code shown in Settings › Remote Access.');
    codeInput.focus();
    return;
  }
  const ok = await claim({
    code: formatted,
    name: nameInput.value.trim() || defaultName,
  });
  if (!ok) codeInput.focus();
});

// Auto-claim one-time secret passed in the URL fragment (`#secret`), stripping it immediately so
// refresh, browser history, and sharing never retain the secret.
const rawHash = location.hash ? location.hash.slice(1).trim() : '';
if (rawHash) {
  let secret = rawHash;
  try {
    secret = decodeURIComponent(rawHash);
  } catch {
    secret = rawHash;
  }
  history.replaceState(null, document.title, location.pathname + location.search);
  form.hidden = true;
  claim({ secret, name: defaultName }).then(ok => {
    if (!ok) {
      form.hidden = false;
      codeInput.focus();
    }
  });
} else {
  codeInput.focus();
}
