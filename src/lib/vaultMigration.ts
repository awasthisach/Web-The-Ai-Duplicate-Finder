import type { VaultFile } from '../types';
import { encryptVaultText } from './vaultCrypto';
import type { VaultNoteMetadata } from './vaultRecord';
import { encodeVaultNotePayload } from './vaultRecord';

/**
 * Re-encrypts an already unlocked legacy note into the v2 envelope.
 * The caller must persist the returned record before replacing the old one.
 */
export async function migrateVaultNoteToV2(
  legacyFile: VaultFile,
  decryptedContent: string,
  newPassphrase: string
): Promise<VaultFile> {
  if (legacyFile.formatVersion === 2) {
    throw new Error('This vault note is already using encrypted metadata.');
  }

  const metadata: VaultNoteMetadata = {
    name: typeof legacyFile.name === 'string' && legacyFile.name.trim()
      ? legacyFile.name
      : 'Legacy note',
    category: legacyFile.category || 'document',
    tags: Array.isArray(legacyFile.tags)
      ? legacyFile.tags.filter((tag): tag is string => typeof tag === 'string')
      : [],
    ...(typeof legacyFile.description === 'string'
      ? { description: legacyFile.description }
      : {}),
    size: Number.isFinite(legacyFile.size) && legacyFile.size >= 0
      ? legacyFile.size
      : new TextEncoder().encode(decryptedContent).byteLength,
    createdTime: legacyFile.createdTime,
  };

  const encrypted = await encryptVaultText(
    encodeVaultNotePayload(decryptedContent, metadata),
    newPassphrase
  );

  return {
    ...legacyFile,
    formatVersion: 2,
    name: 'Encrypted note',
    encryptedData: encrypted.encryptedData,
    iv: encrypted.iv,
    salt: encrypted.salt,
    size: 0,
    createdTime: '',
    category: 'document',
    tags: [],
    description: undefined,
  };
}
