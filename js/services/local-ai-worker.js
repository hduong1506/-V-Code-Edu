// V-Code Edu — dedicated Web Worker for on-device WebLLM inference (keeps UI thread responsive).
import { WEBLLM_URL } from '../config.js';

let handlerPromise = null;
const pending = [];

async function init() {
  const { WebWorkerMLCEngineHandler } = await import(/* @vite-ignore */ WEBLLM_URL);
  const handler = new WebWorkerMLCEngineHandler();
  while (pending.length) handler.onmessage(pending.shift());
  return handler;
}

self.onmessage = (msg) => {
  if (!handlerPromise) {
    pending.push(msg);
    handlerPromise = init().catch((err) => {
      self.postMessage({ kind: 'return', uuid: msg?.data?.uuid, content: null, error: String(err?.message || err) });
      throw err;
    });
    return;
  }
  handlerPromise.then((h) => h.onmessage(msg)).catch(() => {});
};
