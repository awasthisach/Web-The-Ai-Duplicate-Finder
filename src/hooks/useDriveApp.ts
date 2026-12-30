import { useState, useEffect, useCallback, useRef } from 'react';
import { DriveFile, FolderItem, VaultFile, AppTab, UserProfile } from '../types';
import { INITIAL_DEMO_FILES, INITIAL_FOLDERS, DEMO_FILE_IDS, DEMO_FOLDER_IDS } from '../lib/demoData';
import { mergeDriveFiles } from '../lib/driveSync';
import {
  googleSignIn,
  signInWithGsi,
  googleSignOut,
  initAuth,
  ensureValidToken,
  getAccessToken,
  setCachedAccessToken,
  isAuthExpiredError,
} from '../lib/firebaseAuth';
import {
  fetchGoogleDriveData,
  fetchGoogleDriveFolders,
  getMyDriveRootId,
  createGoogleDriveFolder,
  moveDriveFilesWithLog,
  undoLastMove,
  runWithUndoLock,
  dismissMoveLogEntriesLocked,
  uploadFileToDrive,
  toggleStarInDrive,
  downloadDriveFileBytes,
  getDriveFileMetadata,
  listSharedDrives,
  DriveFileTypeFilter,
  DriveCorpus,
  SharedDriveInfo,
} from '../lib/googleDriveService';
import { isGoogleWorkspaceNative } from '../lib/duplicateEngine';
import { computeSha256Hex } from '../lib/vaultCrypto';
import { getOfflineBlob, saveOfflineBlob, removeOfflineBlob, removeOfflineBlobs } from '../lib/offlineCache';
import {
  AppStateConflictError,
  loadAppStateWithRevision,
  saveAppStateIfRevision,
  addMoveLogEntries,
  getLastMoveBatch,
  getMoveLogEntries,
  hasMoveLogEntries,
  removeMoveLogEntries,
} from '../lib/appDb';
import { createHashVerificationUpdate, requiresLiveDriveHashVerification } from '../lib/duplicateVerification';
import { createUniqueId } from '../lib/uniqueId';
import {
  checkMoveAuthGuard,
  clearDriveOfflineCacheOnSignOut,
  commitOfflineBlobIfSessionCurrent,
  createListPersistCoordinator,
  filterItemsForUi,
  type ListPersistCoordinator,
  mergeStateListsById,
} from '../lib/driveSafetyGuards';

const LEGACY_LS_FILES = 'drive_app_files_v2';
const LEGACY_LS_FOLDERS = 'drive_app_folders_v2';
const LEGACY_LS_VAULT = 'drive_app_vault_v2';
const EXPLICIT_SIGNOUT_LS_KEY = 'drive_explicit_signout_v1';
export const SYNC_MAX_FILES = 5000;

function readExplicitSignOutFlag(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    return localStorage.getItem(EXPLICIT_SIGNOUT_LS_KEY) === '1';
  } catch {
    return false;
  }
}

function writeExplicitSignOutFlag(signedOut: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (signedOut) {
      localStorage.setItem(EXPLICIT_SIGNOUT_LS_KEY, '1');
    } else {
      localStorage.removeItem(EXPLICIT_SIGNOUT_LS_KEY);
    }
  } catch {
    // Ignore storage restrictions
  }
}

async function validateOfflineFlags(files: DriveFile[]): Promise<DriveFile[]> {
  return Promise.all(files.map(async file => {
    if (!file.isOffline) return file;
    try {
      const cachedBlob = await getOfflineBlob(file.id);
      return cachedBlob ? file : { ...file, isOffline: false };
    } catch {
      return { ...file, isOffline: false };
    }
  }));
}

export function readSavedDriveCorpus(): { corpus: DriveCorpus; sharedDriveId: string } {
  try {
    if (typeof sessionStorage === 'undefined') {
      return { corpus: 'user', sharedDriveId: '' };
    }
    const raw = sessionStorage.getItem('drive_corpus');
    const savedId = sessionStorage.getItem('drive_shared_id') || '';
    if (raw === 'allDrives') return { corpus: 'allDrives', sharedDriveId: '' };
    if (raw === 'drive' && savedId) return { corpus: 'drive', sharedDriveId: savedId };
  } catch {
    // Ignore storage restrictions
  }
  return { corpus: 'user', sharedDriveId: '' };
}

export function useDriveApp() {
  const [files, setFiles] = useState<DriveFile[]>(INITIAL_DEMO_FILES);
  const [folders, setFolders] = useState<FolderItem[]>(INITIAL_FOLDERS);
  const [vaultFiles, setVaultFiles] = useState<VaultFile[]>([]);
  const vaultFilesRef = useRef<VaultFile[]>([]);
  const vaultMutationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [dbHydrated, setDbHydrated] = useState<boolean>(false);
  const [vaultHydrated, setVaultHydrated] = useState<boolean>(false);
  const [vaultHydrationFailed, setVaultHydrationFailed] = useState<boolean>(false);

  const [isGoogleConnected, setIsGoogleConnected] = useState<boolean>(false);
  const [isDemoDrive, setIsDemoDrive] = useState<boolean>(false);
  const [isGoogleLoading, setIsGoogleLoading] = useState<boolean>(false);
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(null);

  const [userProfile, setUserProfile] = useState<UserProfile>({
    displayName: '',
    email: '',
    photoURL: '',
  });

  const [driveFileTypeFilter, setDriveFileTypeFilter] = useState<DriveFileTypeFilter>('all');
  const [driveCorpus, setDriveCorpus] = useState<DriveCorpus>(() => readSavedDriveCorpus().corpus);
  const [sharedDriveId, setSharedDriveId] = useState<string>(() => readSavedDriveCorpus().sharedDriveId);
  const [sharedDrives, setSharedDrives] = useState<SharedDriveInfo[]>([]);

  const [driveTruncated, setDriveTruncated] = useState<boolean>(false);
  const [driveNotification, setDriveNotification] = useState<string | null>(null);

  const [authErrorModalOpen, setAuthErrorModalOpen] = useState<boolean>(false);
  const [authErrorMessage, setAuthErrorMessage] = useState<string>('');

  const [activeTab, setActiveTab] = useState<AppTab>('dashboard');
  const [previewFile, setPreviewFile] = useState<DriveFile | null>(null);
  const [moveTargetFiles, setMoveTargetFiles] = useState<DriveFile[]>([]);
  const [verifyBusy, setVerifyBusy] = useState<boolean>(false);
  const [canUndoMove, setCanUndoMove] = useState<boolean>(false);
  const [undoBusy, setUndoBusy] = useState<boolean>(false);
  const [stuckUndoEntries, setStuckUndoEntries] = useState<
    Array<{ id: number; fileName: string; reason: string }>
  >([]);

  const [syncStats, setSyncStats] = useState<{
    status: string;
    lastSyncedAt: string | null;
  }>({
    status: 'Ready',
    lastSyncedAt: null,
  });

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef<boolean>(true);
  const syncGenerationRef = useRef<number>(0);
  const syncAbortRef = useRef<AbortController | null>(null);
  const authSessionRef = useRef<number>(0);
  const isGoogleSessionActiveRef = useRef<boolean>(false);
  const hideDemoInUiRef = useRef<boolean>(false);
  const explicitSignOutRef = useRef<boolean>(readExplicitSignOutFlag());
  const offlinePinControllersRef = useRef<Map<string, AbortController>>(new Map());
  const inFlightOfflineWritesRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const filesRef = useRef<DriveFile[]>(INITIAL_DEMO_FILES);
  const filesCoordinatorRef = useRef<ListPersistCoordinator<DriveFile> | null>(null);
  const foldersCoordinatorRef = useRef<ListPersistCoordinator<FolderItem> | null>(null);
  const vaultRevisionRef = useRef<number>(0);
  const syncFnRef = useRef<
    (
      fileType?: DriveFileTypeFilter,
      corpus?: DriveCorpus,
      driveId?: string,
      overrideToken?: string
    ) => Promise<void>
  >(async () => {});

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  const invalidatePendingSync = useCallback(() => {
    syncGenerationRef.current += 1;
    if (syncAbortRef.current) {
      syncAbortRef.current.abort();
      syncAbortRef.current = null;
    }
  }, []);

  const invalidatePersistenceCoordinators = useCallback(() => {
    filesCoordinatorRef.current?.invalidate();
    foldersCoordinatorRef.current?.invalidate();
  }, []);

  const abortAllOfflinePins = useCallback(() => {
    authSessionRef.current += 1;
    invalidatePersistenceCoordinators();
    for (const controller of offlinePinControllersRef.current.values()) {
      controller.abort();
    }
    offlinePinControllersRef.current.clear();
  }, [invalidatePersistenceCoordinators]);

  const showDriveToast = useCallback((msg: string) => {
    if (!mountedRef.current) return;
    setDriveNotification(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        setDriveNotification(prev => (prev === msg ? null : prev));
      }
    }, 4500);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      invalidatePendingSync();
      abortAllOfflinePins();
      invalidatePersistenceCoordinators();
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [abortAllOfflinePins, invalidatePendingSync, invalidatePersistenceCoordinators]);

  const filterFilesForUi = useCallback(
    (items: DriveFile[]) =>
      filterItemsForUi(items, {
        isGoogleSessionActive: isGoogleSessionActiveRef.current,
        hideDemoItems: hideDemoInUiRef.current,
        allowOfflineDriveItems: !explicitSignOutRef.current,
        isOfflinePinned: file => file.isOffline === true,
        demoIds: DEMO_FILE_IDS,
        isDriveItem: file => Boolean(file.isGoogleDriveItem),
      }),
    []
  );

  const filterFoldersForUi = useCallback(
    (items: FolderItem[]) =>
      filterItemsForUi(items, {
        isGoogleSessionActive: isGoogleSessionActiveRef.current,
        hideDemoItems: hideDemoInUiRef.current,
        demoIds: DEMO_FOLDER_IDS,
        isDriveItem: folder => Boolean(folder.isGoogleDriveFolder),
      }),
    []
  );

  const getFilesCoordinator = useCallback((): ListPersistCoordinator<DriveFile> => {
    if (!filesCoordinatorRef.current) {
      filesCoordinatorRef.current = createListPersistCoordinator<DriveFile>({
        getSessionGeneration: () => authSessionRef.current,
        isMounted: () => mountedRef.current,
        filterForUi: filterFilesForUi,
        saveIfRevision: (value, expectedRevision) =>
          saveAppStateIfRevision('files', value, expectedRevision),
        loadWithRevision: () => loadAppStateWithRevision<DriveFile[]>('files'),
        isConflictError: err => err instanceof AppStateConflictError,
        applyReconciledState: (fromSnapshot, merged, pendingSnapshot, rebasedPending) => {
          if (!mountedRef.current) return;
          const computeNext = (prev: DriveFile[]) =>
            prev === fromSnapshot
              ? merged
              : pendingSnapshot !== null && rebasedPending !== null && prev === pendingSnapshot
                ? rebasedPending
                : mergeStateListsById(fromSnapshot, prev, merged).merged;
          filesRef.current = computeNext(filesRef.current);
          setFiles(computeNext);
        },
        onMergedCleanly: () => {
          showDriveToast('Merged non-overlapping file changes from another tab.');
        },
        onConflict: (_conflictedIds, savedNonConflictingChanges) => {
          showDriveToast(
            savedNonConflictingChanges
              ? 'Another tab updated saved file metadata. Kept the newer version for conflicting item(s) and saved your other changes.'
              : 'Another tab updated saved file metadata. Updated this tab to keep the newer version for conflicting item(s).'
          );
          console.warn('Conflicting cross-tab files update reconciled to merged remote state.');
        },
        onExhaustedConflicts: (hasUnsavedLocalChanges, conflictedIds) => {
          if (hasUnsavedLocalChanges && conflictedIds.length > 0) {
            showDriveToast(
              'Another tab kept updating file metadata. Kept newer version for conflicting item(s), but your other changes were NOT saved yet. Please retry before reloading.'
            );
          } else if (hasUnsavedLocalChanges) {
            showDriveToast(
              'Another tab kept updating file metadata. Your changes were NOT saved yet. Please retry before reloading.'
            );
          } else {
            showDriveToast(
              'Another tab kept updating file metadata. Updated this tab to the newer version.'
            );
          }
        },
        onError: err => {
          console.warn('Failed to persist files to IndexedDB:', err);
          showDriveToast('Warning: could not save file metadata to local storage.');
        },
      });
    }
    return filesCoordinatorRef.current;
  }, [filterFilesForUi, showDriveToast]);

  const getFoldersCoordinator = useCallback((): ListPersistCoordinator<FolderItem> => {
    if (!foldersCoordinatorRef.current) {
      foldersCoordinatorRef.current = createListPersistCoordinator<FolderItem>({
        getSessionGeneration: () => authSessionRef.current,
        isMounted: () => mountedRef.current,
        filterForUi: filterFoldersForUi,
        saveIfRevision: (value, expectedRevision) =>
          saveAppStateIfRevision('folders', value, expectedRevision),
        loadWithRevision: () => loadAppStateWithRevision<FolderItem[]>('folders'),
        isConflictError: err => err instanceof AppStateConflictError,
        applyReconciledState: (fromSnapshot, merged, pendingSnapshot, rebasedPending) => {
          if (!mountedRef.current) return;
          setFolders(prev =>
            prev === fromSnapshot
              ? merged
              : pendingSnapshot !== null && rebasedPending !== null && prev === pendingSnapshot
                ? rebasedPending
                : mergeStateListsById(fromSnapshot, prev, merged).merged
          );
        },
        onMergedCleanly: () => {
          showDriveToast('Merged non-overlapping folder changes from another tab.');
        },
        onConflict: (_conflictedIds, savedNonConflictingChanges) => {
          showDriveToast(
            savedNonConflictingChanges
              ? 'Another tab updated saved folders. Kept the newer version for conflicting folder(s) and saved your other changes.'
              : 'Another tab updated saved folders. Updated this tab to keep the newer version for conflicting folder(s).'
          );
          console.warn('Conflicting cross-tab folders update reconciled to merged remote state.');
        },
        onExhaustedConflicts: (hasUnsavedLocalChanges, conflictedIds) => {
          if (hasUnsavedLocalChanges && conflictedIds.length > 0) {
            showDriveToast(
              'Another tab kept updating folders. Kept newer version for conflicting folder(s), but your other changes were NOT saved yet. Please retry before reloading.'
            );
          } else if (hasUnsavedLocalChanges) {
            showDriveToast(
              'Another tab kept updating folders. Your changes were NOT saved yet. Please retry before reloading.'
            );
          } else {
            showDriveToast(
              'Another tab kept updating folders. Updated this tab to the newer version.'
            );
          }
        },
        onError: err => {
          console.warn('Failed to persist folders to IndexedDB:', err);
          showDriveToast('Warning: could not save folders to local storage.');
        },
      });
    }
    return foldersCoordinatorRef.current;
  }, [filterFoldersForUi, showDriveToast]);

  // Hydrate persisted state from IndexedDB (with one-time legacy localStorage migration)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [dbFilesState, dbFoldersState, dbVaultState] = await Promise.all([
          loadAppStateWithRevision<DriveFile[]>('files'),
          loadAppStateWithRevision<FolderItem[]>('folders'),
          loadAppStateWithRevision<VaultFile[]>('vault'),
        ]);
        if (cancelled) return;

        let filesToHydrate = dbFilesState.value;
        let filesBaselineRev = dbFilesState.revision;
        if (!filesToHydrate) {
          let legacy: string | null = null;
          try { legacy = localStorage.getItem(LEGACY_LS_FILES); } catch {}
          if (legacy) {
            try { filesToHydrate = JSON.parse(legacy) as DriveFile[]; } catch {}
            if (filesToHydrate) {
              try {
                filesBaselineRev = await saveAppStateIfRevision('files', filesToHydrate, dbFilesState.revision);
                try { localStorage.removeItem(LEGACY_LS_FILES); } catch {}
              } catch (migErr) {
                if (migErr instanceof AppStateConflictError) {
                  const latest = await loadAppStateWithRevision<DriveFile[]>('files');
                  filesToHydrate = latest.value;
                  filesBaselineRev = latest.revision;
                } else {
                  throw migErr;
                }
              }
            }
          }
        }
        const verifiedFiles = await validateOfflineFlags(filesToHydrate || INITIAL_DEMO_FILES);
        if (cancelled) return;
        const offlineFlagsChanged = Boolean(
          filesToHydrate &&
          (verifiedFiles.length !== filesToHydrate.length ||
            verifiedFiles.some((f, idx) => f !== filesToHydrate![idx]))
        );
        if (filesToHydrate) {
          // Apply the same session-aware UI visibility boundary used on conflict
          // reconciliation, while keeping the raw IndexedDB snapshot as lastPersisted
          // so signed-out reload never leaks old Drive items OR deletes remote records.
          const visibleHydratedFiles = filterFilesForUi(filesToHydrate);
          const visibleVerifiedFiles = offlineFlagsChanged
            ? filterFilesForUi(verifiedFiles)
            : visibleHydratedFiles;
          // Never treat a Drive item hidden by validateOfflineFlags (missing blob)
          // as a user deletion in appState['files']; only persist offline flag flips
          // on items that remain visible in the UI.
          const visibleVerifiedIds = new Set(visibleVerifiedFiles.map(f => f.id));
          const visibleBaseline = visibleHydratedFiles.filter(f => visibleVerifiedIds.has(f.id));
          const visibleOfflineChanged =
            visibleVerifiedFiles.length !== visibleBaseline.length ||
            visibleVerifiedFiles.some((f, idx) => f !== visibleBaseline[idx]);
          getFilesCoordinator().setBaseline(
            filesToHydrate,
            filesBaselineRev,
            visibleOfflineChanged ? visibleBaseline : visibleVerifiedFiles
          );
          filesRef.current = visibleVerifiedFiles;
          setFiles(visibleVerifiedFiles);
        } else {
          const visibleDemoFiles = filterFilesForUi(verifiedFiles);
          getFilesCoordinator().setBaseline(null, filesBaselineRev);
          filesRef.current = visibleDemoFiles;
          setFiles(visibleDemoFiles);
        }

        const foldersCoordinator = getFoldersCoordinator();
        let foldersBaselineRev = dbFoldersState.revision;
        if (dbFoldersState.value) {
          const visibleFolders = filterFoldersForUi(dbFoldersState.value);
          foldersCoordinator.setBaseline(dbFoldersState.value, foldersBaselineRev, visibleFolders);
          setFolders(visibleFolders);
        } else {
          let legacy: string | null = null;
          try { legacy = localStorage.getItem(LEGACY_LS_FOLDERS); } catch {}
          if (legacy) {
            let legacyFolders: FolderItem[] | null = null;
            try { legacyFolders = JSON.parse(legacy) as FolderItem[]; } catch {}
            if (legacyFolders) {
              try {
                foldersBaselineRev = await saveAppStateIfRevision('folders', legacyFolders, dbFoldersState.revision);
                const visibleLegacyFolders = filterFoldersForUi(legacyFolders);
                foldersCoordinator.setBaseline(legacyFolders, foldersBaselineRev, visibleLegacyFolders);
                setFolders(visibleLegacyFolders);
                try { localStorage.removeItem(LEGACY_LS_FOLDERS); } catch {}
              } catch (migErr) {
                if (migErr instanceof AppStateConflictError) {
                  const latest = await loadAppStateWithRevision<FolderItem[]>('folders');
                  foldersBaselineRev = latest.revision;
                  if (latest.value) {
                    const visibleLatestFolders = filterFoldersForUi(latest.value);
                    foldersCoordinator.setBaseline(latest.value, foldersBaselineRev, visibleLatestFolders);
                    setFolders(visibleLatestFolders);
                  } else {
                    foldersCoordinator.setBaseline(null, foldersBaselineRev);
                  }
                } else {
                  throw migErr;
                }
              }
            } else {
              foldersCoordinator.setBaseline(null, foldersBaselineRev);
            }
          } else {
            foldersCoordinator.setBaseline(null, foldersBaselineRev);
          }
        }

        vaultRevisionRef.current = dbVaultState.revision;
        if (dbVaultState.value) {
          vaultFilesRef.current = dbVaultState.value;
          setVaultFiles(dbVaultState.value);
        } else {
          let legacy: string | null = null;
          try { legacy = localStorage.getItem(LEGACY_LS_VAULT); } catch {}
          if (legacy) {
            let legacyVault: VaultFile[] | null = null;
            try { legacyVault = JSON.parse(legacy) as VaultFile[]; } catch {}
            if (legacyVault) {
              // Commit the migrated records before deleting the only legacy copy.
              try {
                vaultRevisionRef.current = await saveAppStateIfRevision('vault', legacyVault, dbVaultState.revision);
                vaultFilesRef.current = legacyVault;
                setVaultFiles(legacyVault);
                try { localStorage.removeItem(LEGACY_LS_VAULT); } catch {}
              } catch (migErr) {
                if (migErr instanceof AppStateConflictError) {
                  const latest = await loadAppStateWithRevision<VaultFile[]>('vault');
                  if (latest.value) {
                    vaultFilesRef.current = latest.value;
                    setVaultFiles(latest.value);
                  }
                  vaultRevisionRef.current = latest.revision;
                } else {
                  throw migErr;
                }
              }
            }
          }
        }
        setVaultHydrated(true);
        setDbHydrated(true);
      } catch (err) {
        console.warn('IndexedDB load failed:', err);
        if (!cancelled) {
          setVaultHydrationFailed(true);
          showDriveToast('Local storage (IndexedDB) unavailable; local writes are blocked until the app reloads successfully.');
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [filterFilesForUi, filterFoldersForUi, getFilesCoordinator, getFoldersCoordinator, showDriveToast]);

  // Persist changes to IndexedDB sequentially with atomic revision checks.
  // Skips unchanged hydrated snapshots, 3-way merges non-overlapping cross-tab
  // edits, reconciles UI state onto the merged result on conflicts (keeping remote
  // for conflicted items), and rebases rapid edits made during an in-flight merge.
  useEffect(() => {
    if (!dbHydrated) return;
    void getFilesCoordinator().enqueue(files);
  }, [files, dbHydrated, getFilesCoordinator]);

  useEffect(() => {
    if (!dbHydrated) return;
    void getFoldersCoordinator().enqueue(folders);
  }, [folders, dbHydrated, getFoldersCoordinator]);

  // Vault mutations persist transactionally through commitVaultFiles. Do not add
  // a second state-driven writer here: it could race the serialized queue and
  // overwrite a newer committed record list with an older render snapshot.

  useEffect(() => {
    let active = true;
    getMoveLogEntries()
      .then(entries => {
        if (!active) return;
        setCanUndoMove(entries.length > 0);
        const pendingCount = entries.filter(
          entry => entry.status === 'pending' || entry.status === 'cleanup_pending'
        ).length;
        if (pendingCount > 0) {
          showDriveToast(
            `Found ${pendingCount} unfinished Move WAL record(s) from a previous session. Run Undo to reconcile safely with Google Drive.`
          );
        }
      })
      .catch(() => {
        if (active) setCanUndoMove(false);
      });
    return () => {
      active = false;
    };
  }, [showDriveToast]);

  // Sync Google Drive files (including real md5Checksum) and folders
  const handleSyncGoogleDrive = useCallback(
    async (
      fileType?: DriveFileTypeFilter,
      corpus?: DriveCorpus,
      driveId?: string,
      overrideToken?: string
    ) => {
      invalidatePendingSync();
      const generation = syncGenerationRef.current;
      const abortController = new AbortController();
      syncAbortRef.current = abortController;
      const isCurrent = () =>
        mountedRef.current &&
        syncGenerationRef.current === generation &&
        !abortController.signal.aborted;

      const token =
        overrideToken || (await ensureValidToken());
      if (!isCurrent()) {
        return;
      }
      if (!token) {
        setIsGoogleLoading(false);
        showDriveToast('Please connect to Google Drive first.');
        return;
      }

      setIsGoogleLoading(true);
      setSyncStats(prev => ({ ...prev, status: 'Syncing...' }));

      try {
        const typeToFetch = fileType || driveFileTypeFilter;
        const corpusToFetch = corpus || driveCorpus;
        const sharedId = driveId !== undefined ? driveId : sharedDriveId;

        const [{ files: fetchedFiles, isTruncated }, fetchedFolders, drives] = await Promise.all([
          fetchGoogleDriveData(token, {
            fileType: typeToFetch,
            corpus: corpusToFetch,
            driveId: sharedId || undefined,
            maxFiles: SYNC_MAX_FILES,
            signal: abortController.signal,
          }),
          fetchGoogleDriveFolders(token, {
            corpus: corpusToFetch,
            driveId: sharedId || undefined,
            signal: abortController.signal,
          }).catch(err => {
            if (err?.name === 'AbortError' || abortController.signal.aborted) {
              throw err;
            }
            console.warn('Folder sync warning:', err);
            return null;
          }),
          listSharedDrives(token, abortController.signal),
        ]);

        if (!isCurrent()) return;

        // Purge offline snapshots when their Drive revision changes or disappears.
        // Read latest filesRef snapshot rather than a stale closure captured at sync start.
        const { staleOfflineIds } = mergeDriveFiles(filesRef.current, fetchedFiles);
        if (staleOfflineIds.length > 0) {
          try {
            await removeOfflineBlobs(staleOfflineIds);
          } catch (cacheError) {
            if (!isCurrent()) return;
            console.warn('Could not purge stale offline Drive snapshots:', cacheError);
            showDriveToast('Some outdated offline cache entries could not be removed. They are no longer marked available offline.');
          }
        }

        if (!isCurrent()) return;

        // Drive metadata, offline flags, and local hashes are merged by revision.
        setFiles(prev => {
          const merged = mergeDriveFiles(prev, fetchedFiles).files;
          filesRef.current = merged;
          return merged;
        });

        if (fetchedFolders !== null) {
          setFolders(fetchedFolders);
        }
        setSharedDrives(drives);

        setDriveTruncated(isTruncated);
        setSyncStats({
          status: 'Synced',
          lastSyncedAt: new Date().toLocaleTimeString(),
        });
        showDriveToast(
          `Synced ${fetchedFiles.length} file(s)${fetchedFolders ? ` and ${fetchedFolders.length} folder(s)` : ''} from Google Drive.`
        );
      } catch (err: any) {
        if (err?.name === 'AbortError' || !isCurrent()) {
          return;
        }
        console.warn('Sync failed:', err);
        const msg = err?.message || 'Failed to sync Google Drive files';
        const authExpired = err?.status === 401 || isAuthExpiredError(msg);
        if (authExpired || msg.includes('origin_mismatch')) {
          if (authExpired) {
            setCachedAccessToken(null);
            setGoogleAccessToken(null);
            setIsGoogleConnected(false);
            setSyncStats(prev => ({ ...prev, status: 'Auth expired' }));
          } else {
            setSyncStats(prev => ({ ...prev, status: 'Sync error' }));
          }
          showDriveToast(`Sync failed: ${msg}`);
          setAuthErrorMessage(msg);
          setAuthErrorModalOpen(true);
        } else {
          setSyncStats(prev => ({ ...prev, status: 'Sync error' }));
          showDriveToast(`Sync failed: ${msg}`);
        }
      } finally {
        if (mountedRef.current && syncGenerationRef.current === generation) {
          syncAbortRef.current = null;
          setIsGoogleLoading(false);
        }
      }
    },
    [driveCorpus, driveFileTypeFilter, invalidatePendingSync, sharedDriveId, showDriveToast]
  );

  useEffect(() => {
    syncFnRef.current = handleSyncGoogleDrive;
  }, [handleSyncGoogleDrive]);

  // Listen to Firebase Auth state (reads latest sync handler via ref to prevent stale closures)
  useEffect(() => {
    const unsubscribe = initAuth(
      async (user, token) => {
        isGoogleSessionActiveRef.current = true;
        hideDemoInUiRef.current = false;
        explicitSignOutRef.current = false;
        writeExplicitSignOutFlag(false);
        abortAllOfflinePins();
        setFiles(prev => prev.filter(file => !DEMO_FILE_IDS.has(file.id)));
        setFolders(prev => prev.filter(folder => !DEMO_FOLDER_IDS.has(folder.id)));
        setIsDemoDrive(false);
        setIsGoogleConnected(true);
        setGoogleAccessToken(token);
        setUserProfile({
          displayName: user.displayName || 'Google User',
          email: user.email || '',
          photoURL: user.photoURL || '',
        });
        showDriveToast(`Linked as ${user.displayName || user.email || 'Google User'}`);
        syncFnRef.current(undefined, undefined, undefined, token);
      },
      () => {
        isGoogleSessionActiveRef.current = false;
        invalidatePendingSync();
        abortAllOfflinePins();
        setIsDemoDrive(false);
        setIsGoogleConnected(false);
        setGoogleAccessToken(null);
        setUserProfile({ displayName: '', email: '', photoURL: '' });
      }
    );

    return () => {
      unsubscribe();
    };
  }, [abortAllOfflinePins, invalidatePendingSync, showDriveToast]);

  // Google Sign-In with Firebase
  const handleGoogleSignIn = async () => {
    setIsGoogleLoading(true);
    setSyncStats(prev => ({ ...prev, status: 'Signing in...' }));
    let handedOffToSync = false;

    try {
      const res = await googleSignIn();
      if (!res) {
        setSyncStats(prev => ({ ...prev, status: 'Ready' }));
        return;
      }

      isGoogleSessionActiveRef.current = true;
      hideDemoInUiRef.current = false;
      explicitSignOutRef.current = false;
      writeExplicitSignOutFlag(false);
      abortAllOfflinePins();
      setFiles(prev => prev.filter(file => !DEMO_FILE_IDS.has(file.id)));
      setFolders(prev => prev.filter(folder => !DEMO_FOLDER_IDS.has(folder.id)));
      setIsDemoDrive(false);
      setIsGoogleConnected(true);
      setGoogleAccessToken(res.accessToken);
      setUserProfile({
        displayName: res.user.displayName || 'Google User',
        email: res.user.email || '',
        photoURL: res.user.photoURL || '',
      });
      showDriveToast('Google Drive account linked successfully!');

      handedOffToSync = true;
      await handleSyncGoogleDrive(undefined, undefined, undefined, res.accessToken);
    } catch (err: any) {
      console.error('Google Sign-In Error:', err);
      const msg = err?.message || 'Authentication failed';
      setAuthErrorMessage(msg);
      setAuthErrorModalOpen(true);
      setSyncStats(prev => ({ ...prev, status: 'Auth error' }));
    } finally {
      if (!handedOffToSync && mountedRef.current) {
        setIsGoogleLoading(false);
      }
    }
  };

  // Direct GIS Sign-In (must be triggered directly by a user click)
  const handleGsiSignIn = async () => {
    setIsGoogleLoading(true);
    setSyncStats(prev => ({ ...prev, status: 'Signing in...' }));
    let handedOffToSync = false;

    try {
      const res = await signInWithGsi();
      if (!res) {
        setSyncStats(prev => ({ ...prev, status: 'Ready' }));
        return;
      }

      isGoogleSessionActiveRef.current = true;
      hideDemoInUiRef.current = false;
      explicitSignOutRef.current = false;
      writeExplicitSignOutFlag(false);
      abortAllOfflinePins();
      setFiles(prev => prev.filter(file => !DEMO_FILE_IDS.has(file.id)));
      setFolders(prev => prev.filter(folder => !DEMO_FOLDER_IDS.has(folder.id)));
      setIsDemoDrive(false);
      setIsGoogleConnected(true);
      setGoogleAccessToken(res.accessToken);
      setUserProfile({
        displayName: res.user.displayName || 'Google User',
        email: res.user.email || '',
        photoURL: res.user.photoURL || '',
      });
      showDriveToast('Google Drive account linked via Google Identity!');

      handedOffToSync = true;
      await handleSyncGoogleDrive(undefined, undefined, undefined, res.accessToken);
    } catch (err: any) {
      console.error('GIS Sign-In Error:', err);
      const msg = err?.message || 'Google Identity Sign-In failed';
      setAuthErrorMessage(msg);
      setAuthErrorModalOpen(true);
      setSyncStats(prev => ({ ...prev, status: 'Auth error' }));
    } finally {
      if (!handedOffToSync && mountedRef.current) {
        setIsGoogleLoading(false);
      }
    }
  };

  // Sign out
  const handleGoogleSignOut = async () => {
    try {
      isGoogleSessionActiveRef.current = false;
      hideDemoInUiRef.current = true;
      explicitSignOutRef.current = true;
      writeExplicitSignOutFlag(true);
      invalidatePendingSync();
      abortAllOfflinePins();
      const driveFileIds = filesRef.current.filter(f => f.isGoogleDriveItem || DEMO_FILE_IDS.has(f.id)).map(f => f.id);
      const signOutClean = await googleSignOut();
      let cacheCleared = true;
      try {
        await clearDriveOfflineCacheOnSignOut({
          driveFileIds,
          inFlightWrites: inFlightOfflineWritesRef.current,
          removeBlobs: removeOfflineBlobs,
        });
      } catch (cacheError) {
        cacheCleared = false;
        console.warn('Could not clear all cached Drive blobs on sign-out:', cacheError);
      }
      setIsGoogleLoading(false);
      setIsDemoDrive(false);
      setIsGoogleConnected(false);
      setGoogleAccessToken(null);
      setSharedDrives([]);
      setSharedDriveId('');
      setDriveCorpus('user');
      try {
        sessionStorage.removeItem('drive_corpus');
        sessionStorage.removeItem('drive_shared_id');
      } catch {}
      setDriveTruncated(false);
      setUserProfile({ displayName: '', email: '', photoURL: '' });
      setSyncStats({ status: 'Ready', lastSyncedAt: null });
      setFiles(prev => {
        const next = prev.filter(f => !f.isGoogleDriveItem && !DEMO_FILE_IDS.has(f.id));
        filesRef.current = next;
        return next;
      });
      setFolders(prev => prev.filter(f => !f.isGoogleDriveFolder && !DEMO_FOLDER_IDS.has(f.id)));
      showDriveToast(cacheCleared && signOutClean
        ? 'Signed out of Google Drive and cleared cached Drive blobs.'
        : 'Signed out locally, but token revocation or cache cleanup was not confirmed. Reconnect later; some cached Drive blobs may remain in this browser IndexedDB.');
    } catch (err) {
      console.warn('Sign out error:', err);
    }
  };

  // Demo Drive (no external URLs, preserves local user uploads)
  const handleConnectDemoDrive = () => {
    if (googleAccessToken || isGoogleConnected) {
      showDriveToast('Sign out of the real Google Drive account before switching to Demo Drive.');
      return;
    }
    isGoogleSessionActiveRef.current = false;
    hideDemoInUiRef.current = false;
    invalidatePendingSync();
    abortAllOfflinePins();
    setIsGoogleLoading(false);
    setIsDemoDrive(true);
    setIsGoogleConnected(false);
    setGoogleAccessToken(null);
    setUserProfile({
      displayName: 'Demo Workspace User',
      email: 'demo.user@example.org',
      photoURL: '',
    });
    setFiles(prev => {
      const localOnly = prev.filter(f => !f.isGoogleDriveItem);
      const demoIds = new Set(INITIAL_DEMO_FILES.map(f => f.id));
      const next = [...INITIAL_DEMO_FILES, ...localOnly.filter(f => !demoIds.has(f.id))];
      filesRef.current = next;
      return next;
    });
    setFolders(prev => {
      const existingIds = new Set(prev.map(f => f.id));
      return [...prev, ...INITIAL_FOLDERS.filter(f => !existingIds.has(f.id))];
    });
    showDriveToast('Demo Drive connected with sample documents.');
  };

  // File Operations (Move-only — no Delete)
  const handleUploadFile = (newFile: DriveFile) => {
    setFiles(prev => [newFile, ...prev]);
  };

  const handleUploadToDrive = async (file: File) => {
    const token = await ensureValidToken();
    if (!token) {
      throw new Error('Not connected to Google Drive');
    }
    const uploaded = await uploadFileToDrive(token, file);
    setFiles(prev => [uploaded, ...prev]);
    showDriveToast(`"${file.name}" uploaded to Google Drive.`);
  };

  /**
   * Creates a real folder on Google Drive when signed in (using My Drive root or active Shared Drive),
   * or a local demo folder when disconnected/in Demo mode.
   */
  const handleCreateFolder = async (name: string): Promise<FolderItem | null> => {
    const trimmed = name.trim();
    if (!trimmed) return null;

    const token = googleAccessToken
      ? await ensureValidToken()
      : null;

    if (token) {
      try {
        const parentId =
          driveCorpus === 'drive' && sharedDriveId
            ? sharedDriveId
            : await getMyDriveRootId(token);
        const created = await createGoogleDriveFolder(token, trimmed, parentId);
        setFolders(prev => [...prev, created]);
        showDriveToast(`Created Google Drive folder "${created.name}".`);
        return created;
      } catch (err: any) {
        console.warn('Drive folder creation error:', err);
        showDriveToast(`Could not create folder on Drive: ${err?.message || 'Drive API error'}`);
        return null;
      }
    }

    // Demo / local-only folder
    const localFolder: FolderItem = {
      id: createUniqueId('folder'),
      name: trimmed,
      fileCount: 0,
      isGoogleDriveFolder: false,
    };
    setFolders(prev => [...prev, localFolder]);
    showDriveToast(`Folder "${localFolder.name}" created (Demo/local only).`);
    return localFolder;
  };

  /**
   * Moves files on Google Drive via PATCH addParents/removeParents (with supportsAllDrives=true),
   * resolving the real My Drive root ID (or Shared Drive ID) when moving to Root.
   */
  const handleMoveFilesToFolder = async (
    fileIds: string[],
    targetFolderId: string | undefined
  ): Promise<string[]> => {
    if (fileIds.length === 0) return [];

    const idSet = new Set(fileIds);
    const targets = files.filter(f => idSet.has(f.id));
    const driveTargets = targets.filter(f => f.isGoogleDriveItem && !DEMO_FILE_IDS.has(f.id));

    const token = driveTargets.length > 0 ? await ensureValidToken() : null;
    const authGuard = checkMoveAuthGuard({
      targets,
      token,
      hadGoogleSession: Boolean(googleAccessToken || isGoogleConnected),
    });
    if (!authGuard.allowed) {
      showDriveToast(authGuard.message);
      setAuthErrorMessage(authGuard.message);
      setAuthErrorModalOpen(true);
      return [];
    }

    const batchId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `batch-${Date.now()}`;
    const timestamp = new Date().toISOString();

    if (authGuard.mode === 'drive' && token) {
      let resolvedParentId = targetFolderId;
      if (!resolvedParentId) {
        try {
          resolvedParentId =
            driveCorpus === 'drive' && sharedDriveId
              ? sharedDriveId
              : await getMyDriveRootId(token);
        } catch (err: any) {
          showDriveToast(`Could not resolve root folder ID: ${err?.message || 'Drive API error'}`);
          return [];
        }
      }

      const batchOutcome = await moveDriveFilesWithLog(
        token,
        driveTargets.map(file => ({
          batchId,
          fileId: file.id,
          fileName: file.name,
          newParentId: resolvedParentId!,
          oldParents: Array.isArray(file.parents) ? [...file.parents] : [],
          expectedModifiedTime: file.modifiedTime,
          timestamp,
        }))
      );

      if (batchOutcome.busy) {
        showDriveToast(
          batchOutcome.locksUnavailable
            ? 'Move blocked: this browser does not support Web Locks (navigator.locks) for safe cross-tab locking. Update your browser and try again.'
            : 'Another tab or action is running Move or Undo right now. Please wait and try again.'
        );
        return [];
      }

      const updatedParentsMap = new Map<string, string[]>();
      for (const moved of batchOutcome.moved) {
        updatedParentsMap.set(moved.id, moved.parents);
        if (moved.logWarning) {
          console.warn(`Move log warning for ${moved.logEntry.fileName}:`, moved.logWarning);
        }
      }
      if (batchOutcome.moved.length > 0 || batchOutcome.pendingRetainedCount > 0) {
        setCanUndoMove(true);
      }

      let logWarningCount = batchOutcome.logWarningCount;
      const walBlockedCount = batchOutcome.walBlockedCount;
      const pendingRetainedCount = batchOutcome.pendingRetainedCount;
      const conflictCount = batchOutcome.conflictCount;
      const authExpiredErr = batchOutcome.authExpiredError;
      const failCount =
        batchOutcome.failed.length - walBlockedCount - conflictCount;

      if (authExpiredErr) {
        const expiredMsg: string =
          authExpiredErr.message || 'Google Drive session expired (401). Please sign in again.';
        setCachedAccessToken(null);
        setGoogleAccessToken(null);
        setIsGoogleConnected(false);
        setSyncStats(prev => ({ ...prev, status: 'Auth expired' }));
        setAuthErrorMessage(expiredMsg);
        setAuthErrorModalOpen(true);
      }

      for (const failure of batchOutcome.failed) {
        console.warn(`Move failed for ${failure.fileName}:`, failure.error);
      }

      const localTargets = targets.filter(f => !f.isGoogleDriveItem);
      const localTargetIds = new Set(localTargets.map(f => f.id));
      const localLogEntries = localTargets.map(localFile => ({
        batchId,
        fileId: localFile.id,
        fileName: localFile.name,
        fromParents: Array.isArray(localFile.parents) ? [...localFile.parents] : [],
        toParentId: targetFolderId || '',
        actualParents: targetFolderId ? [targetFolderId] : [],
        status: 'committed' as const,
        timestamp,
        isGoogleDriveItem: false,
      }));

      setFiles(prev => {
        const next = prev.map(f => {
          const nextParents = updatedParentsMap.get(f.id);
          if (nextParents) {
            return { ...f, parents: nextParents };
          }
          if (localTargetIds.has(f.id)) {
            return { ...f, parents: targetFolderId ? [targetFolderId] : [] };
          }
          return f;
        });
        filesRef.current = next;
        return next;
      });

      if (localLogEntries.length > 0) {
        await runWithUndoLock(
          () => addMoveLogEntries(localLogEntries),
          () => {
            logWarningCount++;
            return [];
          }
        )
          .then(added => {
            if (added.length > 0) setCanUndoMove(true);
          })
          .catch(err => {
            logWarningCount++;
            console.warn('Failed to persist local move log:', err);
          });
      }

      const movedIds = [...updatedParentsMap.keys(), ...localTargetIds];
      const driveMovedCount = updatedParentsMap.size;
      const localMovedCount = localTargetIds.size;
      const parts: string[] = [];
      if (driveMovedCount > 0 && localMovedCount > 0) {
        parts.push(`Moved ${driveMovedCount} file(s) on Google Drive and ${localMovedCount} local file(s)`);
      } else if (driveMovedCount > 0) {
        parts.push(`Moved ${driveMovedCount} file(s) on Google Drive`);
      } else if (localMovedCount > 0) {
        parts.push(`Moved ${localMovedCount} local file(s)`);
      } else {
        parts.push('No files were moved');
      }
      if (conflictCount > 0) {
        parts.push(`${conflictCount} skipped (changed on Drive since last sync — please sync and retry)`);
      }
      if (walBlockedCount > 0) {
        parts.push(`${walBlockedCount} blocked locally (Undo log write failed before contacting Drive)`);
      }
      if (authExpiredErr) {
        parts.push('session expired (401) — please reconnect via Direct Google Identity (GIS)');
      } else if (failCount > 0) {
        parts.push(`${failCount} failed`);
      }
      if (pendingRetainedCount > 0) {
        parts.push(`${pendingRetainedCount} pending WAL entry(ies) kept for Undo reconciliation`);
      }
      if (logWarningCount > 0) {
        parts.push(`${logWarningCount} Undo log warning(s) — pending record retained for recovery`);
      }
      showDriveToast(parts.join('; ') + '.');
      return movedIds;
    }

    // Demo / local-only mode
    const localLogEntries = targets.map(f => ({
      batchId,
      fileId: f.id,
      fileName: f.name,
      fromParents: Array.isArray(f.parents) ? [...f.parents] : [],
      toParentId: targetFolderId || '',
      actualParents: targetFolderId ? [targetFolderId] : [],
      status: 'committed' as const,
      timestamp,
      isGoogleDriveItem: false,
    }));
    const localLockOutcome = await runWithUndoLock(
      async () => {
        setFiles(prev => {
          const next = prev.map(f =>
            idSet.has(f.id) ? { ...f, parents: targetFolderId ? [targetFolderId] : [] } : f
          );
          filesRef.current = next;
          return next;
        });
        let logWriteFailed = false;
        if (localLogEntries.length > 0) {
          await addMoveLogEntries(localLogEntries)
            .then(() => setCanUndoMove(true))
            .catch(err => {
              logWriteFailed = true;
              console.warn('Failed to persist local move log:', err);
            });
        }
        return { busy: false, locksUnavailable: false, logWriteFailed };
      },
      reason => ({ busy: true, locksUnavailable: reason === 'locks_unavailable', logWriteFailed: false })
    );
    if (localLockOutcome.busy) {
      showDriveToast(
        localLockOutcome.locksUnavailable
          ? 'Move blocked: this browser does not support Web Locks (navigator.locks) for safe cross-tab locking. Update your browser and try again.'
          : 'Another tab or action is running Move or Undo right now. Please wait and try again.'
      );
      return [];
    }
    showDriveToast(
      localLockOutcome.logWriteFailed
        ? `Moved ${targets.length} file(s) locally, but Undo log write failed.`
        : `Moved ${targets.length} file(s) (Demo/local mode).`
    );
    return targets.map(f => f.id);
  };

  const handleDismissStuckUndoEntries = async (ids: number[]) => {
    if (undoBusy || ids.length === 0) return;
    setUndoBusy(true);
    try {
      const res = await dismissMoveLogEntriesLocked(ids);
      if (res.busy) {
        showDriveToast(
          res.locksUnavailable
            ? 'Dismiss blocked: this browser does not support Web Locks (navigator.locks) for safe cross-tab locking. Update your browser and try again.'
            : 'Another tab is running Undo right now. Please wait and try again.'
        );
        return;
      }
      const dismissedSet = new Set(ids);
      setStuckUndoEntries(prev => prev.filter(item => !dismissedSet.has(item.id)));
      showDriveToast(
        `Dismissed ${res.dismissed} stuck Undo log entry(ies). Older moves can now be undone.`
      );
    } catch (err: any) {
      showDriveToast(
        `Could not dismiss stuck Undo log entry(ies): ${err?.message || 'Storage error'}`
      );
    } finally {
      setCanUndoMove(await hasMoveLogEntries().catch(() => false));
      setUndoBusy(false);
    }
  };

  const handleUndoLastMove = async () => {
    if (undoBusy) return;
    setUndoBusy(true);
    try {
      const batch = await getLastMoveBatch();
      if (batch.length === 0) {
        setCanUndoMove(false);
        setStuckUndoEntries([]);
        showDriveToast('No previous move to undo.');
        return;
      }

      const hasDriveItems = batch.some(entry => entry.isGoogleDriveItem !== false);
      if (!hasDriveItems) {
        const localOutcome = await runWithUndoLock(
          async () => {
            const latestBatch = await getLastMoveBatch();
            const localOnly = latestBatch.filter(e => e.isGoogleDriveItem === false);
            const restoreMap = new Map<string, string[]>();
            const idsToRemove: number[] = [];
            for (const entry of localOnly) {
              restoreMap.set(entry.fileId, [...(entry.fromParents || [])]);
              if (typeof entry.id === 'number') idsToRemove.push(entry.id);
            }
            if (restoreMap.size === 0) {
              return { busy: false, locksUnavailable: false, restored: 0, cleanupError: undefined as string | undefined };
            }
            setFiles(prev =>
              prev.map(f =>
                restoreMap.has(f.id) ? { ...f, parents: restoreMap.get(f.id)! } : f
              )
            );
            try {
              await removeMoveLogEntries(idsToRemove);
              return { busy: false, locksUnavailable: false, restored: restoreMap.size, cleanupError: undefined };
            } catch (cleanupErr: any) {
              return {
                busy: false,
                locksUnavailable: false,
                restored: restoreMap.size,
                cleanupError: cleanupErr?.message || 'Storage error',
              };
            }
          },
          reason => ({
            busy: true,
            locksUnavailable: reason === 'locks_unavailable',
            restored: 0,
            cleanupError: undefined as string | undefined,
          })
        );
        if (localOutcome.busy) {
          showDriveToast(
            localOutcome.locksUnavailable
              ? 'Undo blocked: this browser does not support Web Locks (navigator.locks) for safe cross-tab locking. Update your browser and try again.'
              : 'Another tab or action is already running Undo. Please wait and try again.'
          );
        } else if (localOutcome.cleanupError) {
          showDriveToast(
            `Undid move locally for ${localOutcome.restored} file(s), but log cleanup failed: ${localOutcome.cleanupError}`
          );
        } else {
          setStuckUndoEntries([]);
          showDriveToast(`Undid move for ${localOutcome.restored} file(s) (Demo/local mode).`);
        }
        return;
      }

      const token = await ensureValidToken();
      if (!token) {
        showDriveToast('Sign in expired. Please reconnect Google Drive to undo the last move.');
        return;
      }

      const result = await undoLastMove(token);
      if (result.busy) {
        showDriveToast(
          result.locksUnavailable
            ? 'Undo blocked: this browser does not support Web Locks (navigator.locks) for safe cross-tab locking. Update your browser and try again.'
            : 'Another tab or action is already running Undo. Please wait and try again.'
        );
        return;
      }

      const restoreMap = new Map<string, string[]>(Object.entries(result.updatedParents));
      const localIdsToRemove: number[] = [];
      for (const localEntry of result.skippedLocal) {
        restoreMap.set(localEntry.fileId, [...(localEntry.fromParents || [])]);
        if (typeof localEntry.id === 'number') localIdsToRemove.push(localEntry.id);
      }
      let localCleanupErrors = 0;
      if (localIdsToRemove.length > 0) {
        await removeMoveLogEntries(localIdsToRemove).catch(() => {
          localCleanupErrors++;
        });
      }

      if (restoreMap.size > 0) {
        setFiles(prev =>
          prev.map(f =>
            restoreMap.has(f.id) ? { ...f, parents: restoreMap.get(f.id)! } : f
          )
        );
      }

      const nextStuck: Array<{ id: number; fileName: string; reason: string }> = [];
      for (const drift of result.drifted) {
        if (typeof drift.entry.id === 'number') {
          nextStuck.push({
            id: drift.entry.id,
            fileName: drift.entry.fileName,
            reason: drift.reason,
          });
        }
      }
      for (const cf of result.cleanupFailed) {
        if (typeof cf.entry.id === 'number') {
          nextStuck.push({
            id: cf.entry.id,
            fileName: cf.entry.fileName,
            reason: `Cleanup pending: ${cf.error}`,
          });
        }
      }
      for (const fail of result.failed) {
        if (typeof fail.entry.id === 'number') {
          nextStuck.push({
            id: fail.entry.id,
            fileName: fail.entry.fileName,
            reason: fail.error,
          });
        }
      }
      setStuckUndoEntries(nextStuck);

      const authFailure = result.failed.find(f => f.status === 401 || isAuthExpiredError(f.error));
      if (authFailure) {
        setCachedAccessToken(null);
        setGoogleAccessToken(null);
        setIsGoogleConnected(false);
        setSyncStats(prev => ({ ...prev, status: 'Auth expired' }));
        setAuthErrorMessage(authFailure.error);
        setAuthErrorModalOpen(true);
      }

      const parts: string[] = [];
      const undoneCount = result.undone.length + result.skippedLocal.length;
      if (undoneCount > 0) parts.push(`Undid ${undoneCount} file(s)`);
      if (result.alreadyRestored.length > 0) {
        parts.push(`reconciled ${result.alreadyRestored.length} already-restored file(s)`);
      }
      if (result.drifted.length > 0) {
        parts.push(
          `${result.drifted.length} skipped (moved externally on Drive — Undo log kept)`
        );
      }
      if (result.cleanupFailed.length + localCleanupErrors > 0) {
        parts.push(
          `${result.cleanupFailed.length + localCleanupErrors} log cleanup warning(s)`
        );
      }
      if (result.failed.length > 0) {
        parts.push(`${result.failed.length} failed and remain in the undo log`);
      }
      showDriveToast(parts.length > 0 ? parts.join('; ') + '.' : 'No changes made.');
    } catch (err: any) {
      console.warn('Undo last move error:', err);
      showDriveToast(`Could not undo last move: ${err?.message || 'Drive API error'}`);
    } finally {
      setCanUndoMove(await hasMoveLogEntries().catch(() => false));
      setUndoBusy(false);
    }
  };

  const handleToggleStar = async (id: string) => {
    const target = files.find(f => f.id === id);
    if (!target) return;
    const prevStarred = target.starred;
    const newStarred = !prevStarred;

    setFiles(prev =>
      prev.map(f => (f.id === id ? { ...f, starred: newStarred } : f))
    );

    if (target.isGoogleDriveItem && googleAccessToken) {
      const token = await ensureValidToken();
      if (!token) {
        setFiles(prev =>
          prev.map(f => (f.id === id ? { ...f, starred: prevStarred } : f))
        );
        showDriveToast('Sign in expired. Star change was reverted.');
        return;
      }
      try {
        await toggleStarInDrive(token, id, newStarred);
      } catch (err: any) {
        console.warn('Failed to update star on Drive:', err);
        setFiles(prev =>
          prev.map(f => (f.id === id ? { ...f, starred: prevStarred } : f))
        );
        showDriveToast(`Could not update star: ${err?.message || 'Drive API error'}`);
      }
    }
  };

  /**
   * Revision-safe offline pinning:
   * 1. Fetches live Drive metadata (`modifiedTime`) before downloading.
   * 2. Downloads file bytes with AbortSignal cancellation support.
   * 3. Computes SHA-256 while bytes are in memory (for non-MD5 files).
   * 4. Immediately rechecks live Drive `modifiedTime` BEFORE committing to IndexedDB.
   * 5. Rejects stale bytes if the remote file changed mid-download, preserving any existing cached blob.
   */
  const handleToggleOffline = async (id: string) => {
    const target = filesRef.current.find(f => f.id === id) || files.find(f => f.id === id);
    if (!target) return;

    const existingController = offlinePinControllersRef.current.get(id);
    if (existingController) {
      existingController.abort();
      offlinePinControllersRef.current.delete(id);
    }

    if (target.isOffline) {
      try {
        await removeOfflineBlob(id);
        setFiles(prev => {
          const next = prev.map(f => (f.id === id ? { ...f, isOffline: false } : f));
          filesRef.current = next;
          return next;
        });
        showDriveToast(`Removed "${target.name}" from offline cache.`);
      } catch (err: any) {
        console.warn('Offline unpin failed:', err);
        showDriveToast(`Could not remove "${target.name}" from offline cache: ${err?.message || 'Storage error'}`);
      }
      return;
    }

    if (target.isGoogleDriveItem && googleAccessToken) {
      const sessionGen = authSessionRef.current;
      const token = await ensureValidToken();
      if (!mountedRef.current || authSessionRef.current !== sessionGen) {
        return;
      }
      if (!token) {
        showDriveToast('Sign in expired. Reconnect to pin Drive files offline.');
        return;
      }
      const controller = new AbortController();
      offlinePinControllersRef.current.set(id, controller);
      const isPinCurrent = () =>
        mountedRef.current &&
        authSessionRef.current === sessionGen &&
        !controller.signal.aborted &&
        offlinePinControllersRef.current.get(id) === controller;

      showDriveToast(`Caching "${target.name}" for offline access...`);
      try {
        const initialMeta = await getDriveFileMetadata(token, target.id, controller.signal);
        if (!isPinCurrent()) return;
        const initialModifiedTime = initialMeta.modifiedTime;
        if (!initialModifiedTime) {
          showDriveToast(`Could not verify revision for "${target.name}" before caching offline.`);
          return;
        }

        const { bytes, contentType } = await downloadDriveFileBytes(
          token,
          target.id,
          target.mimeType,
          controller.signal
        );
        if (!isPinCurrent()) return;

        // Compute SHA-256 before the final revision check so nothing delays commit after verification.
        const verification = target.md5Checksum
          ? null
          : createHashVerificationUpdate(
              { ...target, modifiedTime: initialModifiedTime },
              `${isGoogleWorkspaceNative(target.mimeType) ? 'export-sha256' : 'sha256'}:${await computeSha256Hex(bytes)}`
            );
        if (!isPinCurrent()) return;

        // Final revision check IMMEDIATELY before committing blob and offline marker.
        const finalMeta = await getDriveFileMetadata(token, target.id, controller.signal);
        if (!isPinCurrent()) return;
        const latestInState = filesRef.current.find(f => f.id === id);
        if (
          !finalMeta.modifiedTime ||
          finalMeta.modifiedTime !== initialModifiedTime ||
          (latestInState?.isGoogleDriveItem && latestInState.modifiedTime !== finalMeta.modifiedTime)
        ) {
          showDriveToast(
            `"${target.name}" changed on Google Drive during download; skipped saving outdated offline copy. Please retry.`
          );
          return;
        }

        const blob = new Blob([bytes], { type: contentType });
        const committed = await commitOfflineBlobIfSessionCurrent({
          fileId: target.id,
          blob,
          sessionGeneration: sessionGen,
          getCurrentSessionGeneration: () => authSessionRef.current,
          isAborted: () => controller.signal.aborted || !mountedRef.current,
          inFlightWrites: inFlightOfflineWritesRef.current,
          saveBlob: saveOfflineBlob,
          removeBlob: removeOfflineBlob,
        });
        if (!committed || !isPinCurrent()) return;

        setFiles(prev => {
          const next = prev.map(f =>
            f.id === id && (!f.isGoogleDriveItem || f.modifiedTime === finalMeta.modifiedTime)
              ? {
                  ...f,
                  isOffline: true,
                  ...(verification && !f.md5Checksum && f.modifiedTime === finalMeta.modifiedTime
                    ? verification
                    : {}),
                }
              : f
          );
          filesRef.current = next;
          return next;
        });
        showDriveToast(`"${target.name}" saved offline in IndexedDB.`);
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          return;
        }
        console.warn('Offline pin failed:', err);
        if (err?.status === 401 || isAuthExpiredError(err?.message)) {
          const expiredMsg = err?.message || 'Google Drive session expired (401). Please sign in again.';
          setCachedAccessToken(null);
          setGoogleAccessToken(null);
          setIsGoogleConnected(false);
          setSyncStats(prev => ({ ...prev, status: 'Auth expired' }));
          setAuthErrorMessage(expiredMsg);
          setAuthErrorModalOpen(true);
        }
        showDriveToast(`Could not cache "${target.name}": ${err?.message || 'Download failed'}`);
      } finally {
        if (offlinePinControllersRef.current.get(id) === controller) {
          offlinePinControllersRef.current.delete(id);
        }
      }
      return;
    }

    // Check if bytes were already cached locally
    try {
      const existingBlob = await getOfflineBlob(id);
      if (existingBlob) {
        setFiles(prev => {
          const next = prev.map(f => (f.id === id ? { ...f, isOffline: true } : f));
          filesRef.current = next;
          return next;
        });
        showDriveToast(`"${target.name}" marked offline (cached bytes found).`);
        return;
      }
    } catch (err: any) {
      showDriveToast(`Could not check offline cache: ${err?.message || 'Storage error'}`);
      return;
    }

    showDriveToast(`Cannot pin "${target.name}": no real file bytes available (connect Google Drive).`);
  };

  /**
   * Computes real SHA-256 checksums for binary files (or `export-sha256:` for exported
   * Google Workspace docs, which remain unconfirmed candidates). Skips Drive shortcuts.
   * For live Drive files, always downloads fresh bytes — never hashes a stale offline snapshot.
   */
  const handleVerifyHashes = async (fileIds: string[]) => {
    if (fileIds.length === 0) return;
    setVerifyBusy(true);
    try {
      const token = googleAccessToken
        ? await ensureValidToken()
        : null;

      const idSet = new Set(fileIds);
      const targets = filesRef.current.filter(f => idSet.has(f.id));
      const hashed = new Map<string, ReturnType<typeof createHashVerificationUpdate>>();
      let exportedCount = 0;
      let skippedShortcuts = 0;
      let failed = 0;

      for (const file of targets) {
        if (file.mimeType === 'application/vnd.google-apps.shortcut') {
          skippedShortcuts++;
          continue;
        }
        const hasCurrentSha256 =
          (file.contentHash?.startsWith('sha256:') ||
            file.contentHash?.startsWith('export-sha256:')) &&
          (!requiresLiveDriveHashVerification(file) ||
            file.contentHashModifiedTime === file.modifiedTime);
        if (file.md5Checksum || file.contentHash?.startsWith('md5:') || hasCurrentSha256) {
          continue;
        }

        const isWorkspace = isGoogleWorkspaceNative(file.mimeType);
        const prefix = isWorkspace ? 'export-sha256' : 'sha256';

        try {
          if (requiresLiveDriveHashVerification(file)) {
            // Cached Drive bytes are snapshots and may be stale after a remote edit.
            // Only a fresh download verified against live modifiedTime can prove the current hash.
            if (!token) {
              failed++;
              continue;
            }
            const initialMeta = await getDriveFileMetadata(token, file.id);
            if (!initialMeta.modifiedTime) {
              failed++;
              continue;
            }
            const { bytes } = await downloadDriveFileBytes(token, file.id, file.mimeType);
            const hex = await computeSha256Hex(bytes);
            const finalMeta = await getDriveFileMetadata(token, file.id);
            if (!finalMeta.modifiedTime || finalMeta.modifiedTime !== initialMeta.modifiedTime) {
              failed++;
              continue;
            }
            hashed.set(
              file.id,
              createHashVerificationUpdate({ ...file, modifiedTime: finalMeta.modifiedTime }, `${prefix}:${hex}`)
            );
            if (isWorkspace) exportedCount++;
            continue;
          }

          const cachedBlob = await getOfflineBlob(file.id);
          if (cachedBlob) {
            const hex = await computeSha256Hex(await cachedBlob.arrayBuffer());
            hashed.set(file.id, createHashVerificationUpdate(file, `${prefix}:${hex}`));
            if (isWorkspace) exportedCount++;
          } else {
            failed++;
          }
        } catch (err: any) {
          console.warn(`SHA-256 verify failed for ${file.name}:`, err);
          failed++;
          if (err?.status === 401 || isAuthExpiredError(err?.message)) {
            const expiredMsg = err?.message || 'Google Drive session expired (401). Please sign in again.';
            setCachedAccessToken(null);
            setGoogleAccessToken(null);
            setIsGoogleConnected(false);
            setSyncStats(prev => ({ ...prev, status: 'Auth expired' }));
            setAuthErrorMessage(expiredMsg);
            setAuthErrorModalOpen(true);
            break;
          }
        }
      }

      if (hashed.size > 0) {
        const verifiedBinary = hashed.size - exportedCount;
        setFiles(prev => {
          const next = prev.map(f => {
            const verification = hashed.get(f.id);
            if (!verification) return f;
            // Do not attach a hash computed from an older revision to a newer synced revision
            if (
              requiresLiveDriveHashVerification(f) &&
              verification.contentHashModifiedTime !== f.modifiedTime
            ) {
              return f;
            }
            return { ...f, ...verification };
          });
          filesRef.current = next;
          return next;
        });
        const parts: string[] = [];
        if (verifiedBinary > 0) parts.push(`SHA-256 verified for ${verifiedBinary} file(s)`);
        if (exportedCount > 0) {
          parts.push(`exported SHA-256 recorded for ${exportedCount} Workspace doc(s) (remains unconfirmed candidate)`);
        }
        if (skippedShortcuts > 0) parts.push(`${skippedShortcuts} shortcut(s) skipped`);
        if (failed > 0) parts.push(`${failed} failed`);
        showDriveToast(parts.join('; ') + '.');
      } else if (skippedShortcuts > 0 && failed === 0) {
        showDriveToast('Drive shortcuts have no file bytes to hash and remain blocked from duplicate moves.');
      } else if (!token && failed > 0) {
        showDriveToast('Connect Google Drive to verify file checksums.');
      } else if (failed > 0) {
        showDriveToast(`Could not verify ${failed} file(s); unverified candidates remain blocked from duplicate moves.`);
      } else {
        showDriveToast('Selected files are already hashed.');
      }
    } finally {
      setVerifyBusy(false);
    }
  };

  // Serialize Vault writes and enforce atomic IndexedDB revision checks so neither
  // concurrent calls in one tab nor stale saves from another tab can overwrite newer notes.
  const commitVaultFiles = useCallback((
    update: (current: VaultFile[]) => VaultFile[]
  ): Promise<void> => {
    const operation = vaultMutationQueueRef.current.then(async () => {
      if (!vaultHydrated) {
        throw new Error(vaultHydrationFailed
          ? 'Saved Vault notes could not be loaded. Reload the app before changing Vault data.'
          : 'Vault is still loading saved notes. Please wait a moment and try again.');
      }
      const nextVaultFiles = update(vaultFilesRef.current);
      try {
        const nextRev = await saveAppStateIfRevision('vault', nextVaultFiles, vaultRevisionRef.current);
        vaultRevisionRef.current = nextRev;
      } catch (err) {
        if (err instanceof AppStateConflictError) {
          throw new Error(
            'Another browser tab modified the Vault. Reload this tab before saving so newer encrypted notes are not overwritten.'
          );
        }
        throw err;
      }
      vaultFilesRef.current = nextVaultFiles;
      setVaultFiles(nextVaultFiles);
    });
    vaultMutationQueueRef.current = operation.catch(() => undefined);
    return operation;
  }, [vaultHydrated, vaultHydrationFailed]);

  const handleAddVaultFile = async (newFile: VaultFile): Promise<void> => {
    await commitVaultFiles(current => [newFile, ...current]);
    showDriveToast(`Encrypted and saved "${newFile.name}" to Vault.`);
  };

  const handleDeleteVaultFile = async (id: string): Promise<void> => {
    await commitVaultFiles(current => current.filter(file => file.id !== id));
    showDriveToast('Vault item removed.');
  };

  const handleUpdateVaultFile = async (updatedFile: VaultFile): Promise<void> => {
    await commitVaultFiles(current => {
      if (!current.some(file => file.id === updatedFile.id)) {
        throw new Error('Vault note no longer exists. Reload the Vault and try again.');
      }
      return current.map(file => file.id === updatedFile.id ? updatedFile : file);
    });
    showDriveToast('Vault note migrated. Its title and metadata are now encrypted.');
  };

  const handleCorpusChange = useCallback(
    (corpus: DriveCorpus, driveId?: string) => {
      const nextId = driveId || '';
      setDriveCorpus(corpus);
      setSharedDriveId(nextId);
      try {
        sessionStorage.setItem('drive_corpus', corpus);
        if (nextId) sessionStorage.setItem('drive_shared_id', nextId);
        else sessionStorage.removeItem('drive_shared_id');
      } catch {}
      handleSyncGoogleDrive(undefined, corpus, nextId);
    },
    [handleSyncGoogleDrive]
  );

  const cachedOfflineCount = files.filter(f => f.isOffline).length;

  return {
    files,
    folders,
    vaultFiles,
    cachedOfflineCount,
    isGoogleConnected,
    isDemoDrive,
    isGoogleLoading,
    googleAccessToken,
    driveFileTypeFilter,
    setDriveFileTypeFilter,
    driveCorpus,
    sharedDriveId,
    sharedDrives,
    driveTruncated,
    driveNotification,
    setDriveNotification,
    authErrorModalOpen,
    setAuthErrorModalOpen,
    authErrorMessage,
    activeTab,
    setActiveTab,
    syncStats,
    previewFile,
    setPreviewFile,
    moveTargetFiles,
    setMoveTargetFiles,
    verifyBusy,
    canUndoMove,
    undoBusy,
    stuckUndoEntries,
    userProfile,
    showDriveToast,
    handleUploadFile,
    handleUploadToDrive,
    handleConnectDemoDrive,
    handleGoogleSignIn,
    handleGsiSignIn,
    handleGoogleSignOut,
    handleSyncGoogleDrive,
    handleCorpusChange,
    handleCreateFolder,
    handleMoveFilesToFolder,
    handleUndoLastMove,
    handleDismissStuckUndoEntries,
    handleToggleStar,
    handleToggleOffline,
    handleVerifyHashes,
    handleAddVaultFile,
    handleDeleteVaultFile,
    handleUpdateVaultFile,
    ensureValidToken,
    getAccessToken,
  };
}
