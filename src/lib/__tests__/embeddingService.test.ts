import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  EMBEDDING_MODELS,
  TRANSFORMERS_CDN_URL,
  ORT_WASM_CDN_PATH,
  TRANSFORMERS_CACHE_NAME,
  buildPinnedArtifactManifest,
  verifyArtifactIntegrity,
  sha256Hex,
  buildFileEmbeddingText,
  embeddingCacheKey,
  cosineSimilarityPercent,
  createEmbeddingWorkerClient,
  clearBrowserModelCache,
} from '../embeddingService';
import { DriveFile } from '../../types';

function makeFile(overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id: 'file-1',
    name: 'वित्तीय बजट रिपोर्ट 2026.pdf',
    mimeType: 'application/pdf',
    size: 4096,
    modifiedTime: '2026-12-01T00:00:00Z',
    createdTime: '2026-12-01T00:00:00Z',
    category: 'pdf',
    isOffline: false,
    isEncrypted: false,
    contentHash: '',
    tags: ['finance', 'बजट'],
    semanticSummary: 'Annual budget projections and expenses',
    starred: false,
    ...overrides,
  };
}

describe('embeddingService (pinned revision, SHA-256 manifest, worker lifecycle)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('pins immutable CDN URLs and exact 40-char Hugging Face commit revisions', () => {
    expect(TRANSFORMERS_CDN_URL).toContain('@4.4.0/dist/transformers.web.min.js');
    expect(ORT_WASM_CDN_PATH).toContain('onnxruntime-web@1.31.1/dist/');
    expect(EMBEDDING_MODELS.multilingual.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(EMBEDDING_MODELS.compact.revision).toMatch(/^[0-9a-f]{40}$/);

    const manifest = buildPinnedArtifactManifest(EMBEDDING_MODELS.compact);
    const modelUrl = `https://huggingface.co/${EMBEDDING_MODELS.compact.id}/resolve/${EMBEDDING_MODELS.compact.revision}/onnx/model_quantized.onnx`;
    expect(manifest[modelUrl]).toBeDefined();
    expect(manifest[modelUrl].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest[TRANSFORMERS_CDN_URL]).toBeDefined();
  });

  it('verifies artifact byte length and SHA-256 digest and fails closed on tampering or missing manifest', async () => {
    const payload = new TextEncoder().encode('verified-model-bytes').buffer;
    const expectedHash = await sha256Hex(payload);

    await expect(
      verifyArtifactIntegrity(payload, { size: payload.byteLength, sha256: expectedHash }, 'test.bin')
    ).resolves.toBe(expectedHash);

    await expect(
      verifyArtifactIntegrity(payload, { size: payload.byteLength + 1, sha256: expectedHash }, 'test.bin')
    ).rejects.toThrow(/expected .* bytes/);

    await expect(
      verifyArtifactIntegrity(payload, { size: payload.byteLength, sha256: '0'.repeat(64) }, 'test.bin')
    ).rejects.toThrow(/SHA-256 mismatch/);

    await expect(verifyArtifactIntegrity(payload, undefined, 'unpinned.bin')).rejects.toThrow(
      /Integrity manifest missing/
    );
  });

  it('builds metadata-only text preserving Devanagari without file bytes', () => {
    const text = buildFileEmbeddingText(makeFile());
    expect(text).toContain('वित्तीय बजट रिपोर्ट 2026.pdf');
    expect(text).toContain('category: pdf');
    expect(text).toContain('tags: finance, बजट');
    expect(text).toContain('Annual budget projections and expenses');
  });

  it('generates cache keys sensitive to modelId, revision, fileId, modifiedTime, and name', () => {
    const base = makeFile();
    const k1 = embeddingCacheKey(base, EMBEDDING_MODELS.multilingual.id, EMBEDDING_MODELS.multilingual.revision);
    const k2 = embeddingCacheKey(base, EMBEDDING_MODELS.multilingual.id, 'deadbeef');
    const k3 = embeddingCacheKey(base, EMBEDDING_MODELS.compact.id, EMBEDDING_MODELS.compact.revision);
    const k4 = embeddingCacheKey(
      { ...base, modifiedTime: '2026-12-02T00:00:00Z' },
      EMBEDDING_MODELS.multilingual.id,
      EMBEDDING_MODELS.multilingual.revision
    );

    expect(k1).not.toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).not.toBe(k4);
  });

  it('computes cosine similarity clamped strictly to 0–99%', () => {
    expect(cosineSimilarityPercent([1, 2, 3], [1, 2, 3])).toBe(99);
    expect(cosineSimilarityPercent([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarityPercent([1, 0], [-1, 0])).toBe(0);
    expect(cosineSimilarityPercent([], [])).toBe(0);
    expect(cosineSimilarityPercent([1, 2], [1, 2, 3])).toBe(0);
    expect(cosineSimilarityPercent([0, 0], [1, 1])).toBe(0);
    expect(cosineSimilarityPercent([1, 0], [1, 1])).toBe(71);
  });

  it('handles worker inference result, progress events, runtime error, and cancellation', async () => {
    type Listener = (ev: any) => void;
    let lastWorker: MockWorker | null = null;
    class MockWorker {
      listeners = new Map<string, Set<Listener>>();
      terminated = false;
      constructor(_url: string, _opts?: unknown) {
        lastWorker = this;
      }
      addEventListener(type: string, fn: Listener) {
        const set = this.listeners.get(type) || new Set();
        set.add(fn);
        this.listeners.set(type, set);
      }
      removeEventListener(type: string, fn: Listener) {
        this.listeners.get(type)?.delete(fn);
      }
      emit(type: string, data: any) {
        for (const fn of this.listeners.get(type) || []) fn(data);
      }
      postMessage(msg: any) {
        if (msg.items?.[0]?.key === 'k-ok') {
          this.emit('message', {
            data: { type: 'progress', phase: 'loading', percent: 50, detail: 'Verifying model', integrityVerified: false },
          });
          this.emit('message', {
            data: {
              type: 'result',
              requestId: msg.requestId,
              vectors: { 'k-ok': [0.5, 0.5] },
              verifiedArtifacts: 7,
              modelRevision: msg.revision,
            },
          });
        } else if (msg.items?.[0]?.key === 'k-err') {
          this.emit('message', {
            data: { type: 'error', requestId: msg.requestId, message: 'SHA-256 mismatch' },
          });
        }
      }
      terminate() {
        this.terminated = true;
      }
    }

    vi.stubGlobal('Worker', MockWorker);
    const client = createEmbeddingWorkerClient();
    const progressEvents: number[] = [];

    const res = await client.embed(
      EMBEDDING_MODELS.compact.id,
      [{ key: 'k-ok', text: 'Budget report' }],
      evt => progressEvents.push(evt.percent)
    );
    expect(progressEvents).toEqual([50]);
    expect(res.vectors['k-ok']).toEqual([0.5, 0.5]);
    expect(res.verifiedArtifacts).toBe(7);
    expect(res.modelRevision).toBe(EMBEDDING_MODELS.compact.revision);

    await expect(
      client.embed(EMBEDDING_MODELS.compact.id, [{ key: 'k-err', text: 'Bad' }])
    ).rejects.toThrow('SHA-256 mismatch');

    const pendingCancel = client.embed(EMBEDDING_MODELS.compact.id, [{ key: 'k-hang', text: 'Wait' }]);
    client.terminate();
    await expect(pendingCancel).rejects.toThrow('Embedding cancelled.');
    expect(lastWorker!.terminated).toBe(true);
  });

  it('clears only the verified Transformers.js browser Cache API bucket', async () => {
    const deleteMock = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('caches', { delete: deleteMock });

    const removed = await clearBrowserModelCache();
    expect(removed).toBe(true);
    expect(deleteMock).toHaveBeenCalledWith(TRANSFORMERS_CACHE_NAME);
  });
});
