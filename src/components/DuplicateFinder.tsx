import React, { useState, useMemo, useEffect } from 'react';
import { Copy, FolderInput, CheckCircle, Check, FileText, RefreshCw, Info, ShieldCheck } from 'lucide-react';
import { DriveFile } from '../types';
import { findDuplicates, countWorkspaceNativeFiles, getMovableDuplicateFileIds } from '../lib/duplicateEngine';
import { formatBytes, formatDate } from '../lib/driveApi';

interface DuplicateFinderProps {
  files: DriveFile[];
  onMoveFiles: (filesToMove: DriveFile[]) => void;
  onVerifyHashes?: (fileIds: string[]) => Promise<void>;
  verifyBusy?: boolean;
}

function formatFileSizeOrType(file: DriveFile): string {
  if (file.mimeType === 'application/vnd.google-apps.shortcut') {
    return 'Drive shortcut';
  }
  if (file.size === 0 && file.mimeType.startsWith('application/vnd.google-apps.')) {
    return 'Google Doc / Workspace';
  }
  return formatBytes(file.size);
}

export const DuplicateFinder: React.FC<DuplicateFinderProps> = ({
  files,
  onMoveFiles,
  onVerifyHashes,
  verifyBusy,
}) => {
  const [selectedDuplicates, setSelectedDuplicates] = useState<Set<string>>(() => new Set());

  const duplicateGroups = useMemo(() => findDuplicates(files), [files]);
  const workspaceNativeCount = useMemo(() => countWorkspaceNativeFiles(files), [files]);

  const confirmedFileIds = useMemo(() => getMovableDuplicateFileIds(duplicateGroups), [duplicateGroups]);

  const confirmedGroupCount = useMemo(
    () => duplicateGroups.filter(g => g.confirmed).length,
    [duplicateGroups]
  );

  const totalReclaimable = useMemo(
    () => duplicateGroups.reduce((acc, group) => acc + group.reclaimableSize, 0),
    [duplicateGroups]
  );

  // Only checksum-confirmed groups may remain selected for moving
  useEffect(() => {
    setSelectedDuplicates(prev => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (confirmedFileIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [confirmedFileIds]);

  // Candidate groups are not movable until their content is checksum-verified.
  const toggleSelect = (id: string) => {
    setSelectedDuplicates(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleGroupCopies = (groupFiles: DriveFile[]) => {
    const copies = groupFiles.slice(1).map(f => f.id);
    if (copies.length === 0) return;
    setSelectedDuplicates(prev => {
      const next = new Set(prev);
      const allSelected = copies.every(id => next.has(id));
      for (const id of copies) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const handleSelectConfirmedCopies = () => {
    const next = new Set<string>();
    duplicateGroups.forEach(group => {
      if (!group.confirmed) return;
      group.files.slice(1).forEach(f => next.add(f.id));
    });
    setSelectedDuplicates(next);
  };

  const handleSelectAllCopies = () => {
    const next = new Set<string>();
    duplicateGroups.forEach(group => {
      if (!group.confirmed) return;
      group.files.slice(1).forEach(f => next.add(f.id));
    });
    setSelectedDuplicates(next);
  };

  const handleDeselectAll = () => setSelectedDuplicates(new Set());

  const selectedFilesToMove = useMemo(
    () => files.filter(f => confirmedFileIds.has(f.id) && selectedDuplicates.has(f.id)),
    [files, selectedDuplicates, confirmedFileIds]
  );

  const handleMoveSelected = () => {
    if (selectedFilesToMove.length === 0) return;
    onMoveFiles(selectedFilesToMove);
    setSelectedDuplicates(new Set());
  };

  return (
    <div className="space-y-5">
      <div className="rounded-2xl p-4 sm:p-6 bg-gradient-to-br from-indigo-950/80 via-zinc-900 to-zinc-950 text-white border border-indigo-900/30 shadow-md">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3">
            <div className="p-2.5 sm:p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 shrink-0">
              <Copy className="w-5 h-5 sm:w-6 sm:h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-xl font-bold tracking-tight">Duplicate Organizer</h2>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                  <ShieldCheck className="w-3 h-3" /> Move-only
                </span>
              </div>
              <p className="text-xs text-zinc-400 mt-1 max-w-xl">
                Only checksum-confirmed duplicate groups can be moved. Verify candidate groups with SHA-256 first; files are never deleted.
              </p>
            </div>
          </div>
          <div className="text-left sm:text-right shrink-0">
            <p className="text-[10px] text-zinc-400 uppercase tracking-wider font-semibold">Potential duplicate size</p>
            <p className="text-base sm:text-xl font-bold text-emerald-400 font-mono">{formatBytes(totalReclaimable)}</p>
            <p className="text-[10px] text-zinc-500 mt-0.5">Includes unverified candidates; estimate only.</p>
            <p className="text-[10px] text-zinc-500 mt-0.5">{confirmedGroupCount} verified · {duplicateGroups.length - confirmedGroupCount} candidate</p>
          </div>
        </div>
      </div>

      {workspaceNativeCount > 0 && (
        <div className="flex items-start gap-2.5 p-3 rounded-xl bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900/40 text-xs text-blue-800 dark:text-blue-300">
          <Info className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            {workspaceNativeCount} Google Docs/Sheets/Slides or shortcut item(s) do not include a Drive checksum. They remain candidates until their exported/downloaded bytes are verified with <strong>Verify SHA-256</strong>. Drive shortcuts cannot be content-hashed.
          </span>
        </div>
      )}

      {duplicateGroups.length === 0 ? (
        <div className="text-center py-12 rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800">
          <CheckCircle className="w-12 h-12 text-emerald-500 mx-auto mb-3" />
          <h3 className="text-base font-bold">No duplicate groups found</h3>
          <p className="text-xs text-zinc-500 mt-1">
            Sync Google Drive to detect exact and candidate duplicate files.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Action Toolbar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-zinc-900 p-3.5 sm:p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 sm:sticky sm:top-[64px] z-20 shadow-sm">
            <div className="flex items-center gap-x-3 gap-y-2 flex-wrap text-xs">
              <span className="font-bold text-zinc-900 dark:text-zinc-100">{duplicateGroups.length} group(s)</span>
              <button
                type="button"
                onClick={handleSelectAllCopies}
                className="text-indigo-600 dark:text-indigo-400 hover:underline font-semibold cursor-pointer"
              >
                Select all copies
              </button>
              {confirmedGroupCount > 0 && (
                <button
                  type="button"
                  onClick={handleSelectConfirmedCopies}
                  className="text-emerald-600 dark:text-emerald-400 hover:underline font-semibold cursor-pointer"
                >
                  Select verified only
                </button>
              )}
              {selectedFilesToMove.length > 0 && (
                <button
                  type="button"
                  onClick={handleDeselectAll}
                  className="text-zinc-500 hover:underline cursor-pointer"
                >
                  Clear ({selectedFilesToMove.length})
                </button>
              )}
            </div>
            <button
              type="button"
              disabled={selectedFilesToMove.length === 0}
              onClick={handleMoveSelected}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed min-h-[40px]"
            >
              <FolderInput className="w-4 h-4" />
              Move selected ({selectedFilesToMove.length})
            </button>
          </div>

          {duplicateGroups.map(group => {
            const copies = group.files.slice(1).map(f => f.id);
            const allGroupCopiesSelected = copies.length > 0 && copies.every(id => selectedDuplicates.has(id));
            const hashLabel = group.hash.startsWith('md5:')
              ? `Verified copy (MD5 ${group.hash.slice(4, 10)}…)`
              : group.hash.startsWith('sha256:')
                ? `Verified copy (SHA-256 ${group.hash.slice(7, 13)}…)`
                : 'Candidate (संभावित) — verify SHA-256 before moving';

            return (
              <div
                key={group.hash}
                className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden"
              >
                <div className="px-4 py-2.5 border-b border-zinc-100 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs flex-wrap">
                  <span className={`font-bold ${group.confirmed ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                    {hashLabel}
                  </span>
                  <div className="flex items-center gap-3 flex-wrap">
                    {group.confirmed && <button
                      type="button"
                      onClick={() => toggleGroupCopies(group.files)}
                      className="text-[11px] font-bold text-indigo-600 dark:text-indigo-400 hover:underline cursor-pointer"
                    >
                      {allGroupCopiesSelected ? 'Unselect copies' : 'Select copies'}
                    </button>}
                    {!group.confirmed && onVerifyHashes && (
                      <button
                        type="button"
                        disabled={verifyBusy}
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400 hover:underline disabled:opacity-50 cursor-pointer"
                        onClick={() => onVerifyHashes(group.files.map(f => f.id))}
                      >
                        <RefreshCw className={`w-3 h-3 ${verifyBusy ? 'animate-spin' : ''}`} />
                        {verifyBusy ? 'Verifying…' : 'Verify SHA-256'}
                      </button>
                    )}
                    <span className="text-zinc-500">
                      {group.fileCount} files{group.reclaimableSize > 0 ? ` · ${formatBytes(group.reclaimableSize)}` : ''}
                    </span>
                  </div>
                </div>
                <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
                  {group.files.map((file, idx) => {
                    const isSelected = selectedDuplicates.has(file.id);
                    return (
                      <li
                        key={file.id}
                        onClick={() => group.confirmed && toggleSelect(file.id)}
                        className={`flex items-center gap-3 px-4 py-3 ${group.confirmed ? 'cursor-pointer' : 'cursor-not-allowed opacity-70'} transition ${
                          isSelected ? 'bg-indigo-50/70 dark:bg-indigo-950/30' : 'hover:bg-zinc-50 dark:hover:bg-zinc-800/40'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            if (group.confirmed) toggleSelect(file.id);
                          }}
                          disabled={!group.confirmed}
                          className="shrink-0 flex items-center justify-center w-6 h-6 rounded-md cursor-pointer disabled:cursor-not-allowed"
                          aria-label={group.confirmed ? `Select ${file.name}` : `${file.name} requires SHA-256 verification before selection`}
                          aria-pressed={isSelected}
                        >
                          {isSelected ? (
                            <span className="w-5 h-5 rounded-md bg-indigo-600 text-white flex items-center justify-center">
                              <Check className="w-3.5 h-3.5 stroke-[3]" />
                            </span>
                          ) : (
                            <span className="w-5 h-5 inline-block rounded-md border-2 border-zinc-400 dark:border-zinc-500 bg-white dark:bg-zinc-900" />
                          )}
                        </button>
                        <FileText className="w-4 h-4 text-zinc-400 shrink-0" />
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-semibold truncate text-zinc-900 dark:text-zinc-100">{file.name}</div>
                          <div className="text-[11px] text-zinc-500">
                            {formatFileSizeOrType(file)} · {formatDate(file.modifiedTime)}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {idx === 0 && (
                            <span className="hidden sm:inline-block px-2 py-0.5 rounded text-[10px] font-bold bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                              Primary
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              if (group.confirmed) onMoveFiles([file]);
                            }}
                            disabled={!group.confirmed}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-indigo-200 dark:border-indigo-800 text-[11px] font-bold text-indigo-600 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                            title={group.confirmed ? `Move ${file.name}` : 'Verify SHA-256 before moving this candidate'}
                          >
                            <FolderInput className="w-3.5 h-3.5" />
                            <span>Move</span>
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
