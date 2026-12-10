// V-Code Edu — optional on-device AI (WebLLM + WebGPU). Runs entirely in the browser:
// after a one-time model download (cached by the browser), it works WITHOUT Internet.
// Uses a lightweight model (Qwen2.5 0.5B by default), capped KV cache (2048 tokens), and a Web Worker
// so replies stay fast (~2-4s) and never freeze the UI.
import { WEBLLM_URL } from '../config.js';
import { kv } from '../core/idb.js';

export const LOCAL_MODEL_PRESETS = [
  {
    id: 'Qwen2.5-0.5B-Instruct-q4f16_1-MLC',
    fallbackF32: 'Qwen2.5-0.5B-Instruct-q4f32_1-MLC',
    label: 'Siêu nhanh · Qwen2.5 0.5B (~350 MB)',
    short: 'Qwen2.5 0.5B',
    hint: 'Khuyên dùng: tải nhẹ, phản hồi nhanh gấp ~3 lần trên laptop.',
  },
  {
    id: 'Qwen2.5-1.5B-Instruct-q4f16_1-MLC',
    fallbackF32: 'Qwen2.5-1.5B-Instruct-q4f32_1-MLC',
    label: 'Cân bằng · Qwen2.5 1.5B (~1 GB)',
    short: 'Qwen2.5 1.5B',
    hint: 'Trả lời chi tiết hơn nhưng chậm hơn trên máy không có card rời.',
  },
];

const PREFERRED_MODELS = [
  'Qwen2.5-0.5B-Instruct-q4f16_1-MLC',
  'Qwen2.5-0.5B-Instruct-q4f32_1-MLC',
  'Llama-3.2-1B-Instruct-q4f16_1-MLC',
  'Qwen2.5-1.5B-Instruct-q4f16_1-MLC',
  'Qwen2.5-1.5B-Instruct-q4f32_1-MLC',
  'gemma-2-2b-it-q4f16_1-MLC',
];

const MODEL_PREF_KEY = 'local-ai:preferred';
const DOWNLOADED_KEY = 'local-ai:model';

let engine = null;
let worker = null;
let loading = null;
let modelId = null;
const listeners = new Set();
let status = { state: 'idle', progress: 0, text: '', model: null }; // idle | loading | ready | error | unsupported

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
  if (!id) return '';
  const preset = LOCAL_MODEL_PRESETS.find((p) => p.id === id || p.fallbackF32 === id);
  if (preset) return preset.short;
  return String(id).replace(/-Instruct.*|-it.*/i, '').replace(/-MLC$/i, '');
}

/** Whether the user previously downloaded a model on this device. */
export async function wasDownloaded() {
  return Boolean(await kv.get(DOWNLOADED_KEY, null));
}

export async function getPreferredLocalModel() {
  const pref = await kv.get(MODEL_PREF_KEY, null);
  if (pref) return pref;
  const saved = await kv.get(DOWNLOADED_KEY, null);
  return saved || LOCAL_MODEL_PRESETS[0].id;
}

export async function setPreferredLocalModel(id) {
  await kv.set(MODEL_PREF_KEY, id || LOCAL_MODEL_PRESETS[0].id);
}

async function unloadEngine() {
  loading = null;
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

async function createFastEngine(webllm, targetId, onProgress) {
  const engineCfg = { initProgressCallback: onProgress };
  const chatOpts = { context_window_size: 2048 };

  // Prefer running WebLLM in a dedicated module Worker so GPU/tokenization never lags the UI.
  if (typeof Worker !== 'undefined' && typeof webllm.CreateWebWorkerMLCEngine === 'function') {
    let w = null;
    try {
      w = new Worker(new URL('./local-ai-worker.js', import.meta.url), { type: 'module' });
      const eng = await webllm.CreateWebWorkerMLCEngine(w, targetId, engineCfg, chatOpts);
      worker = w;
      return eng;
    } catch {
      try { w?.terminate(); } catch { /* noop */ }
    }
  }

  // Fallback to main-thread engine (still with compact 2048 KV cache).
  try {
    return await webllm.CreateMLCEngine(targetId, engineCfg, chatOpts);
  } catch {
    return await webllm.CreateMLCEngine(targetId, engineCfg);
  }
}

export async function loadLocalModel(requestedId = null) {
  if (!isWebGPUAvailable()) {
    setStatus({ state: 'unsupported', text: 'Trình duyệt này chưa hỗ trợ WebGPU (cần Chrome/Edge bản mới trên máy tính).' });
    throw new Error(status.text);
  }

  // If switching to a different model explicitly, unload current engine first.
  if (requestedId && modelId && requestedId !== modelId) {
    await unloadEngine();
    await setPreferredLocalModel(requestedId);
  }
  if (engine) return engine;

  if (!loading) {
    loading = (async () => {
      setStatus({ state: 'loading', progress: 0, text: 'Đang nạp thư viện AI trên trình duyệt…' });
      const [webllm, f16] = await Promise.all([import(/* @vite-ignore */ WEBLLM_URL), hasShaderF16()]);
      const available = (webllm.prebuiltAppConfig?.model_list || []).map((m) => m.model_id);
      const preferred = requestedId || await kv.get(MODEL_PREF_KEY, null);
      const saved = await kv.get(DOWNLOADED_KEY, null);

      const candidates = [];
      for (const id of [preferred, saved, ...PREFERRED_MODELS]) {
        if (!id) continue;
        const preset = LOCAL_MODEL_PRESETS.find((p) => p.id === id);
        if (!f16 && preset?.fallbackF32) candidates.push(preset.fallbackF32);
        candidates.push(id);
        if (preset?.fallbackF32) candidates.push(preset.fallbackF32);
      }

      modelId = candidates.find((id) => available.includes(id))
        || available.find((id) => /0\.5B|1B|1\.5B/i.test(id))
        || available[0];
      if (!modelId) throw new Error('Không tìm thấy mô hình phù hợp trong WebLLM.');

      const onProgress = (p) => setStatus({
        state: 'loading',
        progress: Math.round((p.progress || 0) * 100),
        text: p.text || 'Đang tải mô hình…',
        model: modelId,
      });

      engine = await createFastEngine(webllm, modelId, onProgress);
      await kv.set(DOWNLOADED_KEY, modelId);
      if (requestedId) await setPreferredLocalModel(modelId);
      setStatus({ state: 'ready', progress: 100, text: `Sẵn sàng: ${localModelShortName(modelId)}`, model: modelId });
      return engine;
    })().catch((err) => {
      loading = null;
      engine = null;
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

/** Stream a reply from the on-device model. Yields text chunks. */
export async function* streamLocal({ messages, system, signal }) {
  const eng = await loadLocalModel();
  // Keep prompt compact so prefill + generation stay fast on laptop iGPUs.
  const recent = messages.slice(-6).map((m) => ({
    role: m.role,
    content: String(m.content || '').slice(0, 1800),
  }));
  const chunks = await eng.chat.completions.create({
    messages: [{ role: 'system', content: system }, ...recent],
    stream: true,
    temperature: 0.35,
    top_p: 0.9,
    max_tokens: 512,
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
