// V-Code Edu — optional on-device AI (WebLLM + WebGPU). Runs entirely in the browser:
// after a one-time model download (cached by the browser), it works WITHOUT Internet.
// Supports 3 user-selectable speed/quality levels (Siêu nhanh / Cân bằng / Chuyên sâu),
// dedicated Web Worker execution, and compact KV cache so replies finish in ~1-3s on laptop iGPUs.
import { WEBLLM_URL } from '../config.js';
import { kv } from '../core/idb.js';

export const LOCAL_SPEED_LEVELS = [
  {
    id: 'turbo',
    label: '⚡ Siêu nhanh (0.5B)',
    fullLabel: '⚡ Siêu nhanh · Qwen2.5 0.5B (~350 MB)',
    short: 'Siêu nhanh · 0.5B',
    modelId: 'Qwen2.5-0.5B-Instruct-q4f16_1-MLC',
    fallbackF32: 'Qwen2.5-0.5B-Instruct-q4f32_1-MLC',
    contextWindow: 1024,
    historyLimit: 2,
    maxTokens: 180,
    temperature: 0.25,
    topP: 0.85,
    compactPrompt: true,
    hint: 'Nhanh nhất (~1–2 giây/câu): câu trả lời ngắn gọn, tải nhẹ ~350 MB.',
  },
  {
    id: 'balanced',
    label: '⚖️ Cân bằng (0.5B)',
    fullLabel: '⚖️ Cân bằng · Qwen2.5 0.5B (~350 MB)',
    short: 'Cân bằng · 0.5B',
    modelId: 'Qwen2.5-0.5B-Instruct-q4f16_1-MLC',
    fallbackF32: 'Qwen2.5-0.5B-Instruct-q4f32_1-MLC',
    contextWindow: 2048,
    historyLimit: 6,
    maxTokens: 450,
    temperature: 0.35,
    topP: 0.9,
    compactPrompt: false,
    hint: 'Cân bằng tốc độ và độ chi tiết (dùng chung gói 0.5B — chuyển ngay không cần tải lại).',
  },
  {
    id: 'deep',
    label: '🧠 Chuyên sâu (1.5B)',
    fullLabel: '🧠 Chuyên sâu · Qwen2.5 1.5B (~1 GB)',
    short: 'Chuyên sâu · 1.5B',
    modelId: 'Qwen2.5-1.5B-Instruct-q4f16_1-MLC',
    fallbackF32: 'Qwen2.5-1.5B-Instruct-q4f32_1-MLC',
    contextWindow: 2048,
    historyLimit: 8,
    maxTokens: 768,
    temperature: 0.4,
    topP: 0.9,
    compactPrompt: false,
    hint: 'Giải thích sâu và thông minh hơn nhưng trả lời chậm hơn (~6–10 giây).',
  },
];

// Backward-compatible export for any caller referencing presets
export const LOCAL_MODEL_PRESETS = LOCAL_SPEED_LEVELS.map((l) => ({
  id: l.modelId,
  fallbackF32: l.fallbackF32,
  label: l.fullLabel,
  short: l.short,
  hint: l.hint,
  levelId: l.id,
}));

const PREFERRED_MODELS = [
  'Qwen2.5-0.5B-Instruct-q4f16_1-MLC',
  'Qwen2.5-0.5B-Instruct-q4f32_1-MLC',
  'Llama-3.2-1B-Instruct-q4f16_1-MLC',
  'Qwen2.5-1.5B-Instruct-q4f16_1-MLC',
  'Qwen2.5-1.5B-Instruct-q4f32_1-MLC',
  'gemma-2-2b-it-q4f16_1-MLC',
];

const LEVEL_LS_KEY = 'vc-local-ai-level';
const DOWNLOADED_KEY = 'local-ai:model';
const DOWNLOADED_SET_KEY = 'local-ai:models';

export function speedLevelById(id) {
  return LOCAL_SPEED_LEVELS.find((l) => l.id === id) || LOCAL_SPEED_LEVELS[0];
}

export function getLocalSpeedLevel() {
  try {
    const saved = localStorage.getItem(LEVEL_LS_KEY);
    if (saved && LOCAL_SPEED_LEVELS.some((l) => l.id === saved)) return saved;
  } catch { /* ignore */ }
  return 'turbo';
}

let engine = null;
let worker = null;
let loading = null;
let modelId = null;
let loadedContextWindow = 0;
const listeners = new Set();
let status = { state: 'idle', progress: 0, text: '', model: null, level: getLocalSpeedLevel() }; // idle | loading | ready | error | unsupported

function setStatus(s) {
  status = { ...status, ...s };
  listeners.forEach((fn) => fn(status));
}

export function onLocalStatus(fn) {
  listeners.add(fn);
  fn(status);
  return () => listeners.delete(fn);
}

export function localStatus() {
  return status;
}

export function isWebGPUAvailable() {
  return typeof navigator !== 'undefined' && Boolean(navigator.gpu);
}

export function localModelShortName(id = modelId) {
  const lvl = speedLevelById(getLocalSpeedLevel());
  if (!id) return lvl.short;
  const is05 = /0\.5B/i.test(id);
  const is15 = /1\.5B/i.test(id);
  if (is05) return lvl.id === 'turbo' ? 'Siêu nhanh · 0.5B' : 'Cân bằng · 0.5B';
  if (is15) return lvl.id === 'turbo' ? 'Siêu nhanh · 1.5B' : 'Chuyên sâu · 1.5B';
  return String(id).replace(/-Instruct.*|-it.*/i, '').replace(/-MLC$/i, '');
}

/** Whether the user previously downloaded any browser AI model on this device. */
export async function wasDownloaded() {
  return Boolean(await kv.get(DOWNLOADED_KEY, null));
}

async function getDownloadedModels() {
  const arr = await kv.get(DOWNLOADED_SET_KEY, null);
  const last = await kv.get(DOWNLOADED_KEY, null);
  const set = new Set(Array.isArray(arr) ? arr : []);
  if (last) set.add(last);
  return set;
}

async function recordDownloadedModel(id) {
  const set = await getDownloadedModels();
  set.add(id);
  await Promise.all([kv.set(DOWNLOADED_KEY, id), kv.set(DOWNLOADED_SET_KEY, [...set])]);
}

export async function getPreferredLocalModel() {
  return speedLevelById(getLocalSpeedLevel()).modelId;
}

export async function setPreferredLocalModel(id) {
  const lvl = LOCAL_SPEED_LEVELS.find((l) => l.modelId === id || l.fallbackF32 === id || l.id === id);
  setLocalSpeedLevel(lvl ? lvl.id : 'turbo');
}

export function setLocalSpeedLevel(levelId) {
  const lvl = speedLevelById(levelId);
  try { localStorage.setItem(LEVEL_LS_KEY, lvl.id); } catch { /* ignore */ }
  const readyLabel = status.state === 'ready' ? `Sẵn sàng: ${localModelShortName(modelId)}` : status.text;
  setStatus({ level: lvl.id, text: readyLabel });
  return lvl;
}

async function unloadEngine() {
  loading = null;
  loadedContextWindow = 0;
  if (engine) {
    try { await engine.unload?.(); } catch { /* noop */ }
    engine = null;
  }
  if (worker) {
    try { worker.terminate(); } catch { /* noop */ }
    worker = null;
  }
  modelId = null;
}

async function hasShaderF16() {
  try {
    const adapter = await navigator.gpu?.requestAdapter?.();
    return Boolean(adapter?.features?.has?.('shader-f16'));
  } catch {
    return true;
  }
}

async function createFastEngine(webllm, targetId, contextWindow, onProgress) {
  const chatOpts = { context_window_size: contextWindow };

  // Prefer running WebLLM in a dedicated module Worker so GPU/tokenization never lags the UI.
  // Guarded with a 4s first-progress watchdog so a stalled module Worker in PWA scope never hangs at 0%.
  if (typeof Worker !== 'undefined' && typeof webllm.CreateWebWorkerMLCEngine === 'function') {
    let w = null;
    let sawProgress = false;
    let watchdog = null;
    try {
      w = new Worker(new URL('./local-ai-worker.js', import.meta.url), { type: 'module' });
      const guardedCfg = {
        initProgressCallback: (p) => {
          sawProgress = true;
          clearTimeout(watchdog);
          onProgress(p);
        },
      };
      const eng = await Promise.race([
        webllm.CreateWebWorkerMLCEngine(w, targetId, guardedCfg, chatOpts),
        new Promise((_, reject) => {
          watchdog = setTimeout(() => {
            if (!sawProgress) reject(new Error('worker_start_timeout'));
          }, 4000);
        }),
      ]);
      clearTimeout(watchdog);
      worker = w;
      return eng;
    } catch {
      clearTimeout(watchdog);
      try { w?.terminate(); } catch { /* noop */ }
    }
  }

  // Fallback to main-thread engine (still with compact KV cache).
  const engineCfg = { initProgressCallback: onProgress };
  try {
    return await webllm.CreateMLCEngine(targetId, engineCfg, chatOpts);
  } catch {
    return await webllm.CreateMLCEngine(targetId, engineCfg);
  }
}

function modelMatchesLevel(id, lvl) {
  return Boolean(id && (id === lvl.modelId || id === lvl.fallbackF32));
}

export async function loadLocalModel(levelOrModelId = null) {
  if (!isWebGPUAvailable()) {
    setStatus({ state: 'unsupported', text: 'Trình duyệt này chưa hỗ trợ WebGPU (cần Chrome/Edge bản mới trên máy tính).' });
    throw new Error(status.text);
  }

  let lvl = speedLevelById(getLocalSpeedLevel());
  if (levelOrModelId) {
    const byLvl = LOCAL_SPEED_LEVELS.find((l) => l.id === levelOrModelId || l.modelId === levelOrModelId || l.fallbackF32 === levelOrModelId);
    if (byLvl) lvl = setLocalSpeedLevel(byLvl.id);
  }

  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const downloadedSet = await getDownloadedModels();
  const targetAlreadyCached = downloadedSet.has(lvl.modelId) || downloadedSet.has(lvl.fallbackF32);

  // If engine is already loaded:
  // - If it matches the requested level's model (or we're offline and the new target isn't cached), reuse immediately!
  // - If we're switching between turbo (1024) and balanced (2048) on the SAME 0.5B weights, keep it instant if already >= needed window!
  if (engine && (modelMatchesLevel(modelId, lvl) || (offline && !targetAlreadyCached))) {
    setStatus({ state: 'ready', progress: 100, text: `Sẵn sàng: ${localModelShortName(modelId)}`, model: modelId, level: lvl.id });
    return engine;
  }

  // Switching to a different model family (e.g., 1.5B <-> 0.5B): unload previous engine first.
  if (engine && !modelMatchesLevel(modelId, lvl)) {
    await unloadEngine();
  }

  if (!loading) {
    loading = (async () => {
      setStatus({ state: 'loading', progress: 0, text: 'Đang nạp AI trên trình duyệt…', level: lvl.id });
      const [webllm, f16] = await Promise.all([import(/* @vite-ignore */ WEBLLM_URL), hasShaderF16()]);
      const available = (webllm.prebuiltAppConfig?.model_list || []).map((m) => m.model_id);
      const savedLast = await kv.get(DOWNLOADED_KEY, null);

      const candidates = [];
      // When offline and the preferred target isn't cached yet, prioritize already-downloaded models so offline never fails.
      if (offline && !targetAlreadyCached && savedLast) {
        candidates.push(savedLast, ...downloadedSet);
      }
      if (!f16 && lvl.fallbackF32) candidates.push(lvl.fallbackF32);
      candidates.push(lvl.modelId);
      if (lvl.fallbackF32) candidates.push(lvl.fallbackF32);
      if (savedLast) candidates.push(savedLast);
      candidates.push(...PREFERRED_MODELS);

      modelId = candidates.find((id) => id && available.includes(id))
        || available.find((id) => /0\.5B|1B|1\.5B/i.test(id))
        || available[0];
      if (!modelId) throw new Error('Không tìm thấy mô hình phù hợp trong WebLLM.');

      const onProgress = (p) => setStatus({
        state: 'loading',
        progress: Math.round((p.progress || 0) * 100),
        text: p.text || 'Đang tải mô hình…',
        model: modelId,
        level: lvl.id,
      });

      const ctxWin = lvl.contextWindow || 2048;
      engine = await createFastEngine(webllm, modelId, ctxWin, onProgress);
      loadedContextWindow = ctxWin;
      await recordDownloadedModel(modelId);
      setStatus({ state: 'ready', progress: 100, text: `Sẵn sàng: ${localModelShortName(modelId)}`, model: modelId, level: lvl.id });
      return engine;
    })().catch((err) => {
      loading = null;
      engine = null;
      loadedContextWindow = 0;
      if (worker) { try { worker.terminate(); } catch { /* noop */ } worker = null; }
      setStatus({ state: 'error', text: `Không tải được AI trên trình duyệt: ${err?.message || err}` });
      throw err;
    });
  }
  return loading;
}

export function localModelName() {
  return modelId;
}

/** Stream a reply from the on-device model using the currently selected speed level. */
export async function* streamLocal({ messages, system, signal }) {
  const lvl = speedLevelById(getLocalSpeedLevel());
  const eng = await loadLocalModel(lvl.id);
  const maxMsgChars = lvl.compactPrompt ? 700 : 1600;
  const recent = messages.slice(-lvl.historyLimit).map((m) => ({
    role: m.role,
    content: String(m.content || '').slice(0, maxMsgChars),
  }));
  const chunks = await eng.chat.completions.create({
    messages: [{ role: 'system', content: system }, ...recent],
    stream: true,
    temperature: lvl.temperature,
    top_p: lvl.topP,
    max_tokens: lvl.maxTokens,
  });
  for await (const chunk of chunks) {
    if (signal?.aborted) {
      try { await eng.interruptGenerate(); } catch { /* noop */ }
      return;
    }
    const text = chunk?.choices?.[0]?.delta?.content;
    if (text) yield text;
  }
}
