import React, { useState, useMemo } from 'react';
import {
  Cloud,
  CheckCircle2,
  X,
  Search,
  RefreshCw,
} from 'lucide-react';
import { Dashboard } from './components/Dashboard';
import { Login } from './components/Login';
import { OfflineIndicator } from './components/OfflineIndicator';
import { MoveToFolderModal } from './components/MoveToFolderModal';
import { AuthErrorModal } from './components/AuthErrorModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useDriveApp, SYNC_MAX_FILES } from './hooks/useDriveApp';
import { downloadDiagnostics } from './lib/diagnostics';
import { searchFilesByKeyword } from './lib/searchEngine';

const DeviceStorageScanner = React.lazy(() =>
  import('./components/DeviceStorageScanner').then(m => ({ default: m.DeviceStorageScanner }))
);
const PrivacyVault = React.lazy(() =>
  import('./components/PrivacyVault').then(m => ({ default: m.PrivacyVault }))
);
const DuplicateFinder = React.lazy(() =>
  import('./components/DuplicateFinder').then(m => ({ default: m.DuplicateFinder }))
);
const SemanticSearch = React.lazy(() =>
  import('./components/SemanticSearch').then(m => ({ default: m.SemanticSearch }))
);
const OfflineFilesList = React.lazy(() =>
  import('./components/OfflineFilesList').then(m => ({ default: m.OfflineFilesList }))
);
const FilePreviewModal = React.lazy(() =>
  import('./components/FilePreviewModal').then(m => ({ default: m.FilePreviewModal }))
);

const TabLoadingFallback = () => (
  <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-8 space-y-4 animate-pulse">
    <div className="h-6 w-1/3 bg-zinc-200 dark:bg-zinc-800 rounded-lg" />
    <div className="h-20 w-full bg-zinc-100 dark:bg-zinc-800/60 rounded-xl" />
  </div>
);

export default function App() {
  const {
    files, folders, vaultFiles, cachedOfflineCount,
    isGoogleConnected, isDemoDrive, isGoogleLoading,
    driveFileTypeFilter, setDriveFileTypeFilter, driveCorpus,
    sharedDriveId, sharedDrives,
    driveTruncated, driveNotification, setDriveNotification,
    authErrorModalOpen, setAuthErrorModalOpen, authErrorMessage,
    activeTab, setActiveTab, syncStats, previewFile, setPreviewFile,
    moveTargetFiles, setMoveTargetFiles, verifyBusy, canUndoMove, undoBusy, stuckUndoEntries, userProfile,
    showDriveToast,
    handleUploadFile, handleUploadToDrive, handleConnectDemoDrive,
    handleGoogleSignIn, handleGsiSignIn, handleGoogleSignOut, handleSyncGoogleDrive,
    handleCorpusChange, handleCreateFolder, handleMoveFilesToFolder, handleUndoLastMove, handleDismissStuckUndoEntries,
    handleToggleStar, handleToggleOffline, handleVerifyHashes,
    handleAddVaultFile, handleDeleteVaultFile, handleUpdateVaultFile, handleReadVaultFile,
  } = useDriveApp();

  // Unified search input shared between header and Dashboard
  const [searchQuery, setSearchQuery] = useState('');

  const matchingFilesCount = useMemo(() => {
    if (!searchQuery.trim()) return files.length;
    return searchFilesByKeyword(files, searchQuery).length;
  }, [files, searchQuery]);

  const activePreviewFile = useMemo(() => {
    if (!previewFile) return null;
    return files.find(f => f.id === previewFile.id) || previewFile;
  }, [files, previewFile]);

  const rootLabel = useMemo(() => {
    if (driveCorpus === 'drive' && sharedDriveId) {
      const sd = sharedDrives.find(d => d.id === sharedDriveId);
      return sd ? `Root (${sd.name})` : 'Root (Shared Drive)';
    }
    if (driveCorpus === 'allDrives') {
      return 'Root (My Drive — My Drive items only)';
    }
    return 'Root (My Drive)';
  }, [driveCorpus, sharedDriveId, sharedDrives]);

  return (
    <ErrorBoundary>
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100">
      {/* Top Header */}
      <header className="sticky top-0 z-40 border-b border-zinc-200 dark:border-zinc-800 bg-white/95 dark:bg-zinc-900/95 backdrop-blur px-4 py-2.5">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
          {/* Logo & Status */}
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="p-2 rounded-xl bg-blue-600 text-white shadow-sm">
                <Cloud className="w-5 h-5" />
              </div>
              <div>
                <h1 className="font-bold text-sm leading-tight text-zinc-900 dark:text-zinc-100">
                  Drive Semantic Search
                </h1>
                <p className="text-[10px] text-zinc-500 font-medium">
                  Semantic Search &amp; Duplicate Organizer
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 md:hidden">
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full border border-zinc-200 dark:border-zinc-700 bg-zinc-100 dark:bg-zinc-800">
                {syncStats.status}
              </span>
            </div>
          </div>

          {/* Unified Search Input */}
          <div className="flex-1 max-w-xl relative">
            <div className="relative flex items-center">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400 pointer-events-none" />
              <input
                id="app-main-keyword-search"
                type="text"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="Search synced files (English / देवनागरी)..."
                className="w-full pl-10 pr-24 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-zinc-100/80 dark:bg-zinc-800/80 text-xs font-medium text-zinc-900 dark:text-zinc-100 placeholder-zinc-500 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:bg-white dark:focus:bg-zinc-900 transition"
              />
              <div className="absolute right-2.5 flex items-center gap-1">
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="p-1 rounded-md text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                    title="Clear search"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                ) : null}
                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-zinc-200 dark:bg-zinc-700 text-zinc-600 dark:text-zinc-300">
                  {matchingFilesCount}
                </span>
              </div>
            </div>
          </div>

          {/* User Auth & Actions */}
          <div className="flex items-center justify-end gap-2 shrink-0">
            <button
              type="button"
              onClick={downloadDiagnostics}
              className="hidden lg:inline-flex text-xs px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium transition"
              title="Export local diagnostics JSON"
            >
              Diagnostics
            </button>

            <Login
              userEmail={userProfile.email}
              userName={userProfile.displayName || 'Google User'}
              avatarUrl={userProfile.photoURL}
              isConnected={isGoogleConnected}
              isLoading={isGoogleLoading}
              onSignIn={handleGoogleSignIn}
              onSignOut={handleGoogleSignOut}
              onSyncDrive={() => handleSyncGoogleDrive(driveFileTypeFilter)}
            />
          </div>
        </div>
      </header>

      {/* Navigation Tabs */}
      <nav className="border-b border-zinc-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/60 backdrop-blur px-4">
        <div className="max-w-5xl mx-auto flex items-center justify-between">
          <div className="flex gap-1 py-2 overflow-x-auto text-[11px] sm:text-xs font-semibold scrollbar-none">
            {(['dashboard', 'search', 'duplicates', 'vault', 'storage_scanner', 'offline'] as const).map(id => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`shrink-0 px-2.5 sm:px-3 py-1.5 rounded-lg whitespace-nowrap transition cursor-pointer ${
                  activeTab === id
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'bg-transparent text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
              >
                {id === 'dashboard' ? 'Files & Dashboard' :
                 id === 'search' ? 'Semantic Search' :
                 id === 'duplicates' ? 'Duplicate Organizer' :
                 id === 'vault' ? 'Encrypted Vault' :
                 id === 'storage_scanner' ? 'Device Storage' :
                 'Offline Files'}
              </button>
            ))}
          </div>

          {searchQuery && activeTab !== 'dashboard' && (
            <button
              type="button"
              onClick={() => setActiveTab('dashboard')}
              className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1 shrink-0 ml-2"
            >
              <span>View {matchingFilesCount} search result(s)</span>
            </button>
          )}
        </div>
      </nav>

      {/* Main Content Area */}
      <main className="p-4 max-w-5xl mx-auto space-y-6">
        {/* Google Drive Account Linking Banner when Disconnected */}
        {isDemoDrive && (
          <div role="status" className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 text-xs text-amber-900 dark:text-amber-200">
            Demo workspace active. Sample files only; uploads and folders stay local. Sign in with Google to access your real Drive.
          </div>
        )}
        {!isGoogleConnected && !isDemoDrive && (
          <div className="rounded-2xl p-5 bg-gradient-to-r from-blue-50 via-indigo-50/60 to-white dark:from-blue-950/40 dark:via-indigo-950/20 dark:to-zinc-900 border border-blue-200 dark:border-blue-900/60 shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="p-1.5 rounded-lg bg-blue-600 text-white">
                  <Cloud className="w-4 h-4" />
                </span>
                <h3 className="font-bold text-sm text-zinc-900 dark:text-zinc-100">
                  Link your Google Drive Account
                </h3>
                <span className="text-[10px] font-semibold text-blue-700 dark:text-blue-300 bg-blue-100 dark:bg-blue-900/40 px-2 py-0.5 rounded-full">
                  Firebase Auth
                </span>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 max-w-xl">
                Sign in with Google to sync file metadata and MD5 checksums directly from your Google Drive for fast Unicode search, safe Move organization, and offline pinning.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={handleGoogleSignIn}
                disabled={isGoogleLoading}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-blue-600 text-white text-xs font-bold shadow-sm hover:bg-blue-700 transition disabled:opacity-50 min-h-[40px] cursor-pointer"
              >
                {isGoogleLoading ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <Cloud className="w-4 h-4" />
                )}
                <span>Sign in with Google</span>
              </button>

              <button
                type="button"
                onClick={handleConnectDemoDrive}
                className="px-3.5 py-2.5 rounded-xl bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200 text-xs font-semibold hover:bg-zinc-50 dark:hover:bg-zinc-700/60 transition min-h-[40px] cursor-pointer"
              >
                Try Demo Drive
              </button>
            </div>
          </div>
        )}

        {/* Tab 1: Dashboard with Synced Files List & Search Results */}
        {activeTab === 'dashboard' && (
          <Dashboard
            files={files}
            folders={folders}
            onUploadFile={handleUploadFile}
            onUploadToDrive={handleUploadToDrive}
            onMoveFilesToFolder={async (ids, folderId) => {
              await handleMoveFilesToFolder(ids, folderId);
            }}
            onCreateFolder={handleCreateFolder}
            onToggleStar={handleToggleStar}
            onToggleOffline={handleToggleOffline}
            onSelectTab={tab => setActiveTab(tab)}
            onSelectPreviewFile={setPreviewFile}
            isGoogleConnected={isGoogleConnected}
            isDemoDrive={isDemoDrive}
            isGoogleLoading={isGoogleLoading}
            googleUserEmail={userProfile.email}
            onConnectGoogleDrive={handleGoogleSignIn}
            onConnectDemoDrive={handleConnectDemoDrive}
            onSyncGoogleDrive={handleSyncGoogleDrive}
            driveFileTypeFilter={driveFileTypeFilter}
            onDriveFileTypeChange={t => {
              setDriveFileTypeFilter(t);
              handleSyncGoogleDrive(t);
            }}
            driveTruncated={driveTruncated}
            syncCap={SYNC_MAX_FILES}
            driveCorpus={driveCorpus}
            sharedDriveId={sharedDriveId}
            sharedDrives={sharedDrives}
            rootLabel={rootLabel}
            onDriveCorpusChange={handleCorpusChange}
            searchTerm={searchQuery}
            onSearchChange={setSearchQuery}
          />
        )}

        {/* Tab 2: Smart Search (Unicode & Metadata) */}
        {activeTab === 'search' && (
          <React.Suspense fallback={<TabLoadingFallback />}>
            <SemanticSearch
              files={files}
              onSelectFile={setPreviewFile}
              onMoveFile={f => setMoveTargetFiles([f])}
              onToggleStar={handleToggleStar}
              onToggleOffline={handleToggleOffline}
            />
          </React.Suspense>
        )}

        {/* Tab 3: Duplicate Organizer (Move-only) */}
        {activeTab === 'duplicates' && (
          <React.Suspense fallback={<TabLoadingFallback />}>
            <DuplicateFinder
              files={files}
              folders={folders}
              rootLabel={rootLabel}
              onMoveFiles={filesToMove => setMoveTargetFiles(filesToMove)}
              onMoveToFolder={handleMoveFilesToFolder}
              onVerifyHashes={handleVerifyHashes}
              verifyBusy={verifyBusy}
              onUndoLastMove={handleUndoLastMove}
              canUndoMove={canUndoMove}
              undoBusy={undoBusy}
              stuckUndoEntries={stuckUndoEntries}
              onDismissStuckUndo={handleDismissStuckUndoEntries}
            />
          </React.Suspense>
        )}

        {/* Tab 4: Encrypted Privacy Vault */}
        {activeTab === 'vault' && (
          <React.Suspense fallback={<TabLoadingFallback />}>
            <PrivacyVault
              vaultFiles={vaultFiles}
              onAddVaultFile={handleAddVaultFile}
              onDeleteVaultFile={handleDeleteVaultFile}
              onUpdateVaultFile={handleUpdateVaultFile}
              onReadVaultFile={handleReadVaultFile}
            />
          </React.Suspense>
        )}

        {/* Tab 5: Device Storage Scanner */}
        {activeTab === 'storage_scanner' && (
          <React.Suspense fallback={<TabLoadingFallback />}>
            <DeviceStorageScanner
              onImportToDrive={file => {
                handleUploadFile(file);
                showDriveToast('Imported to local list: ' + file.name);
              }}
            />
          </React.Suspense>
        )}

        {/* Tab 6: Offline Files List */}
        {activeTab === 'offline' && (
          <React.Suspense fallback={<TabLoadingFallback />}>
            <OfflineFilesList
              files={files}
              onToggleOffline={handleToggleOffline}
              onSelectFile={setPreviewFile}
            />
          </React.Suspense>
        )}
      </main>

      <OfflineIndicator cachedCount={cachedOfflineCount} />

      {/* Live Toast / Notifications */}
      {driveNotification && (
        <div className="fixed bottom-4 right-4 z-50 flex items-center gap-2 px-4 py-2.5 rounded-2xl bg-zinc-900 text-zinc-100 shadow-2xl text-xs font-semibold max-w-sm animate-in slide-in-from-bottom-2 duration-200">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{driveNotification}</span>
          <button
            type="button"
            onClick={() => setDriveNotification(null)}
            className="p-1 hover:bg-zinc-800 rounded-md"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Auth Error & Setup Modal */}
      <AuthErrorModal
        isOpen={authErrorModalOpen}
        errorMessage={authErrorMessage}
        onClose={() => setAuthErrorModalOpen(false)}
        onRetrySignIn={() => {
          setAuthErrorModalOpen(false);
          handleGoogleSignIn();
        }}
        onRetryWithGsi={() => {
          setAuthErrorModalOpen(false);
          handleGsiSignIn();
        }}
        onConnectDemoDrive={() => {
          setAuthErrorModalOpen(false);
          handleConnectDemoDrive();
        }}
        isLoading={isGoogleLoading}
      />

      {/* File Preview Modal */}
      {activePreviewFile && (
        <React.Suspense fallback={null}>
          <FilePreviewModal
            file={activePreviewFile}
            onClose={() => setPreviewFile(null)}
            onToggleOffline={() => handleToggleOffline(activePreviewFile.id)}
            onMove={() => {
              setMoveTargetFiles([activePreviewFile]);
              setPreviewFile(null);
            }}
          />
        </React.Suspense>
      )}

      {/* Shared Move to Folder Modal (Search, Duplicate Organizer, Preview) */}
      {moveTargetFiles.length > 0 && (
        <MoveToFolderModal
          isOpen={moveTargetFiles.length > 0}
          onClose={() => setMoveTargetFiles([])}
          selectedFiles={moveTargetFiles}
          folders={folders}
          allFiles={files}
          rootLabel={rootLabel}
          onConfirmMove={async folderId => {
            await handleMoveFilesToFolder(moveTargetFiles.map(f => f.id), folderId);
            setMoveTargetFiles([]);
          }}
          onCreateFolder={handleCreateFolder}
        />
      )}
    </div>
    </ErrorBoundary>
  );
}
