import React, { useState } from 'react';
import { X, Folder, FolderPlus, Check } from 'lucide-react';
import { DriveFile, FolderItem } from '../types';

interface MoveToFolderModalProps {
  isOpen: boolean;
  onClose: () => void;
  selectedFiles: DriveFile[];
  folders: FolderItem[];
  allFiles?: DriveFile[];
  onConfirmMove: (folderId: string | undefined) => void;
  onCreateFolder?: (newFolder: FolderItem) => void;
}

export const MoveToFolderModal: React.FC<MoveToFolderModalProps> = ({
  isOpen,
  onClose,
  selectedFiles,
  folders,
  onConfirmMove,
  onCreateFolder,
}) => {
  const [selectedFolderId, setSelectedFolderId] = useState<string | undefined>(undefined);
  const [newFolderName, setNewFolderName] = useState('');
  const [isCreating, setIsCreating] = useState(false);

  if (!isOpen) return null;

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name || !onCreateFolder) return;
    const newF: FolderItem = {
      id: 'folder-' + Date.now(),
      name,
      fileCount: 0,
    };
    onCreateFolder(newF);
    setSelectedFolderId(newF.id);
    setNewFolderName('');
    setIsCreating(false);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl w-full max-w-md p-5 space-y-4 shadow-xl text-zinc-900 dark:text-zinc-100">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Folder className="w-5 h-5 text-blue-500" />
            <h3 className="font-bold text-sm">Move {selectedFiles.length} file(s)</h3>
          </div>
          <button type="button" onClick={onClose} className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="max-h-60 overflow-y-auto space-y-1 py-1">
          <button
            type="button"
            onClick={() => setSelectedFolderId(undefined)}
            className={`w-full text-left px-3 py-2 rounded-xl text-xs font-semibold flex items-center justify-between ${
              selectedFolderId === undefined ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-600 border border-blue-200 dark:border-blue-800' : 'hover:bg-zinc-100 dark:hover:bg-zinc-800/60'
            }`}
          >
            <span>Root (All files)</span>
            {selectedFolderId === undefined && <Check className="w-4 h-4 text-blue-600" />}
          </button>

          {folders.map(f => (
            <button
              key={f.id}
              type="button"
              onClick={() => setSelectedFolderId(f.id)}
              className={`w-full text-left px-3 py-2 rounded-xl text-xs font-semibold flex items-center justify-between ${
                selectedFolderId === f.id ? 'bg-blue-50 dark:bg-blue-950/40 text-blue-600 border border-blue-200 dark:border-blue-800' : 'hover:bg-zinc-100 dark:hover:bg-zinc-800/60'
              }`}
            >
              <div className="flex items-center gap-2">
                <Folder className="w-4 h-4 text-zinc-400" />
                <span>{f.name}</span>
              </div>
              {selectedFolderId === f.id && <Check className="w-4 h-4 text-blue-600" />}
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
                />
                <button type="submit" className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold">
                  Create
                </button>
                <button type="button" onClick={() => setIsCreating(false)} className="px-2 py-1.5 rounded-lg border text-xs">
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
                <span>Create new folder</span>
              </button>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2 border-t border-zinc-100 dark:border-zinc-800">
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-xs font-semibold">
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onConfirmMove(selectedFolderId)}
            className="px-4 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-semibold shadow-xs"
          >
            Move Here
          </button>
        </div>
      </div>
    </div>
  );
};
