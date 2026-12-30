/**
 * Client-side zero-knowledge encryption for Privacy Vault items.
 * Uses Web Crypto API: PBKDF2 (SHA-256) + AES-GCM (256-bit).
 * - Version 1 (legacy, missing kdfVersion): 310,000 iterations.
 * - Version 2 (current): 600,000 iterations.
 */

export const PBKDF2_ITERATIONS_V1 = 310_000;
export const PBKDF2_ITERATIONS_V2 = 600_000;
export const VAULT_KDF_VERSION_CURRENT = 2;
export const VAULT_CIPHER_VERSION_CURRENT = 2;
export const VAULT_AUTO_LOCK_MS = 5 * 60 * 1000;
const SALT_LENGTH = 16;
const IV_LENGTH = 12;

export function getPbkdf2IterationsForVersion(kdfVersion?: 1 | 2): number {
  return kdfVersion === 2 ? PBKDF2_ITERATIONS_V2 : PBKDF2_ITERATIONS_V1;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number
): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export interface EncryptedPayload {
  encryptedData: string;
  iv: string;
  salt: string;
  kdfVersion?: 1 | 2;
  cipherVersion?: 1 | 2;
}

export async function encryptVaultText(plaintext: string, passphrase: string): Promise<EncryptedPayload> {
  if (!passphrase || passphrase.length < 12) {
    throw new Error('Passphrase must be at least 12 characters.');
  }
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Web Crypto API is unavailable in this browser context.');
  }

  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(SALT_LENGTH)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(IV_LENGTH)));
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS_V2);
  const encoded = new TextEncoder().encode(plaintext);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);

  return {
    encryptedData: bytesToBase64(new Uint8Array(ciphertext)),
    iv: bytesToBase64(iv),
    salt: bytesToBase64(salt),
    kdfVersion: VAULT_KDF_VERSION_CURRENT,
    cipherVersion: VAULT_CIPHER_VERSION_CURRENT,
  };
}

export async function decryptVaultText(payload: EncryptedPayload, passphrase: string): Promise<string> {
  if (!passphrase) {
    throw new Error('Please enter your passphrase to decrypt.');
  }
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Web Crypto API is unavailable in this browser context.');
  }

  const salt = base64ToBytes(payload.salt);
  const iv = base64ToBytes(payload.iv);
  const ciphertext = base64ToBytes(payload.encryptedData);
  const iterations = getPbkdf2IterationsForVersion(payload.kdfVersion);
  const key = await deriveKey(passphrase, salt, iterations);

  try {
    const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return new TextDecoder().decode(decrypted);
  } catch {
    throw new Error('Incorrect passphrase or corrupted vault data.');
  }
}

export async function computeSha256Hex(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}
