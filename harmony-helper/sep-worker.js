/* AI vocal separation (HTDemucs via ONNX Runtime Web). Module worker. */
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs';
import { DemucsProcessor } from './vendor/demucs-web/processor.js';

const MODEL_URL = 'https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx';
const CACHE = 'harmony-helper-models-v1';
ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;

let proc = null, backend = '';
const post = (m, t) => self.postMessage(m, t || []);

async function modelBuffer() {
  let cache = null;
  try { cache = await caches.open(CACHE); const hit = await cache.match(MODEL_URL); if (hit) { post({ type: 'progress', phase: 'cached' }); return await hit.arrayBuffer(); } } catch (e) { cache = null; }
  const res = await fetch(MODEL_URL);
  if (!res.ok) throw new Error('โหลดโมเดลไม่ได้ (' + res.status + ')');
  const total = +res.headers.get('Content-Length') || 172e6;
  const reader = res.body.getReader();
  const chunks = []; let got = 0, lastPost = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    const now = Date.now();
    if (now - lastPost > 250) { lastPost = now; post({ type: 'progress', phase: 'download', got, total }); }
  }
  const buf = new Uint8Array(got);
  let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length; }
  if (cache) { try { await cache.put(MODEL_URL, new Response(buf.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } })); } catch (e) { /* storage full: skip */ } }
  return buf.buffer;
}

async function ensure() {
  if (proc) return;
  const buf = await modelBuffer();
  post({ type: 'progress', phase: 'init' });
  const tries = [];
  if (self.navigator && navigator.gpu) tries.push('webgpu');
  tries.push('wasm');
  let lastErr = null;
  for (let i = 0; i < tries.length; i++) {
    const ep = tries[i];
    try {
      const p = new DemucsProcessor({ ort, sessionOptions: { executionProviders: [ep], graphOptimizationLevel: 'all' } });
      await p.loadModel(i < tries.length - 1 ? buf.slice(0) : buf);
      proc = p; backend = ep; return;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('เปิดโมเดลไม่ได้');
}

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type !== 'separate') return;
  try {
    await ensure();
    post({ type: 'progress', phase: 'run', backend, done: 0, total: 1 });
    proc.onProgress = (p) => post({ type: 'progress', phase: 'run', backend, done: p.currentSegment, total: p.totalSegments });
    const out = await proc.separate(m.left, m.right);
    post({ type: 'separated', id: m.id, backend, left: out.vocals.left, right: out.vocals.right }, [out.vocals.left.buffer, out.vocals.right.buffer]);
  } catch (err) {
    post({ type: 'error', id: m.id, text: String((err && err.message) || err) });
  }
};
