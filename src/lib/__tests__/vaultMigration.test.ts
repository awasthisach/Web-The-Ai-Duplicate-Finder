import { describe, expect, it } from 'vitest';
import { decryptVaultText } from '../vaultCrypto';
import { decodeVaultNotePayload } from '../vaultRecord';
import { migrateVaultNoteToV2 } from '../vaultMigration';
import type { VaultFile } from '../../types';

const legacyNote: VaultFile = {
  id: 'legacy-1',
  name: 'Old private title',
  encryptedData: 'legacy-ciphertext',
  iv: 'legacy-iv',
  salt: 'legacy-salt',
  size: 31,
  createdTime: '2026-01-02T03:04:05.000Z',
  category: 'document',
  tags: ['private'],
  description: 'Old description',
};

describe('legacy vault note migration', () => {
  it('re-encrypts the decrypted body and legacy metadata as a v2 record without changing identity', async () => {
    const migrated = await migrateVaultNoteToV2(legacyNote, 'पुराना निजी संदेश', 'new strong passphrase');
    expect(migrated).toMatchObject({
      id: legacyNote.id,
      formatVersion: 2,
      name: 'Encrypted note',
      size: 0,
      createdTime: legacyNote.createdTime,
      category: 'document',
      tags: [],
    });

    const plaintext = await decryptVaultText(migrated, 'new strong passphrase');
    expect(decodeVaultNotePayload(plaintext)).toEqual({
      version: 2,
      content: 'पुराना निजी संदेश',
      metadata: {
        name: 'Old private title',
        category: 'document',
        tags: ['private'],
        description: 'Old description',
        size: 31,
        createdTime: legacyNote.createdTime,
      },
    });
  });

  it('does not migrate an already versioned v2 record', async () => {
    await expect(migrateVaultNoteToV2(
      { ...legacyNote, formatVersion: 2 },
      'body',
      'new strong passphrase'
    )).rejects.toThrow('This vault note is already using encrypted metadata.');
  });

  it('rejects a weak new passphrase without producing a replacement record', async () => {
    await expect(migrateVaultNoteToV2(legacyNote, 'body', 'too-short')).rejects.toThrow(
      'Passphrase must be at least 12 characters.'
    );
  });
});
