export const EMBED_CONFIG = {
  endpoint:
    (typeof import.meta !== 'undefined' && import.meta.env?.VITE_EMBED_ENDPOINT) ||
    'https://drive-embed-worker.pages.dev/api/embed',
  model: 'text-embedding-004',
  version: 1,
  dimension: 768,
  maxTextsPerBatch: 64,
  maxCharsPerText: 2048,
};

export function isEmbedConfigured(): boolean {
  return Boolean(EMBED_CONFIG.endpoint && EMBED_CONFIG.endpoint.startsWith('http'));
}
