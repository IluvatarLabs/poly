// Settings › Voice: logical 4-section configuration for dictation input & shortcut,
// transcription engine (local GPU/CPU models, Apple Speech, cloud BYOK, custom command),
// recognition & opt-in AI cleanup (filler removal, project context, dictionary, LLM cleanup),
// and inline Test Dictation.
import { poly } from '../core.js';
import { button, prefer } from '../settings.js';
import { chooseMicrophone, mediaCapabilities, mediaList } from '../final-media/controls.js';

const { el, icon } = poly.ui;
const nativeMedia = () => Boolean(window.webkit?.messageHandlers?.media);

const LANGUAGES = [
  ['', 'Auto-detect'],
  ['en', 'English'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['it', 'Italian'],
  ['pt', 'Portuguese'],
  ['nl', 'Dutch'],
  ['pl', 'Polish'],
  ['ru', 'Russian'],
  ['uk', 'Ukrainian'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['zh', 'Chinese'],
  ['ar', 'Arabic'],
  ['hi', 'Hindi'],
  ['tr', 'Turkish'],
  ['sv', 'Swedish'],
  ['no', 'Norwegian'],
  ['da', 'Danish'],
  ['fi', 'Finnish'],
  ['cs', 'Czech'],
  ['el', 'Greek'],
];

const SHORTCUT_MODES = [
  ['auto', 'Auto (tap or hold)'],
  ['hold', 'Hold to talk'],
  ['toggle', 'Tap to toggle'],
];

const STT_CLOUD_PROVIDERS = {
  openai: { label: 'OpenAI', placeholder: 'gpt-4o-mini-transcribe', keyHint: 'sk-…' },
  groq: { label: 'Groq ($0.04/hr)', placeholder: 'whisper-large-v3-turbo', keyHint: 'gsk_…' },
  deepgram: { label: 'Deepgram Nova-3', placeholder: 'nova-3', keyHint: 'API key' },
  aqua: { label: 'Aqua Voice (Avalon)', placeholder: 'avalon-v1-en', keyHint: 'API key' },
  gemini: { label: 'Google Gemini', placeholder: 'gemini-2.5-flash', keyHint: 'AIza…' },
  openrouter: {
    label: 'OpenRouter (ZDR)',
    placeholder: 'openai/gpt-audio-mini',
    hint: 'Required — enter an audio-capable OpenRouter model ID',
    keyHint: 'sk-or-…',
  },
  custom: { label: 'Custom OpenAI-compatible', placeholder: 'whisper-1', keyHint: 'API key (optional)' },
};

const CLEANUP_CLOUD_PROVIDERS = {
  groq: { label: 'Groq', placeholder: 'llama-3.1-8b-instant', keyHint: 'gsk_…' },
  openai: { label: 'OpenAI', placeholder: 'gpt-4.1-nano', keyHint: 'sk-…' },
  gemini: { label: 'Google Gemini', placeholder: 'gemini-2.5-flash-lite', keyHint: 'AIza…' },
  anthropic: { label: 'Anthropic', placeholder: 'claude-haiku-5-5', keyHint: 'sk-ant-…' },
  openrouter: { label: 'OpenRouter', placeholder: 'google/gemini-2.5-flash-lite', keyHint: 'sk-or-…' },
  custom: {
    label: 'Custom / Local Ollama',
    placeholder: 'llama3.2',
    hint: 'Required — enter the model name served by your endpoint (e.g. llama3.2)',
    keyHint: 'API key (optional)',
  },
};

const ENGINE_LABELS = {
  local: 'Local',
  apple: 'Apple Speech',
  cloud: 'Cloud API',
  command: 'Custom command',
  openai: 'OpenAI',
  groq: 'Groq',
  deepgram: 'Deepgram',
  aqua: 'Aqua Voice',
  gemini: 'Gemini',
  openrouter: 'OpenRouter',
  custom: 'Custom API',
};

const UNLOAD_OPTIONS = [
  ['1', 'After 1 minute'],
  ['5', 'After 5 minutes'],
  ['15', 'After 15 minutes'],
  ['0', 'Never'],
];

const TEST_BARS = 16;
const testBarHeight = rms => 2 + Math.pow(Math.min(1, Math.max(0, rms - 0.0018) / 0.055), 0.68) * 14;

function formatBytes(value) {
  if (typeof value === 'string') return value;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1073741824) return `${(n / 1073741824).toFixed(1)} GB`;
  if (n >= 1048576) return `${Math.round(n / 1048576)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

function formatDownloadProgress(dl) {
  if (!dl) return { pct: 0, label: '' };
  if (dl.state === 'verifying') return { pct: 100, label: 'Verifying…' };
  const downloaded = Number(dl.downloadedBytes) || 0;
  const total = Number(dl.totalBytes) || 0;
  if (total > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((downloaded / total) * 100)));
    return { pct, label: `${pct}% · ${formatBytes(downloaded)} / ${formatBytes(total)}` };
  }
  return { pct: 0, label: downloaded > 0 ? `Downloading ${formatBytes(downloaded)}…` : 'Starting download…' };
}

function backendLabel(backends) {
  if (!Array.isArray(backends)) return '';
  const names = backends.map(item => item?.description || item?.name || '').filter(Boolean);
  return [...new Set(names)].join(', ');
}

function formatEngineLabel(rawEngine) {
  const value = String(rawEngine || '');
  if (!value) return 'Unknown';
  if (ENGINE_LABELS[value]) return ENGINE_LABELS[value];
  if (value.startsWith('cloud:')) {
    const sub = value.slice(6);
    return ENGINE_LABELS[sub] || sub;
  }
  if (value.startsWith('local:')) return 'Local';
  return value;
}

function downloadMapOf(currentStatus) {
  const map = {};
  for (const dl of Array.isArray(currentStatus?.activeDownloads) ? currentStatus.activeDownloads : []) {
    if (dl?.modelId) map[dl.modelId] = dl;
  }
  for (const m of Array.isArray(currentStatus?.models) ? currentStatus.models : []) {
    if (m.downloading && !map[m.id]) {
      map[m.id] = { modelId: m.id, state: 'downloading', downloadedBytes: m.downloadedBytes || 0, totalBytes: m.totalBytes || m.size || 0 };
    }
  }
  return map;
}

export function createVoiceSettings({ draw, tell, rowOf, toggle, select, isVisible = () => false }) {
  let status = null;
  let loadError = null;
  let microphones = null;
  let ticket = 0;
  let pendingRedraw = false;
  let pointerDownInVoice = false;
  let pointerReleaseTimer = 0;
  let pointerTracking = false;

  let localAdvancedOpen = false;
  let cleanupAdvancedOpen = false;
  let linkPathDraft = '';
  let dictTermDraft = '';
  let dictAliasesDraft = '';
  let busyModels = new Set();
  const downloadErrors = new Map();

  // Inline test dictation state
  let testGen = 0;
  let testEscapeBound = false;
  let testState = 'idle'; // 'idle' | 'starting' | 'recording' | 'transcribing' | 'cleaning'
  let testController = null;
  let testSkipFn = null;
  let testLevels = [];
  let testPreview = '';
  let testResult = null;
  let testError = '';
  let testLevelNode = null;
  let testPreviewNode = null;

  function hasFocusedTextInput() {
    const active = document.activeElement;
    if (!active) return false;
    const tag = active.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
    if (tag === 'INPUT') {
      const type = String(active.type || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio' || type === 'button' || type === 'submit') return false;
    }
    return Boolean(active.closest?.('.settings-group[data-page="voice"]'));
  }

  function redraw({ force = false } = {}) {
    if (!force && (hasFocusedTextInput() || pointerDownInVoice)) {
      pendingRedraw = true;
      return;
    }
    pendingRedraw = false;
    draw();
  }

  function flushPendingRedraw() {
    queueMicrotask(() => {
      if (pendingRedraw && !pointerDownInVoice && !hasFocusedTextInput()) redraw();
    });
  }

  function clearPointerDown() {
    clearTimeout(pointerReleaseTimer);
    pointerReleaseTimer = 0;
    if (!pointerDownInVoice) return;
    pointerDownInVoice = false;
    // Defer past the click event that fires right after pointerup so Save/Add/Link clicks complete before redraw.
    setTimeout(() => {
      if (pendingRedraw && !pointerDownInVoice && !hasFocusedTextInput()) redraw();
    }, 0);
  }

  function onVoicePointerDown(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target?.closest?.('.settings-group[data-page="voice"]')) return;
    pointerDownInVoice = true;
    clearTimeout(pointerReleaseTimer);
    pointerReleaseTimer = setTimeout(clearPointerDown, 1500);
  }

  function startPointerTracking() {
    if (pointerTracking) return;
    pointerTracking = true;
    document.addEventListener('pointerdown', onVoicePointerDown, true);
    window.addEventListener('pointerup', clearPointerDown, true);
    window.addEventListener('pointercancel', clearPointerDown, true);
    window.addEventListener('blur', clearPointerDown);
  }

  function stopPointerTracking() {
    if (!pointerTracking) return;
    pointerTracking = false;
    clearTimeout(pointerReleaseTimer);
    pointerReleaseTimer = 0;
    pointerDownInVoice = false;
    document.removeEventListener('pointerdown', onVoicePointerDown, true);
    window.removeEventListener('pointerup', clearPointerDown, true);
    window.removeEventListener('pointercancel', clearPointerDown, true);
    window.removeEventListener('blur', clearPointerDown);
  }

  function onTestEscape(event) {
    if (event.key !== 'Escape' || event.repeat || event.isComposing) return;
    if (testState === 'cleaning' && testSkipFn) {
      event.preventDefault();
      event.stopImmediatePropagation();
      testSkipFn();
      return;
    }
    if (testState === 'recording' && testController) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void stopTest();
    }
  }

  function syncTestEscape() {
    const shouldBind = testState === 'recording' || testState === 'cleaning';
    if (shouldBind && !testEscapeBound) {
      testEscapeBound = true;
      // Capture on `window` so Test Dictation intercepts Esc before Settings' `document`-capture close handler.
      window.addEventListener('keydown', onTestEscape, true);
    } else if (!shouldBind && testEscapeBound) {
      testEscapeBound = false;
      window.removeEventListener('keydown', onTestEscape, true);
    }
  }

  function stopTestQuietly() {
    testGen += 1;
    const ctrl = testController;
    const skip = testSkipFn;
    testController = null;
    testSkipFn = null;
    testState = 'idle';
    syncTestEscape();
    testLevels = [];
    testPreview = '';
    testLevelNode = null;
    testPreviewNode = null;
    if (skip) skip();
    if (ctrl) void ctrl.cancel().catch(() => {});
  }

  function onLeave(closing = false) {
    stopTestQuietly();
    stopPointerTracking();
    pendingRedraw = false;
    if (closing) {
      ++ticket;
      status = null;
      loadError = null;
      microphones = null;
      busyModels.clear();
      downloadErrors.clear();
      testResult = null;
      testError = '';
    }
  }

  async function read() {
    if (isVisible()) startPointerTracking();
    const current = ++ticket;
    try {
      const [nextStatus, nextMics] = await Promise.all([
        poly.get('/api/speech/status'),
        nativeMedia() ? Promise.resolve(mediaList('microphones')).catch(() => null) : Promise.resolve(null),
      ]);
      if (current !== ticket) return;
      if (!nextStatus || typeof nextStatus !== 'object' || !nextStatus.settings) {
        throw new Error('Voice settings could not be read.');
      }
      status = nextStatus;
      if (Array.isArray(nextMics)) microphones = nextMics;
      loadError = null;
    } catch (error) {
      if (current !== ticket) return;
      loadError = error?.message || 'Voice settings could not be read.';
    }
    redraw();
  }

  function onEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (event.kind === 'download' && event.modelId) {
      if (!status) {
        if (isVisible()) void read();
        return;
      }
      const id = String(event.modelId);
      const nextState = String(event.state || '');
      if (nextState === 'installed' || nextState === 'cancelled') {
        downloadErrors.delete(id);
        status.activeDownloads = (status.activeDownloads || []).filter(d => d.modelId !== id);
        if (isVisible()) void read();
        return;
      }
      if (nextState === 'error') {
        downloadErrors.set(id, event.error || 'Download failed.');
        status.activeDownloads = (status.activeDownloads || []).filter(d => d.modelId !== id);
        if (isVisible()) void read();
        return;
      }
      downloadErrors.delete(id);
      const entry = {
        modelId: id,
        state: nextState,
        downloadedBytes: Number(event.downloadedBytes) || 0,
        totalBytes: Number(event.totalBytes) || 0,
      };
      status.activeDownloads = [
        ...(status.activeDownloads || []).filter(d => d.modelId !== id),
        entry,
      ];
      if (nextState === 'downloading' || nextState === 'verifying') {
        const container = document.querySelector(`.settings-group[data-page="voice"] [data-voice-dl="${CSS.escape(id)}"]`);
        if (container) {
          const { pct, label } = formatDownloadProgress(entry);
          const fill = container.querySelector('.voice-progress-fill');
          const text = container.querySelector('.voice-progress-text');
          if (fill) fill.style.width = `${pct}%`;
          if (text) text.textContent = label;
          return;
        }
      }
      if (isVisible()) redraw();
      return;
    }
    if (event.kind === 'status' && isVisible()) {
      void read();
    }
  }

  async function patchSettings(rowId, patch, { force = false } = {}) {
    rowOf(rowId)?.showError('');
    try {
      const next = await poly.post('/api/speech/settings', patch);
      if (status && next && typeof next === 'object') status = { ...status, settings: next };
      else await read();
      redraw({ force });
      return true;
    } catch (error) {
      const errMsg = error?.message || String(error);
      redraw({ force });
      rowOf(rowId)?.showError(errMsg);
      return false;
    }
  }

  async function saveKey(rowId, provider, key, inputNode) {
    rowOf(rowId)?.showError('');
    try {
      const res = await poly.post('/api/speech/keys', { provider, key: key || null });
      if (status && res?.keys) status = { ...status, keys: res.keys };
      if (inputNode) inputNode.value = '';
      tell(key ? 'API key saved' : 'API key removed');
      redraw({ force: true });
    } catch (error) {
      rowOf(rowId)?.showError(error?.message || String(error));
    }
  }

  async function startModelDownload(model) {
    downloadErrors.delete(model.id);
    rowOf('voice-local-models')?.showError('');
    if (status) {
      status.activeDownloads = [
        ...(status.activeDownloads || []).filter(d => d.modelId !== model.id),
        { modelId: model.id, state: 'downloading', downloadedBytes: 0, totalBytes: model.size || 0 },
      ];
      redraw();
    }
    try {
      await poly.post('/api/speech/models/download', { modelId: model.id });
      downloadErrors.delete(model.id);
      tell(`${model.name || model.id} downloaded`);
    } catch (error) {
      const msg = error?.message || String(error);
      if (!/cancel/i.test(msg)) downloadErrors.set(model.id, msg);
    } finally {
      if (status) status.activeDownloads = (status.activeDownloads || []).filter(d => d.modelId !== model.id);
      await read();
    }
  }

  async function runModelAction(endpoint, body, modelId, successMessage) {
    if (modelId) busyModels.add(modelId);
    rowOf('voice-local-models')?.showError('');
    redraw();
    let errMsg = '';
    try {
      await poly.post(endpoint, body);
      if (modelId) downloadErrors.delete(modelId);
      await read();
      if (successMessage) tell(successMessage);
    } catch (error) {
      errMsg = error?.message || String(error);
    } finally {
      if (modelId) busyModels.delete(modelId);
      redraw();
      if (errMsg) rowOf('voice-local-models')?.showError(errMsg);
    }
  }

  async function linkModel(pathValue) {
    const trimmed = String(pathValue || '').trim();
    if (!trimmed) {
      rowOf('voice-local-link')?.showError('Enter or browse for a .gguf model file.');
      return;
    }
    rowOf('voice-local-link')?.showError('');
    try {
      await poly.post('/api/speech/models/link', { path: trimmed });
      linkPathDraft = '';
      await read();
      tell('Model linked');
      redraw({ force: true });
    } catch (error) {
      rowOf('voice-local-link')?.showError(error?.message || String(error));
    }
  }

  function updateTestMeterDom() {
    if (!testLevelNode || !testLevelNode.isConnected) return;
    testLevelNode.querySelectorAll('i').forEach((bar, index) => {
      const rms = testLevels[index - (TEST_BARS - testLevels.length)];
      bar.style.height = `${rms === undefined ? 2 : testBarHeight(rms)}px`;
    });
  }

  async function startTest() {
    if (testState !== 'idle') return;
    const gen = ++testGen;
    testError = '';
    testResult = null;
    testPreview = '';
    testLevels = [];
    testState = 'starting';
    syncTestEscape();
    redraw({ force: true });
    try {
      const media = await import('../media.js');
      if (gen !== testGen) return;
      const ctrl = await media.startTestDictation({
        onState: next => {
          if (gen !== testGen) return;
          testState = next;
          syncTestEscape();
          if (next !== 'recording') testLevels = [];
          redraw({ force: true });
        },
        onLevel: rms => {
          if (gen !== testGen) return;
          testLevels = [...testLevels, rms].slice(-TEST_BARS);
          updateTestMeterDom();
        },
        onPreview: text => {
          if (gen !== testGen) return;
          testPreview = String(text || '').trim();
          if (testPreviewNode && testPreviewNode.isConnected) {
            testPreviewNode.textContent = testPreview;
            testPreviewNode.hidden = !testPreview;
          } else if (testPreview) {
            redraw({ force: true });
          }
        },
        onRegisterSkip: fn => {
          if (gen !== testGen) {
            if (typeof fn === 'function') fn();
            return;
          }
          testSkipFn = fn;
          syncTestEscape();
        },
      });
      if (gen !== testGen) {
        if (ctrl) void ctrl.cancel().catch(() => {});
        return;
      }
      if (!ctrl) {
        testState = 'idle';
        syncTestEscape();
        redraw({ force: true });
        return;
      }
      testController = ctrl;
      syncTestEscape();
    } catch (error) {
      if (gen !== testGen) return;
      testController = null;
      testSkipFn = null;
      testState = 'idle';
      syncTestEscape();
      testError = error?.message || String(error);
      redraw({ force: true });
    }
  }

  async function stopTest() {
    const ctrl = testController;
    if (!ctrl) return;
    const gen = testGen;
    testController = null;
    try {
      const res = await ctrl.stop();
      if (gen !== testGen) return;
      if (res) testResult = res;
    } catch (error) {
      if (gen !== testGen) return;
      testError = error?.message || String(error);
    } finally {
      if (gen === testGen) {
        testSkipFn = null;
        testState = 'idle';
        syncTestEscape();
        testLevels = [];
        testPreview = '';
        redraw({ force: true });
      }
    }
  }

  function cancelTest() {
    stopTestQuietly();
    redraw({ force: true });
  }

  // ---- Helper builders for text/key inputs ---------------------------------------------------------------------------
  function textInputRow({ id, title, hint, tip, keywords, value, placeholder, onCommit, className = 'voice-text-input' }) {
    return {
      id,
      title,
      hint,
      tip,
      keywords,
      controls: () => {
        const input = el('input', {
          type: 'text',
          class: `input ${className}`,
          value: value || '',
          placeholder: placeholder || '',
          autocomplete: 'off',
          spellcheck: 'false',
          'aria-label': title,
        });
        const commit = () => {
          const next = input.value.trim();
          if (next === (value || '')) { flushPendingRedraw(); return; }
          void onCommit(next);
        };
        input.addEventListener('blur', commit);
        input.addEventListener('keydown', event => {
          if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
        });
        return input;
      },
    };
  }

  function apiKeyRow({ id, title, keywords, provider, saved, placeholder }) {
    return {
      id,
      label: title,
      title: el('span', { class: 'voice-row-title' },
        title,
        saved ? el('span', { class: 'badge voice-badge-ok' }, 'Saved') : null),
      keywords,
      controls: () => {
        const input = el('input', {
          type: 'password',
          class: 'input voice-key-input',
          placeholder: saved ? 'Saved · type to replace' : (placeholder || 'API key'),
          autocomplete: 'off',
          spellcheck: 'false',
          'aria-label': title,
        });
        const submit = () => {
          const val = input.value.trim();
          if (!val) { rowOf(id)?.showError('Enter an API key first.'); return; }
          void saveKey(id, provider, val, input);
        };
        input.addEventListener('keydown', event => {
          if (event.key === 'Enter') { event.preventDefault(); submit(); }
        });
        input.addEventListener('blur', flushPendingRedraw);
        return [
          input,
          button('Save', submit),
          saved ? el('button', { type: 'button', class: 'btn btn-danger', onclick: () => saveKey(id, provider, '', input) }, 'Remove') : null,
        ].filter(Boolean);
      },
    };
  }

  // ---- Main sections renderer ----------------------------------------------------------------------------------------
  function buildSections() {
    if (isVisible()) startPointerTracking();
    const s = status.settings;
    const keys = status.keys || {};
    const models = Array.isArray(status.models) ? status.models : [];
    const downloads = downloadMapOf(status);
    const caps = mediaCapabilities();
    const hasApple = Boolean(caps.appleSpeech);
    const app = nativeMedia();

    const engineOptions = [
      ['local', 'Local (on-device)'],
      ...(hasApple
        ? [['apple', 'Apple Speech (macOS)']]
        : s.engine === 'apple'
          ? [['apple', 'Apple Speech (Mac only)']]
          : []),
      ['cloud', 'Cloud API (BYOK)'],
      ['command', 'Custom command'],
    ];
    const currentEngine = engineOptions.some(([id]) => id === s.engine) ? s.engine : 'local';

    const fallbackOptions = [
      ...(currentEngine !== 'apple' && hasApple
        ? [['apple', 'Apple Speech']]
        : currentEngine !== 'apple' && s.fallback === 'apple'
          ? [['apple', 'Apple Speech (Mac only)']]
          : []),
      ...(currentEngine !== 'local' ? [['local', 'Local']] : []),
      ['none', 'None'],
    ];
    const currentFallback = fallbackOptions.some(([id]) => id === s.fallback) ? s.fallback : 'none';

    const out = [];

    // ======== Section 1: Input & Shortcut ===========================================================================
    const inputRows = [];
    inputRows.push({
      id: 'voice-microphone',
      title: 'Microphone',
      keywords: 'voice microphone audio input device recording dictation',
      controls: () => {
        if (!app) {
          return button('Choose…', () => chooseMicrophone().catch(error => rowOf('voice-microphone')?.showError(error.message)));
        }
        const saved = String(poly.store.get('media-microphone', ''));
        const list = Array.isArray(microphones) ? microphones : [];
        const options = [['', 'System default'], ...list.map(item => [String(item.id), item.name || String(item.id)])];
        if (saved && !list.some(item => String(item.id) === saved)) options.push([saved, 'Disconnected microphone']);
        return select(options, saved, value => prefer('media-microphone', value), 'Microphone');
      },
    });

    const currentMode = (() => {
      const v = poly.store.get('media-dictation-mode', 'auto');
      return v === 'hold' || v === 'toggle' || v === 'auto' ? v : 'auto';
    })();
    inputRows.push({
      id: 'voice-shortcut-mode',
      title: 'Shortcut behavior',
      hint: poly.commands.keyLabel('media.dictation'),
      keywords: 'voice dictation shortcut hold tap toggle auto push to talk keybinding',
      controls: () => [
        select(SHORTCUT_MODES, currentMode, value => {
          prefer('media-dictation-mode', value);
          redraw();
        }, 'Shortcut behavior'),
        button('Change shortcut…', () => poly.settings.open('keys', 'key:media.dictation')),
      ],
    });

    inputRows.push({
      id: 'voice-auto-send',
      title: 'Auto-send after dictation',
      tip: 'Sends the message once dictation, and any AI cleanup, is done; never after a cancel or an error',
      keywords: 'voice dictation auto send submit enter message automatically',
      controls: () => toggle(
        poly.store.get('voice-auto-send', false) === true,
        'Auto-send after dictation',
        checked => prefer('voice-auto-send', checked),
      ),
    });

    const langOptions = LANGUAGES.some(([code]) => code === (s.language || ''))
      ? LANGUAGES
      : [...LANGUAGES, [s.language, s.language]];
    inputRows.push({
      id: 'voice-language',
      title: 'Language',
      tip: 'Picking one is faster and more accurate than Auto-detect',
      keywords: 'voice dictation speech language locale auto-detect',
      controls: () => select(langOptions, s.language || '', value => {
        void patchSettings('voice-language', { language: value });
      }, 'Dictation language'),
    });

    if (hasApple && (currentEngine === 'apple' || currentFallback === 'apple')) {
      inputRows.push({
        id: 'voice-noise-reduction',
        title: 'Reduce background noise',
        tip: 'Apple Speech only. For noisy rooms: it can soften speech on a quiet microphone.',
        keywords: 'voice noise reduction cancellation isolation microphone dictation apple',
        controls: () => toggle(
          poly.store.get('media-noise-reduction', false) === true,
          'Reduce background noise',
          checked => prefer('media-noise-reduction', checked),
        ),
      });
    }

    out.push({ heading: 'Input & Shortcut', rows: inputRows });

    // ======== Section 2: Transcription Engine =======================================================================
    const engineRows = [];

    engineRows.push({
      id: 'voice-engine',
      title: 'Engine',
      hint: currentEngine === 'cloud' ? 'Audio is sent to this provider'
        : currentEngine === 'apple' && !hasApple ? 'Works only in the Mac app' : '',
      keywords: 'voice transcription engine stt local whisper parakeet apple speech cloud api byok custom command',
      controls: () => select(engineOptions, currentEngine, nextEngine => {
        const patch = { engine: nextEngine };
        if (s.fallback === nextEngine) {
          patch.fallback = nextEngine === 'apple' ? 'local' : (hasApple ? 'apple' : 'none');
        }
        void patchSettings('voice-engine', patch);
      }, 'Transcription engine'),
    });

    engineRows.push({
      id: 'voice-fallback',
      title: 'Fallback engine',
      tip: 'Used when the engine fails or has no model',
      keywords: 'voice fallback backup engine apple local none',
      controls: () => select(fallbackOptions, currentFallback, nextFallback => {
        void patchSettings('voice-fallback', { fallback: nextFallback });
      }, 'Fallback engine'),
    });

    // ---- Conditional: Cloud API engine -----------------------------------------------------------------------------
    if (currentEngine === 'cloud') {
      const providerId = STT_CLOUD_PROVIDERS[s.cloudProvider] ? s.cloudProvider : 'openai';
      const meta = STT_CLOUD_PROVIDERS[providerId];
      engineRows.push({
        id: 'voice-cloud-provider',
        title: 'Provider',
        keywords: 'voice cloud stt provider openai groq deepgram aqua gemini openrouter custom',
        controls: () => select(
          Object.entries(STT_CLOUD_PROVIDERS).map(([id, info]) => [id, info.label]),
          providerId,
          value => { void patchSettings('voice-cloud-provider', { cloudProvider: value, cloudModel: '' }); },
          'Cloud transcription provider',
        ),
      });

      engineRows.push(apiKeyRow({
        id: 'voice-cloud-key',
        title: 'API key',
        keywords: `voice cloud api key secret ${providerId}`,
        provider: providerId,
        saved: Boolean(keys[providerId]),
        placeholder: meta.keyHint,
      }));

      engineRows.push(textInputRow({
        id: 'voice-cloud-model',
        title: 'Model',
        hint: meta.hint,
        keywords: 'voice cloud stt model name',
        value: s.cloudModel || '',
        placeholder: meta.placeholder,
        onCommit: value => patchSettings('voice-cloud-model', { cloudModel: value }),
      }));

      if (providerId === 'custom') {
        engineRows.push(textInputRow({
          id: 'voice-cloud-url',
          title: 'Base URL',
          keywords: 'voice cloud custom base url endpoint',
          value: s.cloudBaseUrl || '',
          placeholder: 'https://api.example.com/v1',
          className: 'voice-url-input',
          onCommit: value => patchSettings('voice-cloud-url', { cloudBaseUrl: value }),
        }));
      }
    }

    // ---- Conditional: Custom command engine ------------------------------------------------------------------------
    if (currentEngine === 'command') {
      engineRows.push(textInputRow({
        id: 'voice-custom-command',
        title: 'Command',
        hint: 'Use {audio} where the recorded WAV path should be inserted',
        keywords: 'voice custom stt command cli whisper-cli script',
        value: s.customCommand || '',
        placeholder: 'whisper-cli -m ~/models/ggml-base.bin -f {audio} -nt',
        className: 'voice-url-input',
        onCommit: value => patchSettings('voice-custom-command', { customCommand: value }),
      }));

      engineRows.push({
        id: 'voice-custom-timeout',
        title: 'Timeout',
        keywords: 'voice custom command timeout seconds',
        controls: () => {
          const currentSec = Number(s.customTimeoutSec) || 30;
          const input = el('input', {
            type: 'number',
            class: 'input voice-num-input',
            min: '5',
            max: '300',
            value: String(currentSec),
            'aria-label': 'Custom command timeout in seconds',
          });
          input.addEventListener('change', () => {
            const next = Math.min(300, Math.max(5, Math.round(Number(input.value) || currentSec)));
            input.value = String(next);
            void patchSettings('voice-custom-timeout', { customTimeoutSec: next });
          });
          return el('span', { class: 'settings-number' }, input, el('span', { class: 'settings-unit' }, 'sec'));
        },
      });
    }

    // ---- Conditional: Local engine (primary or fallback) -----------------------------------------------------------
    if (currentEngine === 'local' || currentFallback === 'local') {
      const anyInstalled = models.some(m => m.installed);
      engineRows.push({
        id: 'voice-local-models',
        title: 'Local speech models',
        keywords: 'voice local speech model gguf whisper parakeet download delete active streaming',
        body: () => {
          if (!models.length) return el('p', { class: 'settings-empty' }, 'No local models are cataloged.');
          return el('div', { class: 'voice-models' }, ...models.map(model => {
            const dl = downloads[model.id] || null;
            const isActive = Boolean(model.installed && s.localModelId === model.id);
            const isBusy = busyModels.has(model.id);
            const isLinked = Boolean(model.reusedFrom || model.custom);
            const isDownloading = Boolean(dl && (dl.state === 'downloading' || dl.state === 'verifying'));
            const dlError = downloadErrors.get(model.id) || (dl?.state === 'error' ? (dl.error || 'Download failed.') : '');

            const badgeItems = [];
            const seenBadges = new Set();
            const pushBadge = (label, cls = '') => {
              const key = label.toLowerCase();
              if (seenBadges.has(key)) return;
              seenBadges.add(key);
              badgeItems.push(el('span', { class: `badge${cls ? ` ${cls}` : ''}` }, label));
            };
            if (isActive) pushBadge('Active', 'voice-badge-active');
            if (model.recommended) pushBadge('Recommended', 'voice-badge-rec');
            if (model.supportsStreaming) pushBadge('Live', 'voice-badge-live');
            if (isLinked) pushBadge('Linked');

            const metaParts = [formatBytes(model.size), model.languageSummary].filter(Boolean);

            let rightNode;
            if (isDownloading) {
              const { pct, label } = formatDownloadProgress(dl);
              rightNode = el('div', { class: 'voice-model-actions voice-progress-wrap', dataset: { voiceDl: model.id } },
                el('div', { class: 'voice-progress-col' },
                  el('div', { class: 'voice-progress-bar' },
                    el('div', { class: 'voice-progress-fill', style: { width: `${pct}%` } })),
                  el('span', { class: 'voice-progress-text' }, label)),
                button('Cancel', () => runModelAction('/api/speech/models/cancel', { modelId: model.id }, model.id)));
            } else if (model.installed) {
              rightNode = el('div', { class: 'voice-model-actions' },
                !isActive ? button('Use', () => patchSettings('voice-local-models', { localModelId: model.id }), { disabled: isBusy }) : null,
                el('button', {
                  type: 'button',
                  class: 'btn btn-danger',
                  disabled: isBusy,
                  onclick: () => runModelAction('/api/speech/models/delete', { modelId: model.id }, model.id, isLinked ? 'Model unlinked' : 'Model deleted'),
                }, isLinked ? 'Unlink' : 'Delete'));
            } else {
              rightNode = el('div', { class: 'voice-model-actions' },
                el('button', {
                  type: 'button',
                  class: `btn${!anyInstalled && model.recommended ? ' btn-primary' : ''}`,
                  disabled: isBusy,
                  onclick: () => { void startModelDownload(model); },
                }, dlError ? 'Retry' : 'Download'));
            }

            return el('div', { class: `voice-model-row${isActive ? ' is-active' : ''}` },
              el('div', { class: 'voice-model-info' },
                el('div', { class: 'voice-model-head' },
                  el('span', { class: 'voice-model-name', title: model.description || null }, model.name || model.id),
                  ...badgeItems),
                metaParts.length ? el('div', { class: 'voice-model-meta' }, metaParts.join(' · ')) : null,
                dlError ? el('div', { class: 'setting-error' }, dlError) : null),
              rightNode);
          }));
        },
      });

      engineRows.push({
        id: 'voice-local-link',
        title: 'Use existing GGUF model',
        keywords: 'voice link existing gguf local model file path handy huggingface',
        body: () => {
          const input = el('input', {
            type: 'text',
            class: 'input voice-link-input',
            value: linkPathDraft,
            placeholder: '/path/to/model.gguf',
            autocomplete: 'off',
            spellcheck: 'false',
            'aria-label': 'Path to existing GGUF model file',
          });
          input.addEventListener('input', () => { linkPathDraft = input.value; });
          input.addEventListener('keydown', event => {
            if (event.key === 'Enter') { event.preventDefault(); void linkModel(input.value); }
          });
          input.addEventListener('blur', flushPendingRedraw);
          const browseBtn = poly.app.native ? button('Browse…', async () => {
            try {
              const paths = await poly.app.pickFiles();
              if (paths?.length) {
                linkPathDraft = paths[0];
                input.value = paths[0];
              }
            } catch (error) {
              rowOf('voice-local-link')?.showError(error?.message || String(error));
            }
          }) : null;
          return el('div', { class: 'voice-inline-form' },
            input,
            browseBtn,
            button('Link', () => linkModel(input.value)));
        },
      });

      const hwDetected = backendLabel(status.hardwareBackends);
      const vadInstalled = Boolean(status.sileroVad?.installed);
      engineRows.push({
        id: 'voice-local-advanced',
        title: 'Advanced local options',
        untitled: true,
        keywords: 'voice advanced silero vad silence filter live preview streaming hardware metal gpu cpu unload idle model',
        body: () => {
          const details = el('details', { class: 'voice-advanced', open: localAdvancedOpen });
          details.addEventListener('toggle', () => { localAdvancedOpen = details.open; });

          const line = (name, tip, control, hint = '') => el('div', { class: 'voice-subrow' },
            el('div', { class: 'setting-text' }, el('span', { class: 'setting-name', title: tip }, name), hint ? el('span', { class: 'setting-hint' }, hint) : null),
            el('div', { class: 'setting-control' }, control));
          const save = patch => void patchSettings('voice-local-advanced', patch);
          const inner = el('div', { class: 'voice-advanced-list' },
            line('Filter silence (Silero VAD)', 'Skips silence, which can make a model invent words',
              toggle(s.vad !== false, 'Filter silence (Silero VAD)', checked => save({ vad: checked })), vadInstalled ? 'Installed' : ''),
            line('Live preview while speaking', 'With models marked Live',
              toggle(s.streaming !== false, 'Live preview while speaking', checked => save({ streaming: checked }))),
            line('Hardware', null,
              select([['auto', 'Auto (Metal GPU → CPU)'], ['gpu', 'Metal GPU'], ['cpu', 'CPU only']], s.hardware || 'auto',
                value => save({ hardware: value }), 'Hardware acceleration'), hwDetected ? `Detected: ${hwDetected}` : ''),
            line('Unload idle model', 'Frees its memory between dictations',
              select(UNLOAD_OPTIONS, String(s.unloadMinutes ?? 5), value => save({ unloadMinutes: Number(value) }), 'Unload idle model')));

          details.append(el('summary', { class: 'voice-advanced-summary' }, 'Advanced local options'), inner);
          return details;
        },
      });
    }

    out.push({ heading: 'Transcription Engine', rows: engineRows });

    // ======== Section 3: Recognition & Cleanup ======================================================================
    const cleanup = s.cleanup || {};
    const recognitionRows = [];

    recognitionRows.push({
      id: 'voice-remove-fillers',
      title: 'Remove filler words',
      tip: 'Strips um, uh, ah, hmm and repeated stutters',
      keywords: 'voice filler words um uh ah hmm stutters clean strip',
      controls: () => toggle(s.removeFillers !== false, 'Remove filler words', checked => {
        void patchSettings('voice-remove-fillers', { removeFillers: checked });
      }),
    });

    recognitionRows.push({
      id: 'voice-project-context',
      title: 'Use active project context',
      tip: 'Helps it spell the names of your project, open tabs and changed files, and follow your draft',
      keywords: 'voice project context biasing files tabs draft symbols',
      controls: () => toggle(s.includeProjectContext !== false, 'Use active project context', checked => {
        void patchSettings('voice-project-context', { includeProjectContext: checked });
      }),
    });

    const dictionary = Array.isArray(s.dictionary) ? s.dictionary : [];
    recognitionRows.push({
      id: 'voice-dictionary',
      title: 'Personal dictionary',
      keywords: 'voice dictionary vocabulary custom words terms aliases spelling jargon',
      body: () => {
        const termInput = el('input', {
          type: 'text',
          class: 'input voice-dict-term-input',
          value: dictTermDraft,
          placeholder: 'Term (e.g. SpeechAnalyzer)',
          autocomplete: 'off',
          'aria-label': 'Dictionary term',
        });
        const aliasesInput = el('input', {
          type: 'text',
          class: 'input voice-dict-aliases-input',
          value: dictAliasesDraft,
          placeholder: 'Aliases, comma-separated (optional)',
          autocomplete: 'off',
          'aria-label': 'Dictionary aliases',
        });
        termInput.addEventListener('input', () => { dictTermDraft = termInput.value; });
        aliasesInput.addEventListener('input', () => { dictAliasesDraft = aliasesInput.value; });
        termInput.addEventListener('blur', flushPendingRedraw);
        aliasesInput.addEventListener('blur', flushPendingRedraw);

        const addEntry = () => {
          const term = termInput.value.trim();
          if (!term) { rowOf('voice-dictionary')?.showError('Enter a term to add.'); return; }
          const aliases = aliasesInput.value.split(',').map(v => v.trim()).filter(Boolean);
          const liveDict = Array.isArray(status?.settings?.dictionary) ? status.settings.dictionary : [];
          const next = liveDict.filter(item => String(item.term || '').toLowerCase() !== term.toLowerCase());
          next.push(aliases.length ? { term, aliases } : { term });
          dictTermDraft = '';
          dictAliasesDraft = '';
          void patchSettings('voice-dictionary', { dictionary: next }, { force: true });
        };
        const onEnter = event => { if (event.key === 'Enter') { event.preventDefault(); addEntry(); } };
        termInput.addEventListener('keydown', onEnter);
        aliasesInput.addEventListener('keydown', onEnter);

        const removeEntry = term => {
          const liveDict = Array.isArray(status?.settings?.dictionary) ? status.settings.dictionary : [];
          const next = liveDict.filter(item => item.term !== term);
          void patchSettings('voice-dictionary', { dictionary: next }, { force: true });
        };

        return el('div', { class: 'voice-dict-wrap' },
          dictionary.length ? el('div', { class: 'voice-dict-list' }, ...dictionary.map(entry => {
            const aliases = Array.isArray(entry.aliases) ? entry.aliases.filter(Boolean) : [];
            return el('span', { class: 'voice-dict-chip' },
              el('span', { class: 'voice-dict-term' }, entry.term),
              aliases.length ? el('span', { class: 'voice-dict-aliases' }, `← ${aliases.join(', ')}`) : null,
              el('button', {
                type: 'button',
                class: 'voice-dict-remove',
                'aria-label': `Remove ${entry.term}`,
                title: `Remove ${entry.term}`,
                onclick: () => removeEntry(entry.term),
              }, icon('close')));
          })) : null,
          el('div', { class: 'voice-inline-form' },
            termInput,
            aliasesInput,
            button('Add', addEntry)));
      },
    });

    recognitionRows.push({
      id: 'voice-cleanup-enabled',
      title: 'AI cleanup',
      tip: 'A model fixes punctuation, numbers, self-corrections and misheard terms before the text goes in. Skipped or failed, the words go in as heard.',
      keywords: 'voice ai cleanup llm polish grammar punctuation self-corrections opt-in',
      controls: () => toggle(Boolean(cleanup.enabled), 'AI cleanup', checked => {
        void patchSettings('voice-cleanup-enabled', { cleanup: { enabled: checked } });
      }),
    });

    if (cleanup.enabled) {
      const agents = Array.isArray(poly.state.agents) ? poly.state.agents : [];
      const agentInfo = id => agents.find(a => a.id === id);
      const claudeInstalled = agentInfo('claude')?.installed;
      const codexInstalled = agentInfo('codex')?.installed;
      const cleanupProviderOptions = [
        ['claude', `Claude Code${claudeInstalled === false ? ' — not installed' : ''}`],
        ['codex', `Codex${codexInstalled === false ? ' — not installed' : ''}`],
        ['cloud', 'Cloud / Local API'],
        ['command', 'Custom command'],
      ];
      const cleanupProvider = cleanupProviderOptions.some(([id]) => id === cleanup.provider) ? cleanup.provider : 'claude';

      recognitionRows.push({
        id: 'voice-cleanup-provider',
        title: 'Cleanup provider',
        keywords: 'voice cleanup provider claude codex cloud ollama custom command',
        controls: () => select(cleanupProviderOptions, cleanupProvider, value => {
          void patchSettings('voice-cleanup-provider', { cleanup: { provider: value, model: '' } });
        }, 'Cleanup provider'),
      });

      if (cleanupProvider === 'claude' || cleanupProvider === 'codex') {
        const placeholder = cleanupProvider === 'claude' ? 'haiku' : 'default';
        recognitionRows.push(textInputRow({
          id: 'voice-cleanup-model',
          title: 'Cleanup model',
          keywords: 'voice cleanup model claude haiku codex',
          value: cleanup.model || '',
          placeholder,
          onCommit: value => patchSettings('voice-cleanup-model', { cleanup: { model: value } }),
        }));
      }

      if (cleanupProvider === 'cloud') {
        const cProv = CLEANUP_CLOUD_PROVIDERS[cleanup.cloudProvider] ? cleanup.cloudProvider : 'groq';
        const cMeta = CLEANUP_CLOUD_PROVIDERS[cProv];
        const cleanupKeyProvider = cProv === 'custom' ? 'custom-cleanup' : cProv;
        recognitionRows.push({
          id: 'voice-cleanup-cloud-provider',
          title: 'API provider',
          keywords: 'voice cleanup api provider groq openai gemini anthropic openrouter ollama custom',
          controls: () => select(
            Object.entries(CLEANUP_CLOUD_PROVIDERS).map(([id, info]) => [id, info.label]),
            cProv,
            value => { void patchSettings('voice-cleanup-cloud-provider', { cleanup: { cloudProvider: value, model: '' } }); },
            'Cleanup API provider',
          ),
        });

        recognitionRows.push(apiKeyRow({
          id: 'voice-cleanup-cloud-key',
          title: 'Cleanup API key',
          keywords: `voice cleanup api key secret ${cProv}`,
          provider: cleanupKeyProvider,
          saved: Boolean(keys[cleanupKeyProvider]),
          placeholder: cMeta.keyHint,
        }));

        recognitionRows.push(textInputRow({
          id: 'voice-cleanup-model',
          title: 'Cleanup model',
          hint: cMeta.hint,
          keywords: 'voice cleanup cloud model',
          value: cleanup.model || '',
          placeholder: cMeta.placeholder,
          onCommit: value => patchSettings('voice-cleanup-model', { cleanup: { model: value } }),
        }));

        if (cProv === 'custom') {
          recognitionRows.push(textInputRow({
            id: 'voice-cleanup-cloud-url',
            title: 'Base URL',
            keywords: 'voice cleanup custom base url ollama endpoint',
            value: cleanup.cloudBaseUrl || '',
            placeholder: 'http://127.0.0.1:11434/v1',
            className: 'voice-url-input',
            onCommit: value => patchSettings('voice-cleanup-cloud-url', { cleanup: { cloudBaseUrl: value } }),
          }));
        }
      }

      if (cleanupProvider === 'command') {
        recognitionRows.push(textInputRow({
          id: 'voice-cleanup-command',
          title: 'Cleanup command',
          hint: 'Reads JSON on stdin and prints cleaned text to stdout',
          keywords: 'voice cleanup custom command script stdin stdout',
          value: cleanup.customCommand || '',
          placeholder: 'python3 ~/bin/clean-dictation.py',
          className: 'voice-url-input',
          onCommit: value => patchSettings('voice-cleanup-command', { cleanup: { customCommand: value } }),
        }));
      }

      recognitionRows.push(textInputRow({
        id: 'voice-cleanup-cue',
        title: 'Correction cue',
        tip: 'Said aloud, drops the clause before it',
        keywords: 'voice cleanup correction cue scratch that undo phrase',
        value: cleanup.correctionCue || '',
        placeholder: 'scratch that',
        onCommit: value => patchSettings('voice-cleanup-cue', { cleanup: { correctionCue: value } }),
      }));

      recognitionRows.push({
        id: 'voice-cleanup-advanced',
        title: 'Custom cleanup instructions',
        untitled: true,
        keywords: 'voice cleanup custom prompt instructions system timeout reset',
        body: () => {
          const details = el('details', { class: 'voice-advanced', open: cleanupAdvancedOpen });
          details.addEventListener('toggle', () => { cleanupAdvancedOpen = details.open; });

          const defaultInstr = status.defaultCleanupInstructions || '';
          const textarea = el('textarea', {
            class: 'input voice-instructions',
            rows: '4',
            placeholder: defaultInstr || 'Custom instructions for AI cleanup…',
            'aria-label': 'Custom cleanup instructions',
          }, cleanup.instructions || '');
          textarea.addEventListener('blur', () => {
            const next = textarea.value.trim();
            if (next === (cleanup.instructions || '').trim()) { flushPendingRedraw(); return; }
            void patchSettings('voice-cleanup-advanced', { cleanup: { instructions: next } });
          });

          const timeoutSec = Number(cleanup.timeoutSec) || 15;
          const timeoutInput = el('input', {
            type: 'number',
            class: 'input voice-num-input',
            min: '3',
            max: '120',
            value: String(timeoutSec),
            'aria-label': 'AI cleanup timeout in seconds',
          });
          timeoutInput.addEventListener('change', () => {
            const next = Math.min(120, Math.max(3, Math.round(Number(timeoutInput.value) || timeoutSec)));
            timeoutInput.value = String(next);
            void patchSettings('voice-cleanup-advanced', { cleanup: { timeoutSec: next } });
          });

          const hasCustom = Boolean((cleanup.instructions || '').trim());
          const inner = el('div', { class: 'voice-advanced-list' },
            el('div', { class: 'voice-instructions-wrap' },
              el('div', { class: 'voice-instructions-head' },
                el('span', { class: 'setting-name' }, 'Cleanup instructions'),
                hasCustom ? button('Reset to default', () => patchSettings('voice-cleanup-advanced', { cleanup: { instructions: '' } })) : null),
              textarea),
            el('div', { class: 'voice-subrow' },
              el('div', { class: 'setting-text' },
                el('span', { class: 'setting-name', title: 'Past it, the words go in as heard' }, 'Timeout')),
              el('div', { class: 'setting-control' },
                el('span', { class: 'settings-number' }, timeoutInput, el('span', { class: 'settings-unit' }, 'sec')))));

          details.append(el('summary', { class: 'voice-advanced-summary' }, 'Custom cleanup instructions & timeout'), inner);
          return details;
        },
      });
    }

    out.push({ heading: 'Recognition & Cleanup', rows: recognitionRows });

    // ======== Section 4: Test Dictation =============================================================================
    const showTestBody = Boolean(testPreview || testError || testResult);
    out.push({
      heading: 'Test Dictation',
      rows: [{
        id: 'voice-test',
        title: 'Test dictation',
        keywords: 'voice test dictation microphone sample latency preview check',
        controls: () => {
          if (testState === 'recording') {
            testLevelNode = el('span', { class: 'voice-test-level', 'aria-hidden': 'true' },
              ...Array.from({ length: TEST_BARS }, () => el('i')));
            updateTestMeterDom();
            return [
              testLevelNode,
              el('button', { type: 'button', class: 'btn btn-danger', onclick: () => stopTest() }, 'Stop & transcribe'),
              button('Cancel', () => cancelTest()),
            ];
          }
          testLevelNode = null;
          if (testState === 'starting') return button('Starting…', () => {}, { disabled: true });
          if (testState === 'transcribing') return button('Transcribing…', () => {}, { disabled: true });
          if (testState === 'cleaning') {
            return [
              el('span', { class: 'setting-hint' }, 'Cleaning up…'),
              button('Skip', () => testSkipFn?.()),
            ];
          }
          return el('button', {
            type: 'button',
            class: 'btn btn-primary',
            disabled: !caps.dictation,
            onclick: () => startTest(),
          }, 'Record test');
        },
        ...(showTestBody ? {
          body: () => {
            const parts = [];
            if (testPreview) {
              testPreviewNode = el('div', { class: 'voice-test-preview', 'aria-live': 'polite' }, testPreview);
              parts.push(testPreviewNode);
            } else {
              testPreviewNode = null;
            }
            if (testError) {
              parts.push(el('div', { class: 'setting-error' }, testError));
            }
            if (testResult) {
              const engineName = formatEngineLabel(testResult.engine);
              const engineDisplay = testResult.usedFallback ? `${engineName} (fallback)` : engineName;
              const latencyParts = [];
              if (Number.isFinite(testResult.totalMs)) latencyParts.push(`${testResult.totalMs} ms`);
              const tMs = testResult.timings?.transcribeMs;
              const cMs = testResult.timings?.cleanupMs;
              if (Number.isFinite(tMs) && Number.isFinite(cMs) && cMs > 0) {
                latencyParts.push(`transcribe ${tMs} ms · cleanup ${cMs} ms`);
              }
              const finalText = String(testResult.text || '').trim();
              const rawText = String(testResult.rawText || '').trim();
              const changed = Boolean(rawText && rawText !== finalText);

              parts.push(el('div', { class: 'voice-test-result' },
                el('div', { class: 'voice-test-meta' },
                  el('span', { class: 'voice-test-engine' }, engineDisplay),
                  latencyParts.length ? el('span', { class: 'voice-test-latency' }, latencyParts.join(' · ')) : null,
                  testResult.cleaned ? el('span', { class: 'badge voice-badge-ok' }, 'AI cleaned') : null),
                el('div', { class: 'voice-test-block' },
                  el('span', { class: 'voice-test-label' }, 'Final text'),
                  el('div', { class: 'voice-test-text' }, finalText || '(No speech recognized)')),
                changed ? el('div', { class: 'voice-test-block' },
                  el('span', { class: 'voice-test-label' }, 'Raw text'),
                  el('div', { class: 'voice-test-raw' }, rawText)) : null,
                testResult.cleanupError ? el('div', { class: 'voice-test-warn' }, `AI cleanup skipped: ${testResult.cleanupError}`) : null,
                testResult.warning ? el('div', { class: 'voice-test-warn' }, testResult.warning) : null));
            }
            return el('div', { class: 'voice-test-body' }, ...parts);
          },
        } : {}),
      }],
    });

    return out;
  }

  function page() {
    if (status?.settings) return buildSections();
    return [{
      rows: [{
        id: 'voice-loading',
        title: 'Voice',
        hint: loadError ? '' : 'Loading voice settings…',
        ...(loadError ? { warning: loadError, controls: () => button('Retry', () => read()) } : {}),
        keywords: 'voice dictation speech microphone parakeet whisper qwen groq deepgram gemini aqua ollama gguf fallback silero vad streaming cleanup filler dictionary noise shortcut auto send test',
      }],
    }];
  }

  // Static searchable rows for ⌘K quick search so every Voice setting is discoverable before Settings › Voice opens.
  function searchRows() {
    return [
      { row: 'voice-microphone', title: 'Microphone', keywords: 'voice dictation microphone audio input device' },
      { row: 'voice-shortcut-mode', title: 'Shortcut behavior', keywords: 'voice dictation shortcut auto hold tap toggle push to talk' },
      { row: 'voice-auto-send', title: 'Auto-send after dictation', keywords: 'voice dictation auto send submit enter message automatically' },
      { row: 'voice-language', title: 'Dictation language', keywords: 'voice dictation speech language locale auto-detect' },
      ...(mediaCapabilities().appleSpeech ? [{ row: 'voice-noise-reduction', title: 'Reduce background noise', keywords: 'voice noise reduction isolation microphone dictation apple' }] : []),
      { row: 'voice-engine', title: 'Transcription engine', keywords: 'voice dictation speech engine local apple cloud api custom command stt' },
      { row: 'voice-fallback', title: 'Fallback engine', keywords: 'voice dictation fallback engine apple local' },
      { row: 'voice-local-models', title: 'Speech models', keywords: 'voice local speech model gguf whisper parakeet download' },
      { row: 'voice-remove-fillers', title: 'Remove filler words', keywords: 'voice dictation filler words um uh ah hmm stutters' },
      { row: 'voice-project-context', title: 'Use active project context', keywords: 'voice dictation project context tabs filenames' },
      { row: 'voice-dictionary', title: 'Personal dictionary', keywords: 'voice dictation personal dictionary vocabulary terms aliases' },
      { row: 'voice-cleanup-enabled', title: 'AI cleanup', keywords: 'voice dictation ai cleanup llm polish grammar punctuation' },
      { row: 'voice-test', title: 'Test dictation', keywords: 'voice test dictation microphone sample latency' },
    ];
  }

  return { page, read, onLeave, onEvent, searchRows };
}
