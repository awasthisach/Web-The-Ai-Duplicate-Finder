import React, { useState, useMemo } from 'react';
import { Search, Sparkles, Star, HardDrive, ExternalLink, FileText, FolderInput, X } from 'lucide-react';
import { DriveFile } from '../types';
import { runSemanticSearch } from '../lib/searchEngine';
import { formatBytes, formatDate } from '../lib/driveApi';

interface SemanticSearchProps {
  files: DriveFile[];
  onSelectFile: (file: DriveFile) => void;
  onMoveFile?: (file: DriveFile) => void;
  onToggleStar: (id: string) => void;
  onToggleOffline: (id: string) => void;
}

export const SemanticSearch: React.FC<SemanticSearchProps> = ({
  files,
  onSelectFile,
  onMoveFile,
  onToggleStar,
  onToggleOffline,
}) => {
  const [query, setQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('all');

  const searchResults = useMemo(() => {
    return runSemanticSearch(query, files, selectedCategory);
  }, [query, files, selectedCategory]);

  return (
    <div className="space-y-6">
      {/* Search Header */}
      <div className="rounded-2xl p-5 bg-gradient-to-r from-blue-600 via-indigo-600 to-violet-600 text-white shadow-lg space-y-4">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-amber-300" />
            <h2 className="text-base font-bold">Cross-Lingual Keyword Search</h2>
          </div>
          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-white/15 border border-white/25">
            Hindi · Hinglish · English
          </span>
        </div>
        <p className="text-xs text-blue-100 max-w-2xl">
          Find Drive files with keywords and curated Hindi / Hinglish / English concept matches — entirely in your browser, without a neural embedding model or remote AI service.
        </p>
        <div className="relative">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400" />
          <input
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="e.g. 'quarterly revenue spreadsheets' or 'बजट रिपोर्ट'..."
            className="w-full pl-10 pr-10 py-3 rounded-xl bg-white text-zinc-900 placeholder-zinc-400 text-sm font-medium shadow-inner focus:outline-none focus:ring-2 focus:ring-amber-400"
            autoFocus
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 p-1 rounded-md text-zinc-400 hover:text-zinc-700"
              title="Clear search"
              aria-label="Clear search"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Category filters */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-1.5 overflow-x-auto py-1">
          <span className="text-zinc-500 font-semibold text-[11px] mr-1">Filter:</span>
          {['all', 'document', 'spreadsheet', 'presentation', 'pdf', 'image', 'video', 'audio', 'archive', 'code'].map(cat => (
            <button
              key={cat}
              type="button"
              onClick={() => setSelectedCategory(cat)}
              className={`px-3 py-1.5 rounded-lg font-semibold capitalize transition ${
                selectedCategory === cat
                  ? 'bg-blue-600 text-white'
                  : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
        <span className="text-zinc-500 text-[11px]">
          {searchResults.length} result(s) found
        </span>
      </div>

      {/* Results List */}
      <div className="space-y-2">
        {searchResults.length === 0 ? (
          <div className="text-center py-16 border border-dashed border-zinc-200 dark:border-zinc-800 rounded-2xl">
            <p className="text-xs text-zinc-500">No matching files found for &quot;{query}&quot;.</p>
            <p className="text-[11px] text-zinc-400 mt-1">Try other keywords (English or देवनागरी) or reset the category filter.</p>
          </div>
        ) : (
          searchResults.map(({ file, score, matchedFields, matchSnippet, matchType }) => (
            <div
              key={file.id}
              className="p-3.5 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:border-blue-400 dark:hover:border-blue-500 transition shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <button
                type="button"
                className="flex items-start gap-3 flex-1 min-w-0 text-left"
                onClick={() => onSelectFile(file)}
                aria-label={`Preview ${file.name}`}
              >
                <div className="p-2.5 rounded-xl bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 shrink-0 mt-0.5 sm:mt-0">
                  <FileText className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-xs font-bold truncate text-zinc-900 dark:text-zinc-100">
                      {file.name}
                    </h3>
                    {matchType && (
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-md font-semibold capitalize ${
                          matchType === 'semantic'
                            ? 'bg-violet-100 dark:bg-violet-950/70 text-violet-700 dark:text-violet-300'
                            : matchType === 'fuzzy'
                              ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-700 dark:text-amber-300'
                              : 'bg-blue-100 dark:bg-blue-950/80 text-blue-700 dark:text-blue-300'
                        }`}
                      >
                        {matchType} · {Math.round(score)}
                      </span>
                    )}
                    {file.isGoogleDriveItem && (
                      <span className="text-[10px] px-2 py-0.5 rounded-md bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 font-semibold">
                        Drive
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 line-clamp-2">
                    {matchSnippet}
                  </p>
                  <div className="flex items-center gap-3 text-[10px] text-zinc-400 mt-1.5 flex-wrap">
                    <span>{formatBytes(file.size)}</span>
                    <span>•</span>
                    <span className="capitalize">{file.category}</span>
                    <span>•</span>
                    <span>Modified {formatDate(file.modifiedTime)}</span>
                    {matchedFields.length > 0 && (
                      <>
                        <span>•</span>
                        <span className="text-blue-500">Matched in: {matchedFields.join(', ')}</span>
                      </>
                    )}
                  </div>
                </div>
              </button>

              {/* Actions */}
              <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                <button
                  type="button"
                  onClick={() => onToggleStar(file.id)}
                  className={`p-2 rounded-xl border transition ${
                    file.starred
                      ? 'border-amber-400 bg-amber-50 text-amber-500 dark:bg-amber-950/40'
                      : 'border-zinc-200 dark:border-zinc-700 text-zinc-400 hover:text-amber-500'
                  }`}
                  title="Toggle star"
                >
                  <Star className={`w-3.5 h-3.5 ${file.starred ? 'fill-current' : ''}`} />
                </button>

                <button
                  type="button"
                  onClick={() => onToggleOffline(file.id)}
                  className={`p-2 rounded-xl border transition ${
                    file.isOffline
                      ? 'border-emerald-500 bg-emerald-50 text-emerald-600 dark:bg-emerald-950/40'
                      : 'border-zinc-200 dark:border-zinc-700 text-zinc-400 hover:text-emerald-500'
                  }`}
                  title="Toggle offline access"
                >
                  <HardDrive className="w-3.5 h-3.5" />
                </button>

                {onMoveFile && (
                  <button
                    type="button"
                    onClick={() => onMoveFile(file)}
                    className="p-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-400 hover:text-indigo-600"
                    title="Move to folder"
                  >
                    <FolderInput className="w-3.5 h-3.5" />
                  </button>
                )}

                {file.webViewLink && (
                  <a
                    href={file.webViewLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="p-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-zinc-400 hover:text-blue-600"
                    title="Open in Google Drive"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}

                <button
                  type="button"
                  onClick={() => onSelectFile(file)}
                  className="px-3 py-1.5 rounded-xl bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 transition"
                >
                  Preview
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};

export default SemanticSearch;
