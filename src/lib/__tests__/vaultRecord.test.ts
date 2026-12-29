import { describe, expect, it } from 'vitest';
import { decodeVaultNotePayload, encodeVaultNotePayload } from '../vaultRecord';

describe('vault record payload versioning', () => {
  it('round-trips note content and private metadata in the v2 payload', () => {
    const metadata = {
      name: 'गोपनीय शीर्षक',
      category: 'document' as const,
      tags: ['private', 'व्यक्तिगत'],
      description: 'गोपनीय विवरण',
      size: 24,
      createdTime: '2026-12-28T00:00:00.000Z',
    };

    const encoded = encodeVaultNotePayload('निजी सामग्री', metadata);
    const decoded = decodeVaultNotePayload(encoded);

    expect(decoded).toEqual({
      version: 2,
      content: 'निजी सामग्री',
      metadata,
    });
  });

  it('keeps legacy body-only AES-GCM plaintext readable', () => {
    expect(decodeVaultNotePayload('old encrypted note body')).toEqual({
      version: 1,
      content: 'old encrypted note body',
      metadata: null,
    });
  });

  it('rejects malformed versioned payloads instead of silently treating them as notes', () => {
    expect(() => decodeVaultNotePayload(JSON.stringify({
      version: 2,
      content: 42,
      metadata: {},
    }))).toThrow('Invalid encrypted vault note payload.');
  });
});
