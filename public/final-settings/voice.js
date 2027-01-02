// Settings › Voice: logical 4-section configuration for dictation input & shortcut,
// transcription engine (local GPU/CPU models, Apple Speech, cloud BYOK, custom command),
// recognition & opt-in AI cleanup (filler removal, project context, dictionary, LLM cleanup),
// and inline Test Dictation.
import { poly, shell } from '../core.js';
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

function formatEngineLabel(rawEngine, localLabel) {
  const value = String(rawEngine || '');
  if (!value) return 'Unknown';
  if (value === 'local' || value.startsWith('local:')) return localLabel;
  if (ENGINE_LABELS[value]) return ENGINE_LABELS[value];
  if (value.startsWith('cloud:')) {
    const sub = value.slice(6);
    return ENGINE_LABELS[sub] || sub;
  }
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

  let localAdvancedOpen = false;
  let cleanupAdvancedOpen = false;
  let linkPathDraft = '';
  let hfRepoDraft = '';
  let hfInstalling = false;
  let hfError = '';
  let dictTermDraft = '';
  let dictAliasesDraft = '';
  let busyModels = new Set();
  const downloadErrors = new Map();
  const requestedCliModels = new Set();
  const customCleanupModelTargets = new Set();

  poly.on('models', agent => {
    if (isVisible() && (agent === 'claude' || agent === 'codex')) draw();
  });
  poly.on('lists', () => {
    if (isVisible() && status?.settings?.cleanup?.enabled) draw();
  });

  function ensureCliModels(agent) {
    if (agent !== 'claude' && agent !== 'codex') return;
    if (!poly.models?.read) return;
    const existing = poly.models.list?.(agent);
    if (existing?.models?.length) return;
    if (requestedCliModels.has(agent)) return;
    requestedCliModels.add(agent);
    poly.models.read(agent).catch(() => {});
  }

  // Inline test dictation state
  let testCapture = null;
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
    testCapture?.abort();
    testCapture = null;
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
    if (closing) {
      ++ticket;
      status = null;
      loadError = null;
      microphones = null;
      busyModels.clear();
      downloadErrors.clear();
      requestedCliModels.clear();
      customCleanupModelTargets.clear();
      hfError = '';
      testResult = null;
      testError = '';
    }
  }

  async function read() {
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
      if (status.settings?.cleanup?.enabled) {
        const prov = status.settings.cleanup.provider;
        if (prov === 'claude' || prov === 'codex') ensureCliModels(prov);
      }
    } catch (error) {
      if (current !== ticket) return;
      loadError = error?.message || 'Voice settings could not be read.';
    }
    draw();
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
      if (isVisible()) draw();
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
      draw({ force });
      return true;
    } catch (error) {
      const errMsg = error?.message || String(error);
      draw({ force });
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
      draw({ force: true });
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
      draw();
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
    draw();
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
      draw();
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
      draw({ force: true });
    } catch (error) {
      rowOf('voice-local-link')?.showError(error?.message || String(error));
    }
  }

  async function installHuggingFaceModel(repoValue) {
    const trimmed = String(repoValue || '').trim();
    if (!trimmed) {
      hfError = 'Enter a Hugging Face repo ID (org/repo) or huggingface.co URL.';
      draw({ force: true });
      return;
    }
    hfInstalling = true;
    hfError = '';
    draw({ force: true });
    try {
      const installed = await poly.post('/api/speech/models/download-hf', { repo: trimmed });
      hfRepoDraft = '';
      hfError = '';
      await read();
      tell(`${installed?.name || trimmed} downloaded`);
    } catch (error) {
      const msg = error?.message || String(error);
      if (!/cancel/i.test(msg)) hfError = msg;
      await read();
    } finally {
      hfInstalling = false;
      draw({ force: true });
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
    testCapture?.abort();
    testCapture = new AbortController();
    const { signal } = testCapture;
    // Phone Back returns to the list without closing Settings or selecting another section.
    shell.phonePage?.signal.addEventListener('abort', cancelTest, { once: true, signal });
    testError = '';
    testResult = null;
    testPreview = '';
    testLevels = [];
    testState = 'starting';
    syncTestEscape();
    draw({ force: true });
    try {
      const media = await import('../media.js');
      if (signal.aborted) return;
      const ctrl = await media.startTestDictation({
        signal,
        onState: next => {
          if (signal.aborted) return;
          testState = next;
          syncTestEscape();
          if (next !== 'recording') testLevels = [];
          draw({ force: true });
        },
        onLevel: rms => {
          if (signal.aborted) return;
          testLevels = [...testLevels, rms].slice(-TEST_BARS);
          updateTestMeterDom();
        },
        onPreview: text => {
          if (signal.aborted) return;
          testPreview = String(text || '').trim();
          if (testPreviewNode && testPreviewNode.isConnected) {
            testPreviewNode.textContent = testPreview;
            testPreviewNode.hidden = !testPreview;
          } else if (testPreview) {
            draw({ force: true });
          }
        },
        onRegisterSkip: fn => {
          if (signal.aborted) {
            if (typeof fn === 'function') fn();
            return;
          }
          testSkipFn = fn;
          syncTestEscape();
        },
      });
      if (signal.aborted) {
        if (ctrl) void ctrl.cancel().catch(() => {});
        return;
      }
      if (!ctrl) {
        testState = 'idle';
        syncTestEscape();
        draw({ force: true });
        return;
      }
      testController = ctrl;
      syncTestEscape();
    } catch (error) {
      if (signal.aborted) return;
      testController = null;
      testSkipFn = null;
      testState = 'idle';
      syncTestEscape();
      testError = error?.message || String(error);
      draw({ force: true });
    }
  }

  async function stopTest() {
    const ctrl = testController;
    if (!ctrl) return;
    const { signal } = testCapture;
    testController = null;
    try {
      const res = await ctrl.stop();
      if (signal.aborted) return;
      if (res) testResult = res;
    } catch (error) {
      if (signal.aborted) return;
      testError = error?.message || String(error);
    } finally {
      if (!signal.aborted) {
        testSkipFn = null;
        testState = 'idle';
        syncTestEscape();
        testLevels = [];
        testPreview = '';
        draw({ force: true });
      }
    }
  }

  function cancelTest() {
    if (testState === 'idle') return;
    stopTestQuietly();
    draw({ force: true });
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
          if (next === (value || '')) return;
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
    const s = status.settings;
    const keys = status.keys || {};
    const models = Array.isArray(status.models) ? status.models : [];
    const downloads = downloadMapOf(status);
    const caps = mediaCapabilities();
    const hasApple = Boolean(caps.appleSpeech);
    const app = nativeMedia();

    const remote = poly.state.remoteSession?.remote;
    const localLabel = remote ? 'Connected computer' : 'Local';
    const engineOptions = [
      ['local', remote ? localLabel : 'Local (on-device)'],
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
      ...(currentEngine !== 'local' ? [['local', localLabel]] : []),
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
    if (!shell.phone) inputRows.push({
      id: 'voice-shortcut-mode',
      title: 'Shortcut behavior',
      hint: poly.commands.keyLabel('media.dictation'),
      keywords: 'voice dictation shortcut hold tap toggle auto push to talk keybinding',
      controls: () => [
        select(SHORTCUT_MODES, currentMode, value => {
          prefer('media-dictation-mode', value);
          draw();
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

    out.push({ heading: shell.phone ? 'Input' : 'Input & Shortcut', rows: inputRows });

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

      if (poly.offers('keys')) engineRows.push(apiKeyRow({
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

      if (providerId === 'custom' && poly.offers('keys')) {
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
      if (poly.offers('keys')) engineRows.push(textInputRow({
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
        title: remote ? 'Speech models on connected computer' : 'Local speech models',
        keywords: 'voice local speech model gguf whisper parakeet moonshine cohere granite qwen download delete active streaming huggingface',
        body: () => {
          const extraDownloads = Object.values(downloads).filter(dl => dl?.modelId && !models.some(m => m.id === dl.modelId) && (dl.state === 'downloading' || dl.state === 'verifying'));
          if (!models.length && !extraDownloads.length) return el('p', { class: 'settings-empty' }, 'No local models are cataloged.');
          return el('div', { class: 'voice-models' }, ...models.map(model => {
            const dl = downloads[model.id] || null;
            const isActive = Boolean(model.installed && s.localModelId === model.id);
            const isBusy = busyModels.has(model.id);
            const isLinked = Boolean(model.reusedFrom);
            const isHfCustom = Boolean(model.custom && !model.reusedFrom);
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
            if (isHfCustom) pushBadge('Hugging Face');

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
          }), ...extraDownloads.map(dl => {
            const { pct, label } = formatDownloadProgress(dl);
            const displayName = String(dl.modelId).replace(/^hf:/, '');
            return el('div', { class: 'voice-model-row' },
              el('div', { class: 'voice-model-info' },
                el('div', { class: 'voice-model-head' },
                  el('span', { class: 'voice-model-name' }, displayName),
                  el('span', { class: 'badge' }, 'Hugging Face')),
                el('div', { class: 'voice-model-meta' }, 'Downloading SHA-256 verified GGUF')),
              el('div', { class: 'voice-model-actions voice-progress-wrap', dataset: { voiceDl: dl.modelId } },
                el('div', { class: 'voice-progress-col' },
                  el('div', { class: 'voice-progress-bar' },
                    el('div', { class: 'voice-progress-fill', style: { width: `${pct}%` } })),
                  el('span', { class: 'voice-progress-text' }, label)),
                button('Cancel', () => runModelAction('/api/speech/models/cancel', { modelId: dl.modelId }, dl.modelId))));
          }));
        },
      });

      if (poly.offers('open')) engineRows.push({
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
        keywords: 'voice advanced silero vad silence filter live preview streaming hardware metal gpu cpu unload idle model huggingface gguf install',
        body: () => {
          const details = el('details', { class: 'voice-advanced', open: localAdvancedOpen });
          details.addEventListener('toggle', () => { localAdvancedOpen = details.open; });

          const line = (name, tip, control, hint = '') => el('div', { class: 'voice-subrow' },
            el('div', { class: 'setting-text' }, el('span', { class: 'setting-name', title: tip }, name), hint ? el('span', { class: 'setting-hint' }, hint) : null),
            el('div', { class: 'setting-control' }, control));
          const save = patch => void patchSettings('voice-local-advanced', patch);

          const hfInput = el('input', {
            type: 'text',
            class: 'input voice-link-input',
            value: hfRepoDraft,
            placeholder: 'org/repo or https://huggingface.co/…',
            autocomplete: 'off',
            spellcheck: 'false',
            disabled: hfInstalling,
            'aria-label': 'Hugging Face GGUF repository or URL',
          });
          hfInput.addEventListener('input', () => { hfRepoDraft = hfInput.value; });
          hfInput.addEventListener('keydown', event => {
            if (event.key === 'Enter' && !hfInstalling) { event.preventDefault(); void installHuggingFaceModel(hfInput.value); }
          });

          const hfRow = poly.offers('open') ? el('div', { class: 'voice-hf-wrap' },
            el('div', { class: 'setting-text' },
              el('span', { class: 'setting-name', title: 'Downloads any SHA-256-verified GGUF speech model from huggingface.co' }, 'Install from Hugging Face'),
              el('span', { class: 'setting-hint' }, 'Repo ID or huggingface.co URL · SHA-256 verified')),
            el('div', { class: 'voice-inline-form' },
              hfInput,
              button(hfInstalling ? 'Installing…' : 'Install', () => installHuggingFaceModel(hfInput.value), { disabled: hfInstalling })),
            hfError ? el('div', { class: 'setting-error' }, hfError) : null) : null;

          const inner = el('div', { class: 'voice-advanced-list' },
            line('Filter silence (Silero VAD)', 'Skips silence, which can make a model invent words',
              toggle(s.vad !== false, 'Filter silence (Silero VAD)', checked => save({ vad: checked })), vadInstalled ? 'Installed' : ''),
            line('Live preview while speaking', 'With models marked Live',
              toggle(s.streaming !== false, 'Live preview while speaking', checked => save({ streaming: checked }))),
            line('Hardware', null,
              select([['auto', 'Auto (Metal GPU → CPU)'], ['gpu', 'Metal GPU'], ['cpu', 'CPU only']], s.hardware || 'auto',
                value => save({ hardware: value }), 'Hardware acceleration'), hwDetected ? `Detected: ${hwDetected}` : ''),
            line('Unload idle model', 'Frees its memory between dictations',
              select(UNLOAD_OPTIONS, String(s.unloadMinutes ?? 5), value => save({ unloadMinutes: Number(value) }), 'Unload idle model')),
            ...(hfRow ? [hfRow] : []));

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
      const targets = Array.isArray(status.cleanupTargets) ? status.cleanupTargets : [];
      const targetById = id => targets.find(t => t.id === id) || null;
      const claudeInstalled = targetById('claude')?.installed ?? agentInfo('claude')?.installed;
      const codexInstalled = targetById('codex')?.installed ?? agentInfo('codex')?.installed;
      const configuredProviders = targets.filter(t => t.source === 'providers');

      const cleanupProviderOptions = [
        ['claude', `Claude Code${claudeInstalled === false ? ' — not installed' : ''}`],
        ['codex', `Codex${codexInstalled === false ? ' — not installed' : ''}`],
        ...configuredProviders.map(t => [t.id, t.label]),
        ['cloud', 'Cloud / Local API'],
        ['command', 'Custom command'],
      ];
      const savedCleanupProvider = typeof cleanup.provider === 'string' && cleanup.provider ? cleanup.provider : 'claude';
      if (savedCleanupProvider.startsWith('provider:') && !cleanupProviderOptions.some(([id]) => id === savedCleanupProvider)) {
        cleanupProviderOptions.push([savedCleanupProvider, `${savedCleanupProvider.slice('provider:'.length)} — not configured`]);
      }
      const cleanupProvider = cleanupProviderOptions.some(([id]) => id === savedCleanupProvider) ? savedCleanupProvider : 'claude';
      const activeTarget = targetById(cleanupProvider);
      const cleanupModelsMap = cleanup.models && typeof cleanup.models === 'object' ? cleanup.models : {};
      const activeCleanupModel = typeof cleanupModelsMap[cleanupProvider] === 'string'
        ? cleanupModelsMap[cleanupProvider]
        : (cleanup.provider === cleanupProvider ? (cleanup.model || '') : '');

      const saveCleanupModel = value => patchSettings('voice-cleanup-model', {
        cleanup: { model: value, models: { [cleanupProvider]: value } },
      });

      recognitionRows.push({
        id: 'voice-cleanup-provider',
        title: 'Cleanup provider',
        hint: activeTarget?.source === 'providers' ? 'Uses key from Settings › Providers' : '',
        keywords: 'voice cleanup provider claude codex providers openrouter deepseek zai alibaba kimi minimax cloud ollama custom command',
        controls: () => select(cleanupProviderOptions, cleanupProvider, value => {
          customCleanupModelTargets.delete(value);
          if (value === 'claude' || value === 'codex') ensureCliModels(value);
          void patchSettings('voice-cleanup-provider', { cleanup: { provider: value } });
        }, 'Cleanup provider'),
      });

      if (cleanupProvider === 'claude' || cleanupProvider === 'codex') {
        const installed = cleanupProvider === 'claude' ? claudeInstalled : codexInstalled;
        if (installed !== false) ensureCliModels(cleanupProvider);
        const liveData = poly.models?.list?.(cleanupProvider) ?? null;
        const liveRows = (Array.isArray(liveData?.models) ? liveData.models : []).filter(row => row && row.value !== 'default');
        const pickFastCodex = () => {
          if (activeTarget?.defaultModel) return activeTarget.defaultModel;
          const nativeIds = liveRows.filter(r => !r.provider && !r.providerName).map(r => String(r.id || r.model || r.value || '').trim()).filter(Boolean);
          for (const pat of [/spark/i, /\bnano\b|-nano/i, /\bmini\b|-mini/i, /flash|fast/i]) {
            const hit = nativeIds.find(id => pat.test(id));
            if (hit) return hit;
          }
          return '';
        };
        const fastLabel = cleanupProvider === 'claude'
          ? 'Fast default (haiku)'
          : (pickFastCodex() ? `Fast default (${pickFastCodex()})` : 'Fast default (low effort)');

        if (liveRows.length > 0) {
          const seen = new Set(['']);
          const modelOptions = [['', fastLabel]];
          for (const row of liveRows) {
            const id = String(row.id || row.model || row.value || '').trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            const name = String(row.displayName || row.name || id);
            const label = row.providerName ? `${name} · ${row.providerName}` : name;
            modelOptions.push([id, label]);
          }
          if (activeCleanupModel && !seen.has(activeCleanupModel)) {
            modelOptions.push([activeCleanupModel, activeCleanupModel]);
          }
          recognitionRows.push({
            id: 'voice-cleanup-model',
            title: 'Cleanup model',
            keywords: 'voice cleanup model claude haiku codex spark mini nano dropdown',
            controls: () => select(modelOptions, activeCleanupModel, value => {
              void saveCleanupModel(value);
            }, 'Cleanup model'),
          });
        } else {
          const loading = Boolean(poly.models?.busy?.(cleanupProvider));
          recognitionRows.push(textInputRow({
            id: 'voice-cleanup-model',
            title: 'Cleanup model',
            hint: loading ? 'Loading models…' : '',
            keywords: 'voice cleanup model claude haiku codex spark mini nano',
            value: activeCleanupModel,
            placeholder: cleanupProvider === 'claude' ? 'haiku' : (activeTarget?.defaultModel || 'Fast default (low effort)'),
            onCommit: value => saveCleanupModel(value),
          }));
        }
      }

      if (cleanupProvider.startsWith('provider:')) {
        const listedModels = Array.isArray(activeTarget?.models) ? activeTarget.models.filter(Boolean) : [];
        const defaultModel = activeTarget?.defaultModel || '';
        const customMode = customCleanupModelTargets.has(cleanupProvider);

        if (listedModels.length > 0 && !customMode) {
          const seen = new Set(['']);
          const modelOptions = [['', defaultModel ? `Fast default (${defaultModel})` : 'Provider default']];
          for (const m of listedModels) {
            if (seen.has(m)) continue;
            seen.add(m);
            modelOptions.push([m, m]);
          }
          if (activeCleanupModel && !seen.has(activeCleanupModel)) {
            modelOptions.push([activeCleanupModel, activeCleanupModel]);
          }
          modelOptions.push(['__custom__', 'Custom model…']);
          recognitionRows.push({
            id: 'voice-cleanup-model',
            title: 'Cleanup model',
            keywords: `voice cleanup model ${cleanupProvider} ${activeTarget?.label || ''}`,
            controls: () => select(modelOptions, activeCleanupModel, value => {
              if (value === '__custom__') {
                customCleanupModelTargets.add(cleanupProvider);
                draw({ force: true });
                return;
              }
              void saveCleanupModel(value);
            }, 'Cleanup model'),
          });
        } else {
          recognitionRows.push({
            id: 'voice-cleanup-model',
            title: 'Cleanup model',
            keywords: `voice cleanup model ${cleanupProvider} ${activeTarget?.label || ''}`,
            controls: () => {
              const input = el('input', {
                type: 'text',
                class: 'input voice-text-input',
                value: activeCleanupModel,
                placeholder: defaultModel || 'Model ID',
                autocomplete: 'off',
                spellcheck: 'false',
                'aria-label': 'Cleanup model',
              });
              const commit = () => {
                const next = input.value.trim();
                if (next === activeCleanupModel) return;
                void saveCleanupModel(next);
              };
              input.addEventListener('blur', commit);
              input.addEventListener('keydown', event => {
                if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
              });
              return [
                input,
                listedModels.length > 0 ? button('List', () => {
                  customCleanupModelTargets.delete(cleanupProvider);
                  draw({ force: true });
                }) : null,
              ].filter(Boolean);
            },
          });
        }
      }

      if (cleanupProvider === 'cloud') {
        const cProv = CLEANUP_CLOUD_PROVIDERS[cleanup.cloudProvider] ? cleanup.cloudProvider : 'groq';
        const cMeta = CLEANUP_CLOUD_PROVIDERS[cProv];
        const cleanupKeyProvider = cProv === 'custom' ? 'custom-cleanup' : cProv;
        const sharedProviderKey = !keys[cleanupKeyProvider] && cProv !== 'custom' && Boolean(targetById(`provider:${cProv}`)?.hasKey);
        recognitionRows.push({
          id: 'voice-cleanup-cloud-provider',
          title: 'API provider',
          hint: sharedProviderKey ? `Reusing ${cMeta.label} key from Settings › Providers` : '',
          keywords: 'voice cleanup api provider groq openai gemini anthropic openrouter ollama custom',
          controls: () => select(
            Object.entries(CLEANUP_CLOUD_PROVIDERS).map(([id, info]) => [id, info.label]),
            cProv,
            value => { void patchSettings('voice-cleanup-cloud-provider', { cleanup: { cloudProvider: value, model: '' } }); },
            'Cleanup API provider',
          ),
        });

        if (poly.offers('keys')) recognitionRows.push(apiKeyRow({
          id: 'voice-cleanup-cloud-key',
          title: 'Cleanup API key',
          keywords: `voice cleanup api key secret ${cProv}`,
          provider: cleanupKeyProvider,
          saved: Boolean(keys[cleanupKeyProvider]),
          placeholder: sharedProviderKey ? 'Using Settings › Providers key' : cMeta.keyHint,
        }));

        recognitionRows.push(textInputRow({
          id: 'voice-cleanup-model',
          title: 'Cleanup model',
          hint: cMeta.hint,
          keywords: 'voice cleanup cloud model',
          value: activeCleanupModel,
          placeholder: cMeta.placeholder,
          onCommit: value => saveCleanupModel(value),
        }));

        if (cProv === 'custom' && poly.offers('keys')) {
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

      if (cleanupProvider === 'command' && poly.offers('keys')) {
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

      const fallbackLabelOf = id => {
        const found = targetById(id);
        if (found) return found.label;
        if (id === 'claude') return 'Claude Code';
        if (id === 'codex') return 'Codex';
        if (id === 'cloud') return 'Cloud / Local API';
        if (id === 'command') return 'Custom command';
        return String(id).replace(/^provider:/, '');
      };
      const fallbackOptions = [['takeover', 'Follow takeover order & providers']];
      const seenFallback = new Set(['takeover', 'none', cleanupProvider]);
      for (const t of targets) {
        if (seenFallback.has(t.id) || t.id === 'command') continue;
        if (t.source === 'providers' || t.available) {
          seenFallback.add(t.id);
          fallbackOptions.push([t.id, t.label]);
        }
      }
      const rawFallback = cleanup.fallback ?? 'takeover';
      let currentFallbackValue = 'takeover';
      if (rawFallback === 'none') {
        currentFallbackValue = 'none';
      } else if (Array.isArray(rawFallback)) {
        const filteredFallback = rawFallback.filter(id => id !== cleanupProvider);
        if (filteredFallback.length === 0) {
          currentFallbackValue = 'none';
        } else if (filteredFallback.length === 1) {
          currentFallbackValue = filteredFallback[0];
          if (!fallbackOptions.some(([id]) => id === currentFallbackValue)) {
            fallbackOptions.push([currentFallbackValue, fallbackLabelOf(currentFallbackValue)]);
          }
        } else {
          currentFallbackValue = `list:${filteredFallback.join(',')}`;
          fallbackOptions.push([currentFallbackValue, filteredFallback.map(fallbackLabelOf).join(' → ')]);
        }
      }
      fallbackOptions.push(['none', 'None']);

      recognitionRows.push({
        id: 'voice-cleanup-fallback',
        title: 'Backup cleanup',
        tip: 'Tried in order if the primary cleanup provider fails or times out',
        keywords: 'voice cleanup backup fallback takeover order provider retry',
        controls: () => select(fallbackOptions, currentFallbackValue, value => {
          if (value === 'takeover' || value === 'none') {
            void patchSettings('voice-cleanup-fallback', { cleanup: { fallback: value } });
          } else if (value.startsWith('list:')) {
            void patchSettings('voice-cleanup-fallback', { cleanup: { fallback: value.slice(5).split(',').filter(Boolean) } });
          } else {
            void patchSettings('voice-cleanup-fallback', { cleanup: { fallback: [value] } });
          }
        }, 'Backup cleanup'),
      });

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
            if (next === (cleanup.instructions || '').trim()) return;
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
        keywords: 'voice test dictation record microphone sample latency preview check',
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
              const engineName = formatEngineLabel(testResult.engine, localLabel);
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
      ...(shell.phone ? [] : [{ row: 'voice-shortcut-mode', title: 'Shortcut behavior', keywords: 'voice dictation shortcut auto hold tap toggle push to talk' }]),
      { row: 'voice-auto-send', title: 'Auto-send after dictation', keywords: 'voice dictation auto send submit enter message automatically' },
      { row: 'voice-language', title: 'Dictation language', keywords: 'voice dictation speech language locale auto-detect' },
      ...(mediaCapabilities().appleSpeech ? [{ row: 'voice-noise-reduction', title: 'Reduce background noise', keywords: 'voice noise reduction isolation microphone dictation apple' }] : []),
      { row: 'voice-engine', title: 'Transcription engine', keywords: 'voice dictation speech engine local apple cloud api custom command stt' },
      { row: 'voice-fallback', title: 'Fallback engine', keywords: 'voice dictation fallback engine apple local' },
      { row: 'voice-local-models', title: 'Speech models', keywords: 'voice local speech model gguf whisper parakeet moonshine cohere granite qwen huggingface download' },
      { row: 'voice-remove-fillers', title: 'Remove filler words', keywords: 'voice dictation filler words um uh ah hmm stutters' },
      { row: 'voice-project-context', title: 'Use active project context', keywords: 'voice dictation project context tabs filenames' },
      { row: 'voice-dictionary', title: 'Personal dictionary', keywords: 'voice dictation personal dictionary vocabulary terms aliases' },
      { row: 'voice-cleanup-enabled', title: 'AI cleanup', keywords: 'voice dictation ai cleanup llm polish grammar punctuation backup fallback providers codex claude' },
      { row: 'voice-test', title: 'Test dictation', keywords: 'voice test dictation record microphone sample latency' },
    ];
  }

  return { page, read, onLeave, onEvent, searchRows, cancelTest };
}
