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
    kdfVersion: encrypted.kdfVersion,
    cipherVersion: encrypted.cipherVersion,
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

/** Detects pre-AES-GCM base64-only records that must not be auto-decoded. */
export function isLegacyBase64VaultRecord(file: Pick<VaultFile, 'iv' | 'salt'>): boolean {
  return file.iv.startsWith('iv-') && file.salt.startsWith('salt-');
}

/** True when an encrypted Vault record uses KDF/cipher version < 2 and should be re-encrypted on unlock. */
export function needsVaultKdfUpgrade(file: Pick<VaultFile, 'iv' | 'salt' | 'kdfVersion' | 'cipherVersion'>): boolean {
  if (isLegacyBase64VaultRecord(file)) return false;
  return file.kdfVersion !== 2 || file.cipherVersion !== 2;
}

/**
 * Re-encrypts an already decrypted v1-KDF vault record using v2 parameters
 * (PBKDF2-SHA256 600,000 iterations, kdfVersion: 2, cipherVersion: 2) while
 * keeping its existing envelope format and identity intact.
 */
export async function upgradeVaultRecordKdf(
  record: VaultFile,
  decryptedRawPayload: string,
  passphrase: string
): Promise<VaultFile> {
  if (isLegacyBase64VaultRecord(record)) {
    throw new Error('Legacy unencrypted note must be re-entered to migrate.');
  }
  const encrypted = await encryptVaultText(decryptedRawPayload, passphrase);
  return {
    ...record,
    encryptedData: encrypted.encryptedData,
    iv: encrypted.iv,
    salt: encrypted.salt,
    kdfVersion: encrypted.kdfVersion,
    cipherVersion: encrypted.cipherVersion,
  };
}

/** Confirms a persisted v2 record read back from storage matches the written ciphertext and KDF version. */
export function verifyPersistedVaultV2Record(
  expected: VaultFile,
  readBack: VaultFile | null | undefined
): boolean {
  if (!readBack) return false;
  return (
    readBack.id === expected.id &&
    readBack.kdfVersion === 2 &&
    readBack.cipherVersion === 2 &&
    readBack.encryptedData === expected.encryptedData &&
    readBack.iv === expected.iv &&
    readBack.salt === expected.salt
  );
}

/**
 * Safely migrates a v1 record to v2 (D5):
 * - Does not start migration or call `write` unless `decryptedRawPayload` is already unlocked.
 * - Never reports success until the v2 record is written AND read back and verified.
 * - On any write/read-back error or mismatch, throws so callers retain the v1 record.
 */
export async function upgradeVaultRecordKdfWithReadback(opts: {
  record: VaultFile;
  decryptedRawPayload: string;
  passphrase: string;
  write: (upgraded: VaultFile) => Promise<void>;
  readBack: (id: string) => Promise<VaultFile | null | undefined>;
}): Promise<VaultFile> {
  const upgraded = await upgradeVaultRecordKdf(
    opts.record,
    opts.decryptedRawPayload,
    opts.passphrase
  );
  await opts.write(upgraded);
  const persisted = await opts.readBack(upgraded.id);
  if (!verifyPersistedVaultV2Record(upgraded, persisted)) {
    throw new Error('Vault v2 upgrade read-back verification failed; original v1 record kept.');
  }
  return upgraded;
}

/**
 * Returns the toast message for a Vault update (Task 1d).
 * Shows the "migrated / encrypted" message only when formatVersion actually
 * changes from v1 (unset/1) to v2; ordinary edits and KDF-only updates show
 * the normal saved message.
 */
export function getVaultUpdateToastMessage(
  previous: Pick<VaultFile, 'formatVersion'> | undefined,
  updated: Pick<VaultFile, 'formatVersion'>
): string {
  if (previous?.formatVersion !== 2 && updated.formatVersion === 2) {
    return 'Vault note migrated. Its title and metadata are now encrypted.';
  }
  return 'Vault note saved.';
}
