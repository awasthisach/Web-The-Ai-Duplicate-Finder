import React, { useState, useEffect, useRef } from 'react';
import { X, Folder, FolderPlus, Check, Loader2 } from 'lucide-react';
import { DriveFile, FolderItem } from '../types';
import { canDismissModal } from '../lib/uiGuards';

interface MoveToFolderModalProps {
  isOpen: boolean;
  onClose: () => void;
  selectedFiles: DriveFile[];
  folders: FolderItem[];
  allFiles?: DriveFile[];
  rootLabel?: string;
  onConfirmMove: (folderId: string | undefined) => void | Promise<void>;
  onCreateFolder?: (name: string) => Promise<FolderItem | null>;
}

export const MoveToFolderModal: React.FC<MoveToFolderModalProps> = ({
  isOpen,
  onClose,
  selectedFiles,
  folders,
  rootLabel = 'Root (My Drive)',
  onConfirmMove,
  onCreateFolder,
}) => {
  const [selectedFolderId, setSelectedFolderId] = useState<string | undefined>(undefined);
  const [newFolderName, setNewFolderName] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [moveBusy, setMoveBusy] = useState(false);
  const isBusy = moveBusy || createBusy;
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  const isBusyRef = useRef(isBusy);
  onCloseRef.current = onClose;
  isBusyRef.current = isBusy;

  useEffect(() => {
    if (!isOpen) return;
    setSelectedFolderId(undefined);
    setNewFolderName('');
    setIsCreating(false);

    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    closeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!canDismissModal(isBusyRef.current)) return;
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href], [tabindex]:not([tabindex="-1"])'
      );
      if (!focusable?.length) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      previouslyFocused?.focus();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleRequestClose = () => {
    if (!canDismissModal(isBusy)) return;
    onClose();
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name || !onCreateFolder || createBusy) return;
    setCreateBusy(true);
    try {
      const created = await onCreateFolder(name);
      if (created) {
        setSelectedFolderId(created.id);
        setNewFolderName('');
        setIsCreating(false);
      }
    } finally {
      setCreateBusy(false);
    }
  };

  const handleMove = async () => {
    if (moveBusy) return;
    setMoveBusy(true);
    try {
      await onConfirmMove(selectedFolderId);
    } finally {
      setMoveBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={handleRequestClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="move-to-folder-title"
        className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl w-full max-w-md p-5 space-y-4 shadow-xl text-zinc-900 dark:text-zinc-100"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Folder className="w-5 h-5 text-blue-500" />
            <h3 id="move-to-folder-title" className="font-bold text-sm">Move {selectedFiles.length} file(s)</h3>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            disabled={isBusy}
            onClick={handleRequestClose}
            className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-60 overflow-y-auto space-y-1 py-1">
          <button
            type="button"
            onClick={() => setSelectedFolderId(undefined)}
            className={`w-full text-left px-3 py-2 rounded-xl text-xs font-semibold flex items-center justify-between ${
              selectedFolderId === undefined
                ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-600 border border-blue-200 dark:border-blue-800'
                : 'hover:bg-zinc-100 dark:hover:bg-zinc-800/60'
            }`}
          >
            <span>{rootLabel}</span>
            {selectedFolderId === undefined && <Check className="w-4 h-4 text-blue-600" />}
          </button>

          {folders.map(f => (
            <button
              key={f.id}
              type="button"
              onClick={() => setSelectedFolderId(f.id)}
              className={`w-full text-left px-3 py-2 rounded-xl text-xs font-semibold flex items-center justify-between ${
                selectedFolderId === f.id
                  ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-600 border border-blue-200 dark:border-blue-800'
                  : 'hover:bg-zinc-100 dark:hover:bg-zinc-800/60'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Folder className="w-4 h-4 text-zinc-400 shrink-0" />
                <span className="truncate">{f.name}</span>
                {f.isGoogleDriveFolder && (
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 shrink-0">
                    Drive
                  </span>
                )}
              </div>
              {selectedFolderId === f.id && <Check className="w-4 h-4 text-blue-600 shrink-0" />}
            </button>
          ))}
        </div>

        {onCreateFolder && (
          <div>
            {isCreating ? (
              <form onSubmit={handleCreate} className="flex gap-2">
                <input
                  type="text"
                  placeholder="New folder name"
                  value={newFolderName}
                  onChange={e => setNewFolderName(e.target.value)}
                  className="flex-1 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-xs"
                  autoFocus
                  disabled={createBusy}
                />
                <button
                  type="submit"
                  disabled={createBusy || !newFolderName.trim()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold disabled:opacity-50"
                >
                  {createBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                  Create
                </button>
                <button
                  type="button"
                  onClick={() => setIsCreating(false)}
                  disabled={createBusy}
                  className="px-2 py-1.5 rounded-lg border text-xs"
                >
                  Cancel
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setIsCreating(true)}
                className="inline-flex items-center gap-1.5 text-xs text-blue-600 font-semibold hover:underline"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                <span>Create new Drive folder</span>
              </button>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2 border-t border-zinc-100 dark:border-zinc-800">
          <button
            type="button"
            onClick={handleRequestClose}
            disabled={isBusy}
            className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleMove}
            disabled={moveBusy}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold shadow-xs disabled:opacity-60"
          >
            {moveBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Move Here
          </button>
        </div>
      </div>
    </div>
  );
};
