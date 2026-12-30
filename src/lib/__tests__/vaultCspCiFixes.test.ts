import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decryptVaultText,
  encryptVaultText,
  PBKDF2_ITERATIONS_V1,
  PBKDF2_ITERATIONS_V2,
  VAULT_AUTO_LOCK_MS,
} from '../vaultCrypto';
import { startVaultAutoLockTimer } from '../vaultAutoLock';
import {
  commitVaultUpdateWithReadback,
  getVaultUpdateToastMessage,
  isLegacyBase64VaultRecord,
  needsVaultKdfUpgrade,
  upgradeVaultRecordKdf,
  upgradeVaultRecordKdfWithReadback,
  verifyPersistedVaultV2Record,
} from '../vaultMigration';
import {
  buildWorkerSource,
  EMBEDDING_MODELS,
  ORT_MJS_URL,
  ORT_WASM_URL,
  RUNTIME_ARTIFACT_MANIFEST,
  TRANSFORMERS_CDN_URL,
} from '../embeddingService';
import type { VaultFile } from '../../types';

const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), '../../../.github/workflows');

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function encryptLegacyV1Record(plaintext: string, passphrase: string): Promise<VaultFile> {
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS_V1, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext)
  );
  return {
    id: 'vault-v1-test',
    name: 'Legacy AES Note',
    encryptedData: bytesToBase64(new Uint8Array(ciphertext)),
    iv: bytesToBase64(iv),
    salt: bytesToBase64(salt),
    size: plaintext.length,
    createdTime: '2026-01-01T00:00:00.000Z',
    category: 'document',
    tags: ['legacy'],
  };
}

describe('Vault KDF v2, auto-lock, legacy guard, CSP/ONNX manifest, and CI workflow pins', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('encrypts new vault records with PBKDF2-SHA256 600,000 iterations and stores kdfVersion 2 / cipherVersion 2', async () => {
    const deriveSpy = vi.spyOn(crypto.subtle, 'deriveKey');
    const payload = await encryptVaultText('secret v2 payload', 'twelve-chars');

    expect(payload.kdfVersion).toBe(2);
    expect(payload.cipherVersion).toBe(2);
    expect(deriveSpy).toHaveBeenCalledTimes(1);
    const params = deriveSpy.mock.calls[0][0] as Pbkdf2Params;
    expect(params.name).toBe('PBKDF2');
    expect(params.iterations).toBe(PBKDF2_ITERATIONS_V2);
    expect(PBKDF2_ITERATIONS_V2).toBe(600_000);
    expect(params.hash).toBe('SHA-256');
  });

  it('rejects passphrases shorter than 12 characters', async () => {
    await expect(encryptVaultText('secret', '11-char-pwd')).rejects.toThrow(
      'Passphrase must be at least 12 characters.'
    );
  });

  it('decrypts a version 1 (310,000 iterations) record and re-encrypts it as version 2 (600,000 iterations)', async () => {
    const passphrase = 'strong-passphrase-123';
    const v1Record = await encryptLegacyV1Record('legacy secret note', passphrase);
    expect(v1Record.kdfVersion).toBeUndefined();
    expect(needsVaultKdfUpgrade(v1Record)).toBe(true);

    const deriveSpy = vi.spyOn(crypto.subtle, 'deriveKey');
    const plaintext = await decryptVaultText(v1Record, passphrase);
    expect(plaintext).toBe('legacy secret note');
    expect((deriveSpy.mock.calls[0][0] as Pbkdf2Params).iterations).toBe(PBKDF2_ITERATIONS_V1);

    const upgraded = await upgradeVaultRecordKdf(v1Record, plaintext, passphrase);
    expect(upgraded.id).toBe(v1Record.id);
    expect(upgraded.kdfVersion).toBe(2);
    expect(upgraded.cipherVersion).toBe(2);
    expect(needsVaultKdfUpgrade(upgraded)).toBe(false);
    expect((deriveSpy.mock.calls[1][0] as Pbkdf2Params).iterations).toBe(PBKDF2_ITERATIONS_V2);

    const decryptedAgain = await decryptVaultText(upgraded, passphrase);
    expect(decryptedAgain).toBe('legacy secret note');
    expect((deriveSpy.mock.calls[2][0] as Pbkdf2Params).iterations).toBe(PBKDF2_ITERATIONS_V2);
  });

  it('auto-locks after 5 minutes of inactivity and resets on user activity', () => {
    vi.useFakeTimers();
    let unlockedState: Record<string, string> = { note1: 'sensitive plaintext' };
    const lock = vi.fn(() => {
      unlockedState = {};
    });

    expect(VAULT_AUTO_LOCK_MS).toBe(5 * 60 * 1000);
    const controller = startVaultAutoLockTimer(lock, VAULT_AUTO_LOCK_MS);

    // Activity at 4 minutes resets the timer.
    vi.advanceTimersByTime(4 * 60 * 1000);
    expect(lock).not.toHaveBeenCalled();
    controller.reset();

    // 4 more minutes later (8 min total, 4 min idle) — still unlocked.
    vi.advanceTimersByTime(4 * 60 * 1000);
    expect(lock).not.toHaveBeenCalled();
    expect(unlockedState).toEqual({ note1: 'sensitive plaintext' });

    // After 5 full minutes of inactivity, auto-lock clears decrypted text.
    vi.advanceTimersByTime(60 * 1000);
    expect(lock).toHaveBeenCalledTimes(1);
    expect(unlockedState).toEqual({});
    controller.stop();
  });

  it('does not auto-decode legacy iv-/salt- base64 entries and requires manual re-entry', async () => {
    const legacyBase64Record: VaultFile = {
      id: 'legacy-b64-1',
      name: 'Old base64 note',
      encryptedData: btoa('should-never-auto-decode'),
      iv: 'iv-123456',
      salt: 'salt-123456',
      size: 24,
      createdTime: '2025-01-01T00:00:00.000Z',
      category: 'document',
      tags: [],
    };
    const atobSpy = vi.spyOn(globalThis, 'atob');
    expect(isLegacyBase64VaultRecord(legacyBase64Record)).toBe(true);
    expect(needsVaultKdfUpgrade(legacyBase64Record)).toBe(false);
    const write = vi.fn();
    const readBack = vi.fn();
    await expect(
      upgradeVaultRecordKdfWithReadback({
        record: legacyBase64Record,
        decryptedRawPayload: 'anything',
        passphrase: 'strong-passphrase-123',
        write,
        readBack,
      })
    ).rejects.toThrow('Legacy unencrypted note must be re-entered to migrate.');
    expect(atobSpy).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(readBack).not.toHaveBeenCalled();
  });

  it('removes unused JSEP entries and checks every activeManifest entry in hasRequiredArtifactsVerified', () => {
    const runtimeKeys = Object.keys(RUNTIME_ARTIFACT_MANIFEST);
    expect(runtimeKeys.some(k => k.includes('.jsep.'))).toBe(false);

    const src = buildWorkerSource();
    const harness = new Function(
      'self',
      'caches',
      'crypto',
      'URL',
      'Blob',
      'Response',
      `${src}\nreturn { hasRequiredArtifactsVerified, setManifest: (m) => { activeManifest = m; }, verifiedSet };`
    );
    const api = harness(
      { postMessage: vi.fn(), fetch: vi.fn() },
      undefined,
      globalThis.crypto,
      URL,
      Blob,
      Response
    );
    const modelId = EMBEDDING_MODELS.compact.id;
    const rev = EMBEDDING_MODELS.compact.revision;
    const weightsUrl = `https://huggingface.co/${modelId}/resolve/${rev}/onnx/model_quantized.onnx`;
    const configUrl = `https://huggingface.co/${modelId}/resolve/${rev}/config.json`;

    api.setManifest({
      [TRANSFORMERS_CDN_URL]: { size: 1, sha256: 'a'.repeat(64) },
      [ORT_MJS_URL]: { size: 1, sha256: 'a'.repeat(64) },
      [ORT_WASM_URL]: { size: 1, sha256: 'a'.repeat(64) },
      [weightsUrl]: { size: 1, sha256: 'a'.repeat(64) },
      [configUrl]: { size: 1, sha256: 'a'.repeat(64) },
    });

    api.verifiedSet.add(TRANSFORMERS_CDN_URL);
    api.verifiedSet.add(ORT_MJS_URL);
    api.verifiedSet.add(ORT_WASM_URL);
    api.verifiedSet.add(weightsUrl);
    // Missing config.json from activeManifest must return false.
    expect(api.hasRequiredArtifactsVerified(modelId, rev)).toBe(false);

    api.verifiedSet.add(configUrl);
    expect(api.hasRequiredArtifactsVerified(modelId, rev)).toBe(true);
  });

  it('pins every GitHub Actions uses: line to a 40-char commit SHA with a trailing tag comment and gates deploy on e2e', () => {
    const entries = readdirSync(workflowsDir)
      .filter(file => file.endsWith('.yml') || file.endsWith('.yaml'))
      .map(file => [file, readFileSync(join(workflowsDir, file), 'utf8')] as const);
    expect(entries.length).toBeGreaterThanOrEqual(3);

    const pinnedPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}\s+#\s*\S+/;
    let usesCount = 0;

    for (const [file, content] of entries) {
      for (const line of content.split(/\r?\n/)) {
        const match = line.match(/^\s*(?:-\s*)?uses:\s*(.+?)\s*$/);
        if (!match) continue;
        usesCount += 1;
        expect(match[1], `${file}: unpinned action "${match[1]}"`).toMatch(pinnedPattern);
      }
    }
    expect(usesCount).toBeGreaterThan(0);

    const deployEntry = entries.find(([file]) => file === 'deploy.yml');
    expect(deployEntry).toBeDefined();
    const deployYml = deployEntry![1];
    expect(deployYml).toMatch(/^\s{2}e2e:/m);
    expect(deployYml).toMatch(/npm run test:e2e/);
    expect(deployYml).toMatch(/needs:\s*\[build,\s*e2e\]/);
  });

  it('never starts v1->v2 migration on wrong passphrase and keeps v1 on interrupted write/read-back (D5)', async () => {
    const passphrase = 'correct-passphrase-12';
    const v1Record = await encryptLegacyV1Record('secret body', passphrase);
    const store = new Map<string, VaultFile>([[v1Record.id, v1Record]]);
    const write = vi.fn(async (upgraded: VaultFile) => {
      store.set(upgraded.id, upgraded);
    });

    // Wrong passphrase fails before migration can even start.
    await expect(decryptVaultText(v1Record, 'wrong-passphrase-12')).rejects.toThrow(
      'Incorrect passphrase or corrupted vault data.'
    );
    expect(write).not.toHaveBeenCalled();
    expect(store.get(v1Record.id)).toEqual(v1Record);

    // Write failure retains v1 record.
    const failingWrite = vi.fn(async () => {
      throw new Error('QuotaExceededError');
    });
    await expect(
      upgradeVaultRecordKdfWithReadback({
        record: v1Record,
        decryptedRawPayload: 'secret body',
        passphrase,
        write: failingWrite,
        readBack: async id => store.get(id),
      })
    ).rejects.toThrow('QuotaExceededError');
    expect(store.get(v1Record.id)).toEqual(v1Record);

    // Read-back mismatch (interrupted/stale write) fails loudly.
    await expect(
      upgradeVaultRecordKdfWithReadback({
        record: v1Record,
        decryptedRawPayload: 'secret body',
        passphrase,
        write,
        readBack: async () => v1Record, // simulates read-back returning old v1 instead of v2
      })
    ).rejects.toThrow('Vault v2 upgrade read-back verification failed; original v1 record kept.');

    // Reset store to v1 and perform successful write + read-back verification.
    store.set(v1Record.id, v1Record);
    const upgraded = await upgradeVaultRecordKdfWithReadback({
      record: v1Record,
      decryptedRawPayload: 'secret body',
      passphrase,
      write,
      readBack: async id => store.get(id),
    });
    expect(verifyPersistedVaultV2Record(upgraded, store.get(v1Record.id))).toBe(true);
    expect(store.get(v1Record.id)?.kdfVersion).toBe(2);
    expect(store.get(v1Record.id)?.cipherVersion).toBe(2);
  });

  it('stops the auto-lock timer cleanly on unmount without firing stale onLock callbacks (D13)', () => {
    vi.useFakeTimers();
    const onLock = vi.fn();
    const controller = startVaultAutoLockTimer(onLock, VAULT_AUTO_LOCK_MS);
    controller.stop();
    vi.advanceTimersByTime(VAULT_AUTO_LOCK_MS * 2);
    expect(onLock).not.toHaveBeenCalled();
  });

  it('shows the migrated/encrypted toast only when formatVersion changes from legacy (unset) to v2 (Task 1d)', () => {
    expect(
      getVaultUpdateToastMessage(undefined, { formatVersion: 2 })
    ).toBe('Vault note migrated. Its title and metadata are now encrypted.');
    expect(
      getVaultUpdateToastMessage({ formatVersion: undefined }, { formatVersion: 2 })
    ).toBe('Vault note migrated. Its title and metadata are now encrypted.');
    expect(
      getVaultUpdateToastMessage({ formatVersion: 2 }, { formatVersion: 2 })
    ).toBe('Vault note saved.');
    expect(
      getVaultUpdateToastMessage({ formatVersion: undefined }, { formatVersion: undefined })
    ).toBe('Vault note saved.');
  });

  it('keeps UI vault state on the v1 record when write or read-back fails (FIX 1)', async () => {
    const v1Record = await encryptLegacyV1Record('ui state secret', 'correct-passphrase-12');
    const upgraded = await upgradeVaultRecordKdf(v1Record, 'ui state secret', 'correct-passphrase-12');
    let uiVaultState: VaultFile[] = [v1Record];
    let trackedRevision = 1;
    const setVaultState = vi.fn((next: VaultFile[]) => {
      uiVaultState = next;
    });
    const onRevisionSaved = vi.fn((rev: number) => {
      trackedRevision = rev;
    });

    // Write failure: setter never called, UI still holds v1, revision unchanged.
    await expect(
      commitVaultUpdateWithReadback({
        currentList: uiVaultState,
        updatedFile: upgraded,
        saveList: async () => {
          throw new Error('QuotaExceededError');
        },
        readBack: async () => upgraded,
        setVaultState,
        onRevisionSaved,
      })
    ).rejects.toThrow('QuotaExceededError');
    expect(setVaultState).not.toHaveBeenCalled();
    expect(uiVaultState).toEqual([v1Record]);
    expect(trackedRevision).toBe(1);

    // Read-back mismatch after write: revision updates, setter NEVER called, UI still holds v1.
    await expect(
      commitVaultUpdateWithReadback({
        currentList: uiVaultState,
        updatedFile: upgraded,
        saveList: async () => 2,
        readBack: async () => v1Record,
        setVaultState,
        onRevisionSaved,
      })
    ).rejects.toThrow('Vault v2 upgrade read-back verification failed; original v1 record kept.');
    expect(setVaultState).not.toHaveBeenCalled();
    expect(uiVaultState).toEqual([v1Record]);
    expect(trackedRevision).toBe(2);

    // Successful write + verified read-back: setter IS called once with v2.
    await commitVaultUpdateWithReadback({
      currentList: uiVaultState,
      updatedFile: upgraded,
      saveList: async () => 3,
      readBack: async () => upgraded,
      setVaultState,
      onRevisionSaved,
    });
    expect(setVaultState).toHaveBeenCalledTimes(1);
    expect(uiVaultState).toEqual([upgraded]);
    expect(trackedRevision).toBe(3);
  });

  it('includes both https://huggingface.co and https://*.hf.co in index.html CSP connect-src (FIX 2)', () => {
    const indexHtmlPath = join(dirname(fileURLToPath(import.meta.url)), '../../../index.html');
    const html = readFileSync(indexHtmlPath, 'utf8');
    const metaMatch = html.match(
      /<meta\s+[^>]*http-equiv=["']Content-Security-Policy["'][^>]*content=(?:"([^"]+)"|'([^']+)')[^>]*\/?>/i
    );
    expect(metaMatch, 'Content-Security-Policy meta tag not found in index.html').not.toBeNull();
    const csp = metaMatch![1] ?? metaMatch![2];
    const connectSrcMatch = csp.match(/(?:^|;\s*)connect-src\s+([^;]+)/i);
    expect(connectSrcMatch, 'connect-src directive not found in CSP').not.toBeNull();
    const sources = connectSrcMatch![1].trim().split(/\s+/);
    expect(sources).toContain('https://huggingface.co');
    expect(sources).toContain('https://*.hf.co');
  });
});
