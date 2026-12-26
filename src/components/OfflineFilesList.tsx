import React from 'react';
import { HardDrive, CheckCircle2, FileText, ArrowRight } from 'lucide-react';
import { DriveFile } from '../types';
import { formatBytes } from '../lib/driveApi';

interface OfflineFilesListProps {
  files: DriveFile[];
  onToggleOffline: (id: string) => void;
  onSelectFile: (file: DriveFile) => void;
}

export const OfflineFilesList: React.FC<OfflineFilesListProps> = ({
  files,
  onToggleOffline,
  onSelectFile,
}) => {
  const offlineFiles = files.filter(f => f.isOffline);

  return (
    <div className="space-y-6">
      <div className="rounded-2xl p-5 bg-gradient-to-r from-emerald-50 to-teal-50 dark:from-emerald-950/30 dark:to-teal-950/20 border border-emerald-200 dark:border-emerald-900/40">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-emerald-600 text-white">
            <HardDrive className="w-5 h-5" />
          </div>
          <div>
            <h3 className="font-bold text-sm">Offline Storage</h3>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">
              {offlineFiles.length} file(s) available without internet connection.
            </p>
          </div>
        </div>
      </div>

      {offlineFiles.length === 0 ? (
        <div className="text-center py-12 border border-dashed border-zinc-200 dark:border-zinc-800 rounded-2xl">
          <p className="text-xs text-zinc-500">No files saved for offline access yet.</p>
          <p className="text-[11px] text-zinc-400 mt-1">
            Click the offline switch on any file in the list to make it available offline.
          </p>
        </div>
      ) : (
        <div className="grid gap-2">
          {offlineFiles.map(file => (
            <div
              key={file.id}
              className="flex items-center justify-between p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:border-emerald-400 transition"
            >
              <div
                className="flex items-center gap-3 flex-1 min-w-0 cursor-pointer"
                onClick={() => onSelectFile(file)}
              >
                <div className="p-2 rounded-lg bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400">
                  <FileText className="w-4 h-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <h4 className="text-xs font-semibold truncate">{file.name}</h4>
                  <p className="text-[10px] text-zinc-500">
                    {formatBytes(file.size)} • {file.category}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => onToggleOffline(file.id)}
                  className="text-xs px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  Remove offline
                </button>
                <button
                  type="button"
                  onClick={() => onSelectFile(file)}
                  className="p-1.5 rounded-lg text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                  title="Preview"
                >
                  <ArrowRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
