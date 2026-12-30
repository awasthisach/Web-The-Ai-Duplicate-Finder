import React, { useCallback, useEffect, useState } from 'react';
import { Lock, Plus, Trash2, KeyRound, Eye, EyeOff, ShieldCheck, AlertCircle } from 'lucide-react';
import { VaultFile } from '../types';
import { formatBytes } from '../lib/driveApi';
import { encryptVaultText, decryptVaultText, VAULT_AUTO_LOCK_MS } from '../lib/vaultCrypto';
import { startVaultAutoLockTimer } from '../lib/vaultAutoLock';
import { decodeVaultNotePayload, encodeVaultNotePayload, VaultNoteMetadata } from '../lib/vaultRecord';
import {
  isLegacyBase64VaultRecord,
  migrateVaultNoteToV2,
  needsVaultKdfUpgrade,
  upgradeVaultRecordKdfWithReadback,
} from '../lib/vaultMigration';
import { createUniqueId } from '../lib/uniqueId';

interface PrivacyVaultProps {
  vaultFiles: VaultFile[];
  onAddVaultFile: (file: VaultFile) => Promise<void>;
  onDeleteVaultFile: (id: string) => Promise<void>;
  onUpdateVaultFile: (file: VaultFile, options?: { skipToast?: boolean }) => Promise<void>;
  onReadVaultFile: (id: string) => Promise<VaultFile | null>;
}

export const PrivacyVault: React.FC<PrivacyVaultProps> = ({
  vaultFiles,
  onAddVaultFile,
  onDeleteVaultFile,
  onUpdateVaultFile,
  onReadVaultFile,
}) => {
  const [noteTitle, setNoteTitle] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [isAdding, setIsAdding] = useState(false);
  const [isEncrypting, setIsEncrypting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Decrypt modal/inline viewer state
  const [activeDecryptId, setActiveDecryptId] = useState<string | null>(null);
  const [unlockPassphrase, setUnlockPassphrase] = useState('');
  const [decryptedText, setDecryptedText] = useState<Record<string, string>>({});
  const [decryptedMetadata, setDecryptedMetadata] = useState<Record<string, VaultNoteMetadata>>({});
  const [decryptError, setDecryptError] = useState<string | null>(null);
  const [isDecrypting, setIsDecrypting] = useState(false);
  const [vaultNotice, setVaultNotice] = useState<string | null>(null);
  const [reenterTargetId, setReenterTargetId] = useState<string | null>(null);
  const [reenterContent, setReenterContent] = useState('');
  const [migrationPassphrase, setMigrationPassphrase] = useState('');
  const [migrationConfirmPassphrase, setMigrationConfirmPassphrase] = useState('');
  const [migrationTargetId, setMigrationTargetId] = useState<string | null>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const lockAllNotes = useCallback((notice?: string) => {
    setDecryptedText({});
    setDecryptedMetadata({});
    setUnlockPassphrase('');
    setActiveDecryptId(null);
    setDecryptError(null);
    setReenterTargetId(null);
    setReenterContent('');
    setMigrationTargetId(null);
    setMigrationPassphrase('');
    setMigrationConfirmPassphrase('');
    setMigrationError(null);
    if (notice) setVaultNotice(notice);
  }, []);

  const hasUnlockedNotes = Object.keys(decryptedText).length > 0;

  // Auto-lock after 5 minutes of inactivity and clear all decrypted text from React state.
  useEffect(() => {
    if (!hasUnlockedNotes) return;
    const controller = startVaultAutoLockTimer(() => {
      lockAllNotes('Vault auto-locked after 5 minutes of inactivity.');
    }, VAULT_AUTO_LOCK_MS);
    const events: Array<keyof WindowEventMap> = ['pointerdown', 'keydown', 'mousemove', 'touchstart', 'scroll'];
    for (const event of events) {
      window.addEventListener(event, controller.reset, { passive: true });
    }
    return () => {
      controller.stop();
      for (const event of events) {
        window.removeEventListener(event, controller.reset);
      }
    };
  }, [hasUnlockedNotes, lockAllNotes]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!noteTitle.trim() || !noteContent.trim()) return;
    if (passphrase.length < 12) {
      setFormError('Passphrase must be at least 12 characters.');
      return;
    }

    setIsEncrypting(true);
    try {
      const metadata: VaultNoteMetadata = {
        name: noteTitle.trim(),
        category: 'document',
        tags: ['vault', 'aes-gcm-256'],
        description: 'Encrypted with PBKDF2 (600k iterations) + AES-GCM-256',
        size: new TextEncoder().encode(noteContent).byteLength,
        createdTime: new Date().toISOString(),
      };
      const payload = await encryptVaultText(encodeVaultNotePayload(noteContent, metadata), passphrase);
      const newVaultItem: VaultFile = {
        id: createUniqueId('vault'),
        formatVersion: 2,
        kdfVersion: payload.kdfVersion,
        cipherVersion: payload.cipherVersion,
        name: 'Encrypted note',
        encryptedData: payload.encryptedData,
        iv: payload.iv,
        salt: payload.salt,
        size: 0,
        createdTime: '',
        category: 'document',
        tags: [],
      };

      // Keep the form contents until IndexedDB confirms the encrypted record is durable.
      await onAddVaultFile(newVaultItem);
      setNoteTitle('');
      setNoteContent('');
      setPassphrase('');
      setIsAdding(false);
      setVaultNotice(null);
    } catch (err: any) {
      setFormError(err?.message || 'Failed to encrypt note.');
    } finally {
      setIsEncrypting(false);
    }
  };

  const handleUnlock = async (vf: VaultFile) => {
    setDecryptError(null);
    setVaultNotice(null);
    // Legacy base64 entries are never auto-decoded; require manual re-entry to migrate.
    if (isLegacyBase64VaultRecord(vf)) {
      setActiveDecryptId(null);
      setUnlockPassphrase('');
      setReenterTargetId(vf.id);
      setReenterContent('');
      setMigrationPassphrase('');
      setMigrationConfirmPassphrase('');
      setMigrationError(null);
      return;
    }
    if (!unlockPassphrase) {
      setDecryptError('Please enter the passphrase.');
      return;
    }

    setIsDecrypting(true);
    try {
      const plaintext = await decryptVaultText(
        {
          encryptedData: vf.encryptedData,
          iv: vf.iv,
          salt: vf.salt,
          kdfVersion: vf.kdfVersion,
          cipherVersion: vf.cipherVersion,
        },
        unlockPassphrase
      );
      const decoded = decodeVaultNotePayload(plaintext);
      setDecryptedText(prev => ({ ...prev, [vf.id]: decoded.content }));
      if (decoded.version === 2) {
        setDecryptedMetadata(prev => ({ ...prev, [vf.id]: decoded.metadata }));
      }

      // Upgrade v1 KDF/cipher records (310,000 iterations) to v2 (600,000 iterations) on unlock.
      // Single read-back verification lives in upgradeVaultRecordKdfWithReadback (no double read in commitVaultFiles).
      if (needsVaultKdfUpgrade(vf)) {
        try {
          await upgradeVaultRecordKdfWithReadback({
            record: vf,
            decryptedRawPayload: plaintext,
            passphrase: unlockPassphrase,
            write: next => onUpdateVaultFile(next, { skipToast: true }),
            readBack: onReadVaultFile,
          });
          setVaultNotice('Vault record upgraded to PBKDF2-SHA256 (600,000 iterations, v2).');
        } catch (upgradeErr: any) {
          setVaultNotice(
            `Note unlocked, but KDF upgrade to v2 could not be verified: ${upgradeErr?.message || 'Storage error'}`
          );
        }
      }

      setUnlockPassphrase('');
      setActiveDecryptId(null);
    } catch (err: any) {
      setDecryptError(err?.message || 'Failed to decrypt note.');
    } finally {
      setIsDecrypting(false);
    }
  };

  const handleMigrate = async (vf: VaultFile, contentOverride?: string) => {
    const content = contentOverride !== undefined ? contentOverride : decryptedText[vf.id];
    if (content === undefined || (contentOverride !== undefined && !content.trim())) {
      setMigrationError('Please re-enter the note content before migrating.');
      return;
    }
    if (migrationPassphrase.length < 12) {
      setMigrationError('New passphrase must be at least 12 characters.');
      return;
    }

    if (migrationPassphrase !== migrationConfirmPassphrase) {
      setMigrationError('Passphrases do not match.');
      return;
    }

    setMigrationBusy(true);
    setMigrationError(null);
    try {
      const migrated = await migrateVaultNoteToV2(vf, content, migrationPassphrase);
      // Persist the complete replacement before reporting success or hiding the old plaintext.
      await onUpdateVaultFile(migrated);
      setMigrationPassphrase('');
      setMigrationConfirmPassphrase('');
      setMigrationTargetId(null);
      setReenterTargetId(null);
      setReenterContent('');
      handleHide(vf.id);
    } catch (err: any) {
      setMigrationError(err?.message || 'Could not migrate this vault note.');
    } finally {
      setMigrationBusy(false);
    }
  };

  const handleHide = (id: string) => {
    if (migrationTargetId === id) {
      setMigrationTargetId(null);
      setMigrationPassphrase('');
      setMigrationConfirmPassphrase('');
      setMigrationError(null);
    }
    setDecryptedMetadata(prev => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setDecryptedText(prev => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleDelete = async (id: string) => {
    setDeleteError(null);
    setIsDeleting(true);
    try {
      await onDeleteVaultFile(id);
      handleHide(id);
      if (reenterTargetId === id) {
        setReenterTargetId(null);
        setReenterContent('');
      }
      if (activeDecryptId === id) {
        setActiveDecryptId(null);
        setUnlockPassphrase('');
        setDecryptError(null);
      }
    } catch (err: any) {
      setDeleteError(err?.message || 'Could not delete this Vault note from local storage.');
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl p-5 bg-gradient-to-r from-purple-50 to-indigo-50 dark:from-purple-950/30 dark:to-indigo-950/20 border border-purple-200 dark:border-purple-900/40">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-purple-600 text-white">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="font-bold text-sm">Privacy Vault</h3>
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300">
                  <ShieldCheck className="w-3 h-3" /> AES-GCM 256-bit
                </span>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                Client-side encryption using PBKDF2-SHA256 (600,000 iterations, v2) &amp; AES-GCM; auto-locks after 5 minutes of inactivity.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isEncrypting}
            onClick={() => {
              setIsAdding(!isAdding);
              setFormError(null);
            }}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-purple-600 text-white text-xs font-semibold hover:bg-purple-700 transition cursor-pointer shrink-0"
          >
            <Plus className="w-4 h-4" />
            <span>New Encrypted Note</span>
          </button>
        </div>
      </div>

      {vaultNotice && (
        <div role="status" className="rounded-xl px-3.5 py-2.5 bg-purple-50 dark:bg-purple-950/30 border border-purple-200 dark:border-purple-900/50 text-xs text-purple-800 dark:text-purple-200">
          {vaultNotice}
        </div>
      )}

      {isAdding && (
        <form onSubmit={handleSave} className="p-4 rounded-2xl border border-purple-200 dark:border-purple-800 bg-white dark:bg-zinc-900 space-y-3">
          <h4 className="text-xs font-bold uppercase tracking-wider text-purple-600">Add Encrypted Vault Item</h4>
          <input
            type="text"
            placeholder="Title (e.g. Tax PINs, Recovery Keys)"
            value={noteTitle}
            onChange={e => setNoteTitle(e.target.value)}
            className="w-full px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
            required
          />
          <textarea
            placeholder="Confidential content (supports Unicode / देवनागरी)..."
            value={noteContent}
            onChange={e => setNoteContent(e.target.value)}
            rows={3}
            className="w-full px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
            required
          />
          <input
            type="password"
            placeholder="Encryption passphrase (min 12 characters — remember this to decrypt)"
            value={passphrase}
            onChange={e => setPassphrase(e.target.value)}
            className="w-full px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
            minLength={12}
            required
          />
          {formError && (
            <div className="flex items-center gap-1.5 text-xs text-rose-600 dark:text-rose-400">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{formError}</span>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={isEncrypting}
              onClick={() => {
                setIsAdding(false);
                setFormError(null);
              }}
              className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isEncrypting}
              className="px-4 py-1.5 rounded-xl bg-purple-600 text-white text-xs font-semibold hover:bg-purple-700 disabled:opacity-60"
            >
              {isEncrypting ? 'Encrypting & saving…' : 'Encrypt & Save'}
            </button>
          </div>
        </form>
      )}

      {deleteError && (
        <p className="text-xs text-rose-600 dark:text-rose-400">{deleteError}</p>
      )}
      <div className="space-y-2">
        {vaultFiles.length === 0 ? (
          <div className="text-center py-12 border border-dashed border-zinc-200 dark:border-zinc-800 rounded-2xl">
            <p className="text-xs text-zinc-500">Vault is empty.</p>
          </div>
        ) : (
          vaultFiles.map(vf => {
            const isLegacy = vf.iv.startsWith('iv-') && vf.salt.startsWith('salt-');
            const hasLegacyPlaintextMetadata = !vf.formatVersion && !isLegacy;
            const isUnlocked = Object.prototype.hasOwnProperty.call(decryptedText, vf.id);
            const isPrompting = activeDecryptId === vf.id;

            return (
              <div
                key={vf.id}
                className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden"
              >
                <div className="flex items-center justify-between p-3.5 gap-2">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="p-2 rounded-lg bg-purple-100 dark:bg-purple-900/40 text-purple-600 shrink-0">
                      <KeyRound className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h4 className="text-xs font-semibold truncate">{decryptedMetadata[vf.id]?.name || vf.name}</h4>
                        {isLegacy && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">
                            Legacy (unencrypted base64)
                          </span>
                        )}
                        {hasLegacyPlaintextMetadata && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">
                            Legacy metadata (plaintext)
                          </span>
                        )}
                      </div>
                      <p className="text-[10px] text-zinc-500">
                        {vf.formatVersion === 2 && !isUnlocked ? 'Encrypted metadata' : <>{formatBytes(decryptedMetadata[vf.id]?.size ?? vf.size)} • Created {new Date(decryptedMetadata[vf.id]?.createdTime || vf.createdTime).toLocaleDateString()}</>}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isUnlocked ? (
                      <button
                        type="button"
                        disabled={migrationBusy && migrationTargetId === vf.id}
                        onClick={() => handleHide(vf.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px] font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        title="Hide note"
                      >
                        <EyeOff className="w-3.5 h-3.5" /> Hide
                      </button>
                    ) : isLegacy ? (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveDecryptId(null);
                          setUnlockPassphrase('');
                          setDecryptError(null);
                          setReenterTargetId(reenterTargetId === vf.id ? null : vf.id);
                          setReenterContent('');
                          setMigrationPassphrase('');
                          setMigrationConfirmPassphrase('');
                          setMigrationError(null);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px] font-semibold hover:bg-amber-50 dark:hover:bg-amber-950/40"
                        title="Re-enter note to migrate"
                      >
                        Re-enter note to migrate
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveDecryptId(isPrompting ? null : vf.id);
                          setUnlockPassphrase('');
                          setDecryptError(null);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-purple-200 dark:border-purple-800 text-purple-700 dark:text-purple-300 text-[11px] font-semibold hover:bg-purple-50 dark:hover:bg-purple-950/40"
                        title="Decrypt and view note"
                      >
                        <Eye className="w-3.5 h-3.5" /> Decrypt
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={migrationBusy || isDeleting}
                      onClick={() => { void handleDelete(vf.id); }}
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-600"
                      title="Delete note"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {isLegacy && reenterTargetId === vf.id && !isUnlocked && (
                  <div className="px-3.5 pb-3.5 pt-2 border-t border-amber-200/70 dark:border-amber-900/50 bg-amber-50/50 dark:bg-amber-950/20 space-y-2">
                    <p className="text-[11px] text-amber-800 dark:text-amber-300">
                      Re-enter note to migrate: legacy base64 entries are not auto-decoded. Type the note content again and encrypt it with a 12+ character passphrase.
                    </p>
                    <textarea
                      value={reenterContent}
                      onChange={e => setReenterContent(e.target.value)}
                      rows={3}
                      placeholder="Re-enter note content to migrate..."
                      className="w-full px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                    />
                    <input
                      type="password"
                      value={migrationPassphrase}
                      onChange={e => setMigrationPassphrase(e.target.value)}
                      placeholder="New passphrase (minimum 12 characters)"
                      minLength={12}
                      className="w-full px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                    />
                    <input
                      type="password"
                      value={migrationConfirmPassphrase}
                      onChange={e => setMigrationConfirmPassphrase(e.target.value)}
                      placeholder="Confirm new passphrase"
                      minLength={12}
                      className="w-full px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                    />
                    {migrationError && (
                      <p className="text-[11px] text-rose-600 dark:text-rose-400">{migrationError}</p>
                    )}
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        disabled={migrationBusy}
                        onClick={() => {
                          setReenterTargetId(null);
                          setReenterContent('');
                          setMigrationPassphrase('');
                          setMigrationConfirmPassphrase('');
                          setMigrationError(null);
                        }}
                        className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px]"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={migrationBusy || !reenterContent.trim() || migrationPassphrase.length < 12 || !migrationConfirmPassphrase}
                        onClick={() => { void handleMigrate(vf, reenterContent); }}
                        className="px-3 py-1 rounded-lg bg-amber-600 text-white text-[11px] font-semibold disabled:opacity-50"
                      >
                        {migrationBusy ? 'Migrating…' : 'Encrypt & Migrate'}
                      </button>
                    </div>
                  </div>
                )}

                {isPrompting && !isUnlocked && !isLegacy && (
                  <div className="px-3.5 pb-3.5 pt-1 border-t border-zinc-100 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/40 space-y-2">
                    <div className="flex gap-2">
                      <input
                        type="password"
                        value={unlockPassphrase}
                        onChange={e => setUnlockPassphrase(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleUnlock(vf);
                          }
                        }}
                        placeholder="Enter passphrase to decrypt"
                        className="flex-1 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                        autoFocus
                      />
                      <button
                        type="button"
                        disabled={isDecrypting}
                        onClick={() => handleUnlock(vf)}
                        className="px-3 py-1.5 rounded-lg bg-purple-600 text-white text-xs font-semibold hover:bg-purple-700 disabled:opacity-60"
                      >
                        {isDecrypting ? 'Decrypting…' : 'Unlock'}
                      </button>
                    </div>
                    {decryptError && (
                      <p className="text-[11px] text-rose-600 dark:text-rose-400">{decryptError}</p>
                    )}
                  </div>
                )}

                {isUnlocked && (
                  <div className="px-3.5 pb-3.5 pt-2 border-t border-zinc-100 dark:border-zinc-800 bg-purple-50/40 dark:bg-purple-950/20 space-y-3">
                    <pre className="text-xs whitespace-pre-wrap break-words font-mono text-zinc-800 dark:text-zinc-200">
                      {decryptedText[vf.id]}
                    </pre>
                    {!vf.formatVersion && (
                      <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 p-3 space-y-2">
                        <p className="text-[11px] text-amber-800 dark:text-amber-300">
                          This legacy note still has plaintext metadata. Migrate it to encrypt the title and metadata with the note body. This replaces the old record only after the encrypted replacement is successfully saved.
                        </p>
                        {migrationTargetId === vf.id ? (
                          <>
                            <input
                              type="password"
                              value={migrationPassphrase}
                              onChange={e => setMigrationPassphrase(e.target.value)}
                              placeholder="New passphrase (minimum 12 characters)"
                              minLength={12}
                              className="w-full px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                            />
                            {migrationError && (
                              <p className="text-[11px] text-rose-600 dark:text-rose-400">{migrationError}</p>
                            )}
                            <input
                              type="password"
                              value={migrationConfirmPassphrase}
                              onChange={e => setMigrationConfirmPassphrase(e.target.value)}
                              placeholder="Confirm new passphrase"
                              minLength={12}
                              className="w-full px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                            />
                            <div className="flex justify-end gap-2">
                              <button
                                type="button"
                                disabled={migrationBusy}
                                onClick={() => {
                                  setMigrationTargetId(null);
                                  setMigrationPassphrase('');
                                  setMigrationConfirmPassphrase('');
                                  setMigrationError(null);
                                }}
                                className="px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-[11px]"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={migrationBusy || migrationPassphrase.length < 12 || !migrationConfirmPassphrase}
                                onClick={() => handleMigrate(vf)}
                                className="px-3 py-1 rounded-lg bg-amber-600 text-white text-[11px] font-semibold disabled:opacity-50"
                              >
                                {migrationBusy ? 'Migrating…' : 'Encrypt & Migrate'}
                              </button>
                            </div>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setMigrationTargetId(vf.id);
                              setMigrationPassphrase('');
                              setMigrationError(null);
                            }}
                            className="px-3 py-1.5 rounded-lg bg-amber-600 text-white text-[11px] font-semibold"
                          >
                            Migrate to encrypted metadata
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
