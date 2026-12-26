import React, { useState, useMemo, useEffect } from 'react';
import { Copy, FolderInput, CheckCircle, Check, FileText, RefreshCw, Info } from 'lucide-react';
import { DriveFile } from '../types';
import { findDuplicates, countWorkspaceNativeFiles } from '../lib/duplicateEngine';
import { formatBytes } from '../lib/driveApi';

interface DuplicateFinderProps {
  files: DriveFile[];
  onMoveFiles: (filesToMove: DriveFile[]) => void;
  onVerifyHashes?: (fileIds: string[]) => Promise<void>;
  verifyBusy?: boolean;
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

  const totalReclaimable = useMemo(
    () => duplicateGroups.reduce((acc, group) => acc + group.reclaimableSize, 0),
    [duplicateGroups]
  );

  const confirmedIds = useMemo(
    () =>
      new Set(
        duplicateGroups
          .filter(g => g.confirmed)
          .flatMap(g => g.files.map(f => f.id))
      ),
    [duplicateGroups]
  );

  useEffect(() => {
    setSelectedDuplicates(prev => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (confirmedIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [confirmedIds]);

  const toggleSelect = (id: string) => {
    if (!confirmedIds.has(id)) return;
    setSelectedDuplicates(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectAllDuplicates = () => {
    const next = new Set<string>();
    duplicateGroups.forEach(group => {
      if (!group.confirmed) return;
      group.files.slice(1).forEach(f => next.add(f.id));
    });
    setSelectedDuplicates(next);
  };

  const handleDeselectAll = () => setSelectedDuplicates(new Set());

  const selectedFilesToMove = useMemo(
    () => files.filter(f => selectedDuplicates.has(f.id) && confirmedIds.has(f.id)),
    [files, selectedDuplicates, confirmedIds]
  );

  const handleMoveSelected = () => {
    if (selectedFilesToMove.length === 0) return;
    onMoveFiles(selectedFilesToMove);
    setSelectedDuplicates(new Set());
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl p-5 sm:p-6 bg-gradient-to-br from-indigo-950/80 via-zinc-900 to-zinc-950 text-white border border-indigo-900/30 shadow-md">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3.5">
            <div className="p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 shrink-0">
              <Copy className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg sm:text-xl font-bold tracking-tight">Duplicate Organizer (Move Only)</h2>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                  Drive MD5 Checksum
                </span>
              </div>
              <p className="text-xs sm:text-sm text-zinc-400 mt-1 max-w-xl">
                No files are deleted here. Move confirmed duplicate copies into a review folder safely. Move unlocks only when Drive MD5 (or local SHA-256) checksum matches.
              </p>
            </div>
          </div>
          <div className="text-right">
            <p className="text-[11px] text-zinc-400 uppercase tracking-wider font-semibold">Duplicate size*</p>
            <p className="text-base sm:text-xl font-bold text-emerald-400 font-mono">{formatBytes(totalReclaimable)}</p>
            <p className="text-[10px] text-zinc-500 mt-0.5">*Exact only for MD5-confirmed groups</p>
          </div>
        </div>
      </div>

      {workspaceNativeCount > 0 && (
        <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900/40 text-xs text-blue-800 dark:text-blue-300">
          <Info className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            {workspaceNativeCount} Google Docs/Sheets/Slides file(s) do not provide an MD5 checksum from Google Drive. They are kept separate as unconfirmed candidates.
          </span>
        </div>
      )}

      {duplicateGroups.length === 0 ? (
        <div className="text-center py-12 rounded-2xl border border-dashed border-zinc-300 dark:border-zinc-800">
          <CheckCircle className="w-12 h-12 text-emerald-500 mx-auto mb-3" />
          <h3 className="text-base font-bold">No duplicate groups found</h3>
          <p className="text-xs text-zinc-500 mt-1">
            Sync Google Drive to compare binary files via real MD5 checksums.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-zinc-900 p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800">
            <div className="flex items-center gap-3 flex-wrap text-xs">
              <span className="font-semibold">{duplicateGroups.length} group(s)</span>
              <button
                type="button"
                onClick={handleSelectAllDuplicates}
                className="text-indigo-600 hover:underline font-medium"
              >
                Select non-primary (MD5 confirmed)
              </button>
              <button
                type="button"
                onClick={handleDeselectAll}
                className="text-zinc-500 hover:underline"
              >
                Clear selection
              </button>
              {onVerifyHashes && (
                <button
                  type="button"
                  disabled={verifyBusy}
                  onClick={() => {
                    const ids = duplicateGroups
                      .filter(g => !g.confirmed)
                      .flatMap(g => g.files.map(f => f.id));
                    onVerifyHashes(ids.length ? ids : files.map(f => f.id));
                  }}
                  className="inline-flex items-center gap-1 text-emerald-600 hover:underline font-medium disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${verifyBusy ? 'animate-spin' : ''}`} />
                  {verifyBusy ? 'Refreshing MD5…' : 'Refresh MD5 from Drive'}
                </button>
              )}
            </div>
            <button
              type="button"
              disabled={selectedFilesToMove.length === 0}
              onClick={handleMoveSelected}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
            >
              <FolderInput className="w-3.5 h-3.5" />
              Move selected to folder ({selectedFilesToMove.length})
            </button>
          </div>

          {duplicateGroups.map(group => {
            const hashLabel = group.hash.startsWith('md5:')
              ? `confirmed MD5 (${group.hash.slice(4, 12)}…)`
              : group.hash.startsWith('sha256:')
                ? `confirmed SHA-256 (${group.hash.slice(7, 15)}…)`
                : 'candidate (संभावित · no checksum) — move locked';

            return (
              <div
                key={group.hash}
                className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden"
              >
                <div className="px-4 py-2.5 border-b border-zinc-100 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs flex-wrap">
                  <span className={`font-bold ${group.confirmed ? 'text-emerald-600' : 'text-amber-600'}`}>
                    {hashLabel}
                  </span>
                  <div className="flex items-center gap-2">
                    {!group.confirmed && onVerifyHashes && (
                      <button
                        type="button"
                        disabled={verifyBusy}
                        className="text-[10px] font-bold text-emerald-600 hover:underline disabled:opacity-50"
                        onClick={() => onVerifyHashes(group.files.map(f => f.id))}
                      >
                        Check MD5
                      </button>
                    )}
                    <span className="text-zinc-500">
                      {group.fileCount} files · ~{formatBytes(group.reclaimableSize)}
                    </span>
                  </div>
                </div>
                <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
                  {group.files.map((file, idx) => (
                    <li key={file.id} className="flex items-center gap-3 px-4 py-3">
                      {group.confirmed ? (
                        <button
                          type="button"
                          onClick={() => toggleSelect(file.id)}
                          className="shrink-0"
                          title="Select to move to folder"
                        >
                          {selectedDuplicates.has(file.id) ? (
                            <Check className="w-4 h-4 text-indigo-600" />
                          ) : (
                            <span className="w-4 h-4 inline-block rounded border border-zinc-300 dark:border-zinc-600" />
                          )}
                        </button>
                      ) : (
                        <span
                          className="w-4 h-4 inline-block rounded border border-dashed border-zinc-300 dark:border-zinc-600 opacity-40 shrink-0"
                          title="MD5 checksum required before moving"
                        />
                      )}
                      <FileText className="w-4 h-4 text-zinc-400 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-semibold truncate">{file.name}</div>
                        <div className="text-[11px] text-zinc-500">
                          {formatBytes(file.size)} · {new Date(file.modifiedTime).toLocaleDateString()}
                        </div>
                      </div>
                      {idx === 0 && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                          Primary (keep)
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
