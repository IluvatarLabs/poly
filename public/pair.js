// Pairing page for remote devices (`/pair`): redeems one-time QR secret from `location.hash`
// (immediately stripping it from the address bar) or lets the user enter the 8-character fallback code,
// then displays the 6-digit SAS verification code and polls until approved on the Mac.

const form = document.getElementById('pair-form');
const codeInput = document.getElementById('pair-code');
const nameInput = document.getElementById('pair-name');
const submitBtn = document.getElementById('pair-submit');
const statusBox = document.getElementById('pair-status');
const statusText = document.getElementById('pair-status-text');
const errorBox = document.getElementById('pair-error');
const pairHint = document.getElementById('pair-hint');
const verifyBox = document.getElementById('pair-verify');
const verifyCodeNode = document.getElementById('pair-verify-code');
const verifyCountdownNode = document.getElementById('pair-verify-countdown');
const verifyCancelBtn = document.getElementById('pair-verify-cancel');

const POLL_INTERVAL_MS = 1200;
const MAX_POLL_NETWORK_ERRORS = 5;

let pollSessionId = 0;
let pollTimer = null;
let countdownTimer = null;
let pollController = null;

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

function formatRemaining(expiresAtMs) {
  if (!Number.isFinite(expiresAtMs)) return 'Waiting for approval…';
  const leftSec = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
  if (leftSec <= 0) return 'Confirmation expired';
  const mins = Math.floor(leftSec / 60);
  const secs = leftSec % 60;
  return `Waiting for approval · ${mins}:${String(secs).padStart(2, '0')}`;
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

function stopVerification({ showForm = true, error = '' } = {}) {
  pollSessionId += 1;
  clearTimeout(pollTimer);
  pollTimer = null;
  clearInterval(countdownTimer);
  countdownTimer = null;
  if (pollController) {
    pollController.abort();
    pollController = null;
  }
  verifyBox.hidden = true;
  if (showForm) {
    form.hidden = false;
    if (pairHint) pairHint.hidden = false;
    setBusy(false);
    showError(error);
    codeInput.focus();
  }
}

function startVerification({ claimId, pollSecret, verifyCode, expiresAt }) {
  stopVerification({ showForm: false });
  const sessionId = pollSessionId;
  let expiresAtMs = Date.parse(expiresAt || '');
  let networkErrors = 0;

  showError('');
  setBusy(false);
  form.hidden = true;
  if (pairHint) pairHint.hidden = true;
  verifyCodeNode.textContent = verifyCode;
  verifyCountdownNode.textContent = formatRemaining(expiresAtMs);
  verifyBox.hidden = false;

  countdownTimer = setInterval(() => {
    if (sessionId !== pollSessionId) return;
    verifyCountdownNode.textContent = formatRemaining(expiresAtMs);
  }, 1000);

  const scheduleNext = () => {
    if (sessionId !== pollSessionId) return;
    pollTimer = setTimeout(() => { void pollOnce(); }, POLL_INTERVAL_MS);
  };

  async function pollOnce() {
    if (sessionId !== pollSessionId) return;
    pollController = new AbortController();
    try {
      const response = await fetch('/api/remote-access/claim/poll', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Poly': '1',
        },
        body: JSON.stringify({ claimId, pollSecret }),
        signal: pollController.signal,
      });
      if (sessionId !== pollSessionId) return;
      let detail = {};
      try {
        detail = await response.json();
      } catch {
        detail = {};
      }
      if (sessionId !== pollSessionId) return;
      if (response.ok && detail?.status === 'approved') {
        stopVerification({ showForm: false });
        setBusy(true, 'Paired. Opening Poly…');
        location.replace(redirectTarget());
        return;
      }
      if (response.ok && detail?.status === 'pending') {
        networkErrors = 0;
        if (detail.expiresAt) {
          const parsed = Date.parse(detail.expiresAt);
          if (Number.isFinite(parsed)) expiresAtMs = parsed;
        }
        verifyCountdownNode.textContent = formatRemaining(expiresAtMs);
        scheduleNext();
        return;
      }
      const isTransientProxy = response.status === 502
        || response.status === 504
        || (response.status === 503 && !(typeof detail?.error === 'string' && detail.error));
      if (isTransientProxy) {
        networkErrors += 1;
        if (networkErrors >= MAX_POLL_NETWORK_ERRORS || (Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs)) {
          stopVerification({
            showForm: true,
            error: 'Could not reach Poly on your Mac. Check that Remote Access is on and try again.',
          });
          return;
        }
        scheduleNext();
        return;
      }
      if (response.status === 403 || detail?.status === 'denied') {
        stopVerification({
          showForm: true,
          error: typeof detail?.error === 'string' && detail.error ? detail.error : 'Pairing was denied on your Mac.',
        });
        return;
      }
      if (response.status === 410 || detail?.status === 'expired') {
        stopVerification({
          showForm: true,
          error: typeof detail?.error === 'string' && detail.error
            ? detail.error
            : 'Pairing confirmation expired. Generate a new code in Poly on your Mac.',
        });
        return;
      }
      const msg = typeof detail?.error === 'string' && detail.error
        ? detail.error
        : `Pairing confirmation failed (${response.status}). Start pairing again on your Mac.`;
      stopVerification({ showForm: true, error: msg });
    } catch (error) {
      if (sessionId !== pollSessionId || error?.name === 'AbortError') return;
      networkErrors += 1;
      if (networkErrors >= MAX_POLL_NETWORK_ERRORS || (Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs)) {
        stopVerification({
          showForm: true,
          error: 'Could not reach Poly on your Mac. Check that Remote Access is on and try again.',
        });
        return;
      }
      scheduleNext();
    }
  }

  scheduleNext();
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
    let detail = {};
    try {
      detail = await response.json();
    } catch {
      detail = {};
    }
    if (response.status === 202 && detail?.status === 'pending' && detail.claimId && detail.pollSecret && detail.verifyCode) {
      startVerification(detail);
      return true;
    }
    if (response.ok) {
      statusText.textContent = 'Paired. Opening Poly…';
      location.replace(redirectTarget());
      return true;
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

verifyCancelBtn.addEventListener('click', () => {
  stopVerification({ showForm: true, error: '' });
});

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
// refresh, browser history, and sharing never retain the secret. Also handles same-tab QR retries via `hashchange`.
function claimFromHash() {
  const rawHash = location.hash ? location.hash.slice(1).trim() : '';
  if (!rawHash) return false;
  let secret = rawHash;
  try {
    secret = decodeURIComponent(rawHash);
  } catch {
    secret = rawHash;
  }
  history.replaceState(null, document.title, location.pathname + location.search);
  form.hidden = true;
  if (pairHint) pairHint.hidden = true;
  claim({ secret, name: nameInput.value.trim() || defaultName }).then(ok => {
    if (!ok) {
      form.hidden = false;
      if (pairHint) pairHint.hidden = false;
      codeInput.focus();
    }
  });
  return true;
}

window.addEventListener('hashchange', () => { claimFromHash(); });
if (!claimFromHash()) {
  codeInput.focus();
}
