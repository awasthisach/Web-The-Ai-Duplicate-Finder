import { describe, it, expect } from 'vitest';
import { encryptVaultText, decryptVaultText } from '../vaultCrypto';

describe('vault passphrase policy', () => {
  it('rejects new passphrases shorter than 12 characters', async () => {
    await expect(encryptVaultText('secret', '12345678901')).rejects.toThrow(
      'Passphrase must be at least 12 characters.'
    );
  });

  it('encrypts and decrypts with a 12-character passphrase', async () => {
    const passphrase = 'correct horse battery';
    const payload = await encryptVaultText('गोपनीय संदेश', passphrase);
    await expect(decryptVaultText(payload, passphrase)).resolves.toBe('गोपनीय संदेश');
  });
});
