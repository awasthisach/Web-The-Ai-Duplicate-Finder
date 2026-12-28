let fallbackSequence = 0;

/** Generate collision-resistant IDs for locally created records. */
export function createUniqueId(prefix: string): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.randomUUID) {
    return `${prefix}-${cryptoApi.randomUUID()}`;
  }

  if (cryptoApi?.getRandomValues) {
    const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
    const randomPart = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${prefix}-${randomPart}`;
  }

  // Last-resort fallback for restricted runtimes; sequence prevents same-ms collisions.
  fallbackSequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${fallbackSequence.toString(36)}`;
}
