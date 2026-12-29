/**
 * Opt-in, 100% client-side neural embeddings via pinned Transformers.js (ONNX/WASM) Web Worker.
 * - Zero backend: only file metadata text is embedded locally in the browser.
 * - Zero bundle bloat: pinned runtime loads lazily ONLY when user clicks Enable.
 * - Integrity-verified: runtime JS, ORT WASM artifacts, and every Hugging Face model file are
 *   pinned to exact immutable revisions/versions and verified against SHA-256 before execution
 *   or caching. Unpinned or tampered artifacts fail closed.
 */

import { DriveFile } from '../types';

export const TRANSFORMERS_VERSION = '4.4.0';
export const ONNXRUNTIME_WEB_VERSION = '1.31.1';
export const TRANSFORMERS_CDN_URL = `https://cdn.jsdelivr.net/npm/@huggingface/transformers@${TRANSFORMERS_VERSION}/dist/transformers.min.js`;
export const ORT_WASM_CDN_PATH = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ONNXRUNTIME_WEB_VERSION}/dist/`;
export const TRANSFORMERS_CACHE_NAME = 'transformers-verified-v1';

export interface ArtifactIntegrityEntry {
  size: number;
  sha256: string;
}

export const RUNTIME_ARTIFACT_MANIFEST: Record<string, ArtifactIntegrityEntry> = {
  [TRANSFORMERS_CDN_URL]: {
    size: 651545,
    sha256: '18d9d80795bc14f6ff6e31809c83213a3b851d61b59a259ffa4e1de835729f56',
  },
  [`${ORT_WASM_CDN_PATH}ort-wasm-simd-threaded.mjs`]: {
    size: 24738,
    sha256: '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3',
  },
  [`${ORT_WASM_CDN_PATH}ort-wasm-simd-threaded.wasm`]: {
    size: 14848852,
    sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d',
  },
  [`${ORT_WASM_CDN_PATH}ort-wasm-simd-threaded.jsep.mjs`]: {
    size: 47250,
    sha256: '7838b4b2e77d6f1a739cd0de800e7f18a089328b365e6af4d416a88a94fd7fd3',
  },
  [`${ORT_WASM_CDN_PATH}ort-wasm-simd-threaded.jsep.wasm`]: {
    size: 29520971,
    sha256: '5ab8361783822d02a57d1e97cf2514bceb451a628f2b29ae0d7b6e618201ff8f',
  },
};

export type EmbeddingModelKey = 'multilingual' | 'compact';

export interface EmbeddingModelOption {
  key: EmbeddingModelKey;
  id: string;
  revision: string;
  label: string;
  approxSize: string;
  languages: string;
  artifacts: Record<string, ArtifactIntegrityEntry>;
}

export const EMBEDDING_MODELS: Record<EmbeddingModelKey, EmbeddingModelOption> = {
  multilingual: {
    key: 'multilingual',
    id: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
    revision: '2c4055b12046f11709e9df2c122e59ffbdc2f900',
    label: 'Multilingual (Hindi + English)',
    approxSize: '~113 MB',
    languages: '50+ languages including Hindi & English',
    artifacts: {
      'config.json': {
        size: 673,
        sha256: '05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7',
      },
      'tokenizer.json': {
        size: 17082913,
        sha256: 'b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441',
      },
      'tokenizer_config.json': {
        size: 496,
        sha256: '3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2',
      },
      'special_tokens_map.json': {
        size: 280,
        sha256: '06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f',
      },
      'unigram.json': {
        size: 14763234,
        sha256: '71b44701d7efd054205115acfa6ef126c5d2f84bd3affe0c59e48163674d19a6',
      },
      'onnx/model_quantized.onnx': {
        size: 118308126,
        sha256: '66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc',
      },
    },
  },
  compact: {
    key: 'compact',
    id: 'Xenova/all-MiniLM-L6-v2',
    revision: '751bff37182d3f1213fa05d7196b954e230abad9',
    label: 'Compact (English)',
    approxSize: '~22 MB',
    languages: 'English (fastest download)',
    artifacts: {
      'config.json': {
        size: 650,
        sha256: '7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7',
      },
      'tokenizer.json': {
        size: 711661,
        sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0',
      },
      'tokenizer_config.json': {
        size: 366,
        sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
      },
      'special_tokens_map.json': {
        size: 125,
        sha256: 'b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3',
      },
      'vocab.txt': {
        size: 231508,
        sha256: '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3',
      },
      'onnx/model_quantized.onnx': {
        size: 22972370,
        sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
      },
    },
  },
};

export interface EmbeddingProgressEvent {
  phase: 'loading' | 'embedding' | 'ready';
  percent: number;
  detail: string;
  integrityVerified?: boolean;
}

export interface EmbeddingBatchItem {
  key: string;
  text: string;
}

export interface EmbeddingBatchResult {
  vectors: Record<string, number[]>;
  verifiedArtifacts: number;
  integrityVerified?: boolean;
  modelRevision: string;
}

/**
 * Builds the full URL -> { size, sha256 } allowlist for a pinned model + runtime.
 * Any request outside this exact map fails closed.
 */
export function buildPinnedArtifactManifest(
  model: EmbeddingModelOption
): Record<string, ArtifactIntegrityEntry> {
  const manifest: Record<string, ArtifactIntegrityEntry> = { ...RUNTIME_ARTIFACT_MANIFEST };
  const base = `https://huggingface.co/${model.id}/resolve/${model.revision}/`;
  for (const [relPath, entry] of Object.entries(model.artifacts)) {
    manifest[`${base}${relPath}`] = entry;
  }
  return manifest;
}

/**
 * Computes lowercase SHA-256 hex digest using Web Crypto API.
 */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Web Crypto API is unavailable; cannot verify ONNX artifact integrity.');
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Verifies exact byte length and SHA-256 digest of a downloaded/cached artifact.
 * Throws a descriptive error on any mismatch.
 */
export async function verifyArtifactIntegrity(
  bytes: ArrayBuffer,
  expected: ArtifactIntegrityEntry | undefined,
  label: string
): Promise<string> {
  if (!expected || !expected.sha256) {
    throw new Error(`Integrity manifest missing for ${label}; refusing unverified artifact.`);
  }
  if (bytes.byteLength !== expected.size) {
    throw new Error(
      `Integrity check failed for ${label}: expected ${expected.size} bytes, got ${bytes.byteLength}.`
    );
  }
  const actual = await sha256Hex(bytes);
  if (actual !== expected.sha256.toLowerCase()) {
    throw new Error(
      `Integrity check failed for ${label}: SHA-256 mismatch (expected ${expected.sha256.slice(0, 12)}…, got ${actual.slice(0, 12)}…).`
    );
  }
  return actual;
}

/**
 * Builds concise metadata-only text for local embedding (never reads or uploads file bytes).
 */
export function buildFileEmbeddingText(file: DriveFile): string {
  const parts: string[] = [];
  if (file.name) parts.push(file.name.normalize('NFC').trim());
  if (file.category) parts.push(`category: ${file.category}`);
  if (Array.isArray(file.tags) && file.tags.length > 0) {
    parts.push(`tags: ${file.tags.slice(0, 12).join(', ')}`);
  }
  const summary = (file.description || file.semanticSummary || '').normalize('NFC').trim();
  if (summary) parts.push(summary.slice(0, 320));
  return parts.join(' | ');
}

export function embeddingCacheKey(file: DriveFile, modelId: string, revision?: string): string {
  const revPart = revision || 'unpinned';
  return `${modelId}@${revPart}::${file.id}::${file.modifiedTime || ''}::${file.name || ''}`;
}

/**
 * Computes cosine similarity between two embedding vectors as an integer percentage.
 * Strictly capped at 99% because semantic similarity never proves identical file bytes.
 */
export function cosineSimilarityPercent(
  vecA: ArrayLike<number>,
  vecB: ArrayLike<number>
): number {
  const len = vecA?.length ?? 0;
  if (len === 0 || len !== (vecB?.length ?? 0)) {
    return 0;
  }

  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < len; i++) {
    const a = vecA[i];
    const b = vecB[i];
    dot += a * b;
    magA += a * a;
    magB += b * b;
  }
  if (magA === 0 || magB === 0) return 0;

  const cosine = dot / (Math.sqrt(magA) * Math.sqrt(magB));
  if (!Number.isFinite(cosine)) return 0;
  return Math.min(99, Math.max(0, Math.round(cosine * 100)));
}

function findModelOptionById(modelId: string): EmbeddingModelOption {
  const found = Object.values(EMBEDDING_MODELS).find(m => m.id === modelId);
  if (!found) {
    throw new Error(`Model "${modelId}" is not in the pinned integrity manifest.`);
  }
  return found;
}

export const ORT_MJS_URL = `${ORT_WASM_CDN_PATH}ort-wasm-simd-threaded.mjs`;
export const ORT_WASM_URL = `${ORT_WASM_CDN_PATH}ort-wasm-simd-threaded.wasm`;

export function buildWorkerSource(): string {
  return `
let extractor = null;
let loadedKey = null;
let runtimeModule = null;
let verifiedOrtWasmPaths = null;
let activeManifest = {};
let activeRequestId = null;
let fetchPatched = false;
const originalFetch = self.fetch.bind(self);
const verifiedSet = new Set();

const CACHE_NAME = ${JSON.stringify(TRANSFORMERS_CACHE_NAME)};
const TRANSFORMERS_URL = ${JSON.stringify(TRANSFORMERS_CDN_URL)};
const ORT_MJS_URL = ${JSON.stringify(ORT_MJS_URL)};
const ORT_WASM_URL = ${JSON.stringify(ORT_WASM_URL)};

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verifyBytes(buffer, expected, label) {
  if (!expected || !expected.sha256) {
    throw new Error('Integrity manifest missing for ' + label + '; refusing unverified artifact.');
  }
  if (buffer.byteLength !== expected.size) {
    throw new Error('Integrity mismatch for ' + label + ': expected ' + expected.size + ' bytes, got ' + buffer.byteLength + '.');
  }
  const actual = await sha256Hex(buffer);
  if (actual !== expected.sha256.toLowerCase()) {
    throw new Error('SHA-256 mismatch for ' + label + '. Download rejected.');
  }
}

function getRequestUrl(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input.url === 'string') return input.url;
  return String(input);
}

function hasRequiredArtifactsVerified(modelId, revision) {
  const modelWeightsUrl = 'https://huggingface.co/' + modelId + '/resolve/' + revision + '/onnx/model_quantized.onnx';
  return (
    verifiedSet.has(TRANSFORMERS_URL) &&
    verifiedSet.has(ORT_MJS_URL) &&
    verifiedSet.has(ORT_WASM_URL) &&
    verifiedSet.has(modelWeightsUrl)
  );
}

async function fetchVerified(url, manifest, contentTypeFallback, reportProgress) {
  const expected = manifest[url];
  if (!expected) {
    throw new Error('Blocked unpinned ONNX artifact URL: ' + url);
  }
  const label = url.split('/').pop() || url;
  const cache = typeof caches !== 'undefined' ? await caches.open(CACHE_NAME) : null;

  if (cache) {
    const hit = await cache.match(url);
    if (hit) {
      const buf = await hit.arrayBuffer();
      try {
        await verifyBytes(buf, expected, label);
        verifiedSet.add(url);
        return new Response(buf, {
          status: 200,
          headers: { 'Content-Type': hit.headers.get('Content-Type') || contentTypeFallback },
        });
      } catch {
        // Evict tampered or corrupted cache entry before refetching
        await cache.delete(url);
      }
    }
  }

  const res = await originalFetch(url, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) {
    throw new Error('Failed to download ' + label + ' (' + res.status + ' ' + res.statusText + ').');
  }
  const declaredLen = Number(res.headers.get('content-length') || 0);
  if (declaredLen > 0 && expected.size > 0 && declaredLen > expected.size) {
    throw new Error('Integrity mismatch for ' + label + ': content-length ' + declaredLen + ' exceeds expected ' + expected.size + ' bytes.');
  }
  const total = expected.size || declaredLen || 0;
  let buffer;
  if (res.body && typeof res.body.getReader === 'function' && total > 0) {
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (expected.size > 0 && received > expected.size) {
        await reader.cancel().catch(() => {});
        throw new Error('Integrity mismatch for ' + label + ': stream exceeded expected ' + expected.size + ' bytes.');
      }
      chunks.push(value);
      if (reportProgress) {
        const pct = Math.max(5, Math.min(99, Math.round((received / total) * 100)));
        reportProgress(pct, 'Downloading ' + label + ' (' + pct + '%)');
      }
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    buffer = merged.buffer;
  } else {
    buffer = await res.arrayBuffer();
    if (expected.size > 0 && buffer.byteLength > expected.size) {
      throw new Error('Integrity mismatch for ' + label + ': response exceeded expected ' + expected.size + ' bytes.');
    }
  }

  await verifyBytes(buffer, expected, label);
  verifiedSet.add(url);

  const contentType = res.headers.get('Content-Type') || contentTypeFallback;
  const response = new Response(buffer, {
    status: 200,
    headers: { 'Content-Type': contentType },
  });
  if (cache) {
    await cache.put(url, response.clone());
  }
  return response;
}

function installFetchGuard() {
  if (fetchPatched) return;
  fetchPatched = true;
  // Intercept direct self.fetch() calls inside onnxruntime-web as well as Transformers.js.
  self.fetch = (input, init) => {
    const reqUrl = getRequestUrl(input);
    // Allow already-verified local blob: URLs created by this worker (e.g. ORT WASM/MJS blobs).
    if (reqUrl.startsWith('blob:')) {
      return originalFetch(input, init);
    }
    const method = (init?.method || (input && typeof input.method === 'string' ? input.method : 'GET')).toUpperCase();
    if (method !== 'GET') {
      return Promise.reject(new Error('Blocked non-GET request inside ONNX worker: ' + reqUrl));
    }
    const fallbackType = reqUrl.endsWith('.wasm')
      ? 'application/wasm'
      : reqUrl.endsWith('.mjs') || reqUrl.endsWith('.js')
        ? 'application/javascript'
        : 'application/octet-stream';
    return fetchVerified(reqUrl, activeManifest, fallbackType, (pct, detail) => {
      self.postMessage({ type: 'progress', requestId: activeRequestId, phase: 'loading', percent: pct, detail });
    });
  };
}

async function ensureVerifiedOrtWasmPaths(manifest) {
  if (verifiedOrtWasmPaths) return verifiedOrtWasmPaths;
  self.postMessage({ type: 'progress', requestId: activeRequestId, phase: 'loading', percent: 18, detail: 'Downloading & verifying ONNX WASM runtime…' });
  const [mjsRes, wasmRes] = await Promise.all([
    fetchVerified(ORT_MJS_URL, manifest, 'application/javascript', (pct, detail) => {
      self.postMessage({ type: 'progress', requestId: activeRequestId, phase: 'loading', percent: Math.min(25, pct), detail });
    }),
    fetchVerified(ORT_WASM_URL, manifest, 'application/wasm', (pct, detail) => {
      self.postMessage({ type: 'progress', requestId: activeRequestId, phase: 'loading', percent: Math.min(45, Math.max(20, Math.round(pct * 0.45))), detail });
    }),
  ]);
  const [mjsBuf, wasmBuf] = await Promise.all([mjsRes.arrayBuffer(), wasmRes.arrayBuffer()]);
  verifiedOrtWasmPaths = {
    mjs: URL.createObjectURL(new Blob([mjsBuf], { type: 'application/javascript' })),
    wasmBinary: new Uint8Array(wasmBuf),
  };
  return verifiedOrtWasmPaths;
}

async function ensureRuntime(manifest) {
  if (runtimeModule) return runtimeModule;
  installFetchGuard();
  self.postMessage({ type: 'progress', requestId: activeRequestId, phase: 'loading', percent: 5, detail: 'Downloading & verifying ONNX runtime…' });
  const runtimeRes = await fetchVerified(TRANSFORMERS_URL, manifest, 'application/javascript', (pct, detail) => {
    self.postMessage({ type: 'progress', requestId: activeRequestId, phase: 'loading', percent: Math.min(18, pct), detail });
  });
  const runtimeCode = await runtimeRes.text();
  const runtimeBlobUrl = URL.createObjectURL(new Blob([runtimeCode], { type: 'application/javascript' }));
  try {
    runtimeModule = await import(runtimeBlobUrl);
  } finally {
    URL.revokeObjectURL(runtimeBlobUrl);
  }
  return runtimeModule;
}

async function ensureExtractor(modelId, revision, manifest) {
  const key = modelId + '@' + revision;
  activeManifest = manifest || {};
  if (extractor && loadedKey === key) return extractor;

  const mod = await ensureRuntime(activeManifest);
  const ortPaths = await ensureVerifiedOrtWasmPaths(activeManifest);
  const { pipeline, env } = mod;

  env.allowLocalModels = false;
  env.useBrowserCache = false; // We manage SHA-256 verified Cache API storage exclusively
  env.useCustomCache = false;
  env.fetch = (input, init) => self.fetch(input, init);
  if (env.backends?.onnx?.wasm) {
    // Single-threaded so GitHub Pages works without COOP/COEP SharedArrayBuffer headers
    env.backends.onnx.wasm.numThreads = 1;
    env.backends.onnx.wasm.wasmPaths = { mjs: ortPaths.mjs };
    env.backends.onnx.wasm.wasmBinary = ortPaths.wasmBinary;
  }

  const loaded = await pipeline('feature-extraction', modelId, {
    revision,
    device: 'wasm',
    dtype: 'q8',
    progress_callback: (info) => {
      if (!info) return;
      const pct = typeof info.progress === 'number'
        ? Math.max(5, Math.min(99, Math.round(info.progress)))
        : 10;
      const fileLabel = info.file ? String(info.file) : 'model';
      const detail = info.status === 'ready'
        ? 'Model verified & ready'
        : 'Verifying ' + fileLabel + ' (' + pct + '%)';
      self.postMessage({ type: 'progress', requestId: activeRequestId, phase: 'loading', percent: pct, detail });
    },
  });

  const fullyVerified = hasRequiredArtifactsVerified(modelId, revision);
  extractor = loaded;
  loadedKey = key;
  self.postMessage({
    type: 'progress',
    requestId: activeRequestId,
    phase: 'ready',
    percent: 100,
    detail: fullyVerified
      ? 'Runtime, WASM & model SHA-256 verified (' + verifiedSet.size + ' artifacts)'
      : 'Loaded with incomplete verification (' + verifiedSet.size + ' verified artifact(s))',
    integrityVerified: fullyVerified,
  });
  return extractor;
}

self.onmessage = async (event) => {
  const { requestId, type, modelId, revision, manifest, items } = event.data || {};
  activeRequestId = requestId ?? null;
  try {
    if (type === 'embed') {
      const pipe = await ensureExtractor(modelId, revision, manifest || {});
      const fullyVerified = hasRequiredArtifactsVerified(modelId, revision);
      const vectors = {};
      const list = Array.isArray(items) ? items : [];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const output = await pipe(item.text, { pooling: 'mean', normalize: true });
        vectors[item.key] = Array.from(output.data);
        const pct = Math.round(((i + 1) / Math.max(1, list.length)) * 100);
        self.postMessage({
          type: 'progress',
          requestId,
          phase: 'embedding',
          percent: pct,
          detail: 'Embedding metadata ' + (i + 1) + '/' + list.length,
          integrityVerified: fullyVerified,
        });
      }
      self.postMessage({
        type: 'result',
        requestId,
        vectors,
        verifiedArtifacts: verifiedSet.size,
        integrityVerified: fullyVerified,
        modelRevision: revision,
      });
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      requestId,
      message: err?.message || String(err),
    });
  } finally {
    if (activeRequestId === requestId) activeRequestId = null;
  }
};
`;
}

export interface EmbeddingWorkerClient {
  embed: (
    modelId: string,
    items: EmbeddingBatchItem[],
    onProgress?: (event: EmbeddingProgressEvent) => void
  ) => Promise<EmbeddingBatchResult>;
  terminate: () => void;
}

export function createEmbeddingWorkerClient(): EmbeddingWorkerClient {
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    return {
      embed: async () => {
        throw new Error('Web Workers are not supported in this browser environment.');
      },
      terminate: () => {},
    };
  }

  let worker: Worker | null = null;
  let workerUrl: string | null = null;
  let nextId = 1;
  const pendingRejects = new Map<number, (err: Error) => void>();

  const ensureWorker = () => {
    if (worker) return worker;
    const blob = new Blob([buildWorkerSource()], { type: 'text/javascript' });
    workerUrl = URL.createObjectURL(blob);
    worker = new Worker(workerUrl, { type: 'module' });
    return worker;
  };

  const terminate = () => {
    const rejects = Array.from(pendingRejects.values());
    pendingRejects.clear();
    for (const reject of rejects) {
      reject(new Error('Embedding cancelled.'));
    }
    if (worker) {
      worker.terminate();
      worker = null;
    }
    if (workerUrl) {
      URL.revokeObjectURL(workerUrl);
      workerUrl = null;
    }
  };

  const embed: EmbeddingWorkerClient['embed'] = (modelId, items, onProgress) => {
    if (items.length === 0) {
      const model = findModelOptionById(modelId);
      return Promise.resolve({
        vectors: {},
        verifiedArtifacts: 0,
        integrityVerified: false,
        modelRevision: model.revision,
      });
    }
    const model = findModelOptionById(modelId);
    const manifest = buildPinnedArtifactManifest(model);
    const w = ensureWorker();
    const requestId = nextId++;

    return new Promise((resolve, reject) => {
      pendingRejects.set(requestId, reject);

      const cleanup = () => {
        w.removeEventListener('message', onMessage);
        w.removeEventListener('error', onError);
        pendingRejects.delete(requestId);
      };

      const onMessage = (event: MessageEvent) => {
        const data = event.data;
        if (!data) return;
        if (data.type === 'progress') {
          if (typeof data.requestId === 'number' && data.requestId !== requestId) return;
          onProgress?.({
            phase: data.phase,
            percent: data.percent,
            detail: data.detail,
            integrityVerified: Boolean(data.integrityVerified),
          });
          return;
        }
        if (data.requestId !== requestId) return;
        cleanup();
        if (data.type === 'result') {
          resolve({
            vectors: data.vectors || {},
            verifiedArtifacts: Number(data.verifiedArtifacts) || 0,
            integrityVerified: Boolean(data.integrityVerified),
            modelRevision: data.modelRevision || model.revision,
          });
        } else if (data.type === 'error') {
          reject(new Error(data.message || 'Failed to compute local neural embeddings.'));
        }
      };

      const onError = (err: ErrorEvent) => {
        cleanup();
        reject(new Error(err.message || 'Embedding worker failed to start.'));
      };

      w.addEventListener('message', onMessage);
      w.addEventListener('error', onError);
      w.postMessage({
        requestId,
        type: 'embed',
        modelId: model.id,
        revision: model.revision,
        manifest,
        items,
      });
    });
  };

  return { embed, terminate };
}

/**
 * Deletes the browser Cache API store populated by verified Transformers.js artifacts.
 */
export async function clearBrowserModelCache(): Promise<boolean> {
  if (typeof caches === 'undefined') return false;
  return caches.delete(TRANSFORMERS_CACHE_NAME);
}
