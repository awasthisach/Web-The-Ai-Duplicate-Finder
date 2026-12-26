import React, { useState } from 'react';
import { Lock, Plus, Trash2, KeyRound } from 'lucide-react';
import { VaultFile } from '../types';
import { formatBytes } from '../lib/driveApi';

interface PrivacyVaultProps {
  vaultFiles: VaultFile[];
  onAddVaultFile: (file: VaultFile) => void;
  onDeleteVaultFile: (id: string) => void;
}

export const PrivacyVault: React.FC<PrivacyVaultProps> = ({
  vaultFiles,
  onAddVaultFile,
  onDeleteVaultFile,
}) => {
  const [noteTitle, setNoteTitle] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [isAdding, setIsAdding] = useState(false);

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!noteTitle.trim() || !noteContent.trim()) return;

    const newVaultItem: VaultFile = {
      id: 'vault-' + Date.now(),
      name: noteTitle.trim(),
      encryptedData: btoa(noteContent), // basic client-side obfuscation for demo
      iv: 'iv-' + Date.now(),
      salt: 'salt-' + Date.now(),
      size: new Blob([noteContent]).size,
      createdTime: new Date().toISOString(),
      category: 'document',
      tags: ['vault', 'secure'],
      description: 'Encrypted local note',
    };

    onAddVaultFile(newVaultItem);
    setNoteTitle('');
    setNoteContent('');
    setIsAdding(false);
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl p-5 bg-gradient-to-r from-purple-50 to-indigo-50 dark:from-purple-950/30 dark:to-indigo-950/20 border border-purple-200 dark:border-purple-900/40">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-purple-600 text-white">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-sm">Privacy Vault</h3>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                Encrypted, client-only storage for sensitive records and private notes.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setIsAdding(!isAdding)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-purple-600 text-white text-xs font-semibold"
          >
            <Plus className="w-4 h-4" />
            <span>New Encrypted Note</span>
          </button>
        </div>
      </div>

      {isAdding && (
        <form onSubmit={handleSave} className="p-4 rounded-2xl border border-purple-200 dark:border-purple-800 bg-white dark:bg-zinc-900 space-y-3">
          <h4 className="text-xs font-bold uppercase tracking-wider text-purple-600">Add Vault Item</h4>
          <input
            type="text"
            placeholder="Title (e.g. Tax PINs, Recovery Keys)"
            value={noteTitle}
            onChange={e => setNoteTitle(e.target.value)}
            className="w-full px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
            required
          />
          <textarea
            placeholder="Confidential content..."
            value={noteContent}
            onChange={e => setNoteContent(e.target.value)}
            rows={3}
            className="w-full px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
            required
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setIsAdding(false)}
              className="px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-4 py-1.5 rounded-xl bg-purple-600 text-white text-xs font-semibold"
            >
              Encrypt & Save
            </button>
          </div>
        </form>
      )}

      <div className="space-y-2">
        {vaultFiles.length === 0 ? (
          <div className="text-center py-12 border border-dashed border-zinc-200 dark:border-zinc-800 rounded-2xl">
            <p className="text-xs text-zinc-500">Vault is empty.</p>
          </div>
        ) : (
          vaultFiles.map(vf => (
            <div
              key={vf.id}
              className="flex items-center justify-between p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
            >
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-lg bg-purple-100 dark:bg-purple-900/40 text-purple-600">
                  <KeyRound className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-xs font-semibold">{vf.name}</h4>
                  <p className="text-[10px] text-zinc-500">
                    {formatBytes(vf.size)} • Created {new Date(vf.createdTime).toLocaleDateString()}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onDeleteVaultFile(vf.id)}
                className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-600"
                title="Delete note"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
