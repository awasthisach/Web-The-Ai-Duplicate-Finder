import { useState, useEffect, useCallback, useRef } from 'react';
import { DriveFile, FolderItem, VaultFile, AppTab, UserProfile } from '../types';
import { INITIAL_DEMO_FILES, INITIAL_FOLDERS, DEMO_FILE_IDS, DEMO_FOLDER_IDS } from '../lib/demoData';
import { mergeDriveFiles, mergeDriveFolders, filterNonDemoItems } from '../lib/driveSync';
import {
  googleSignIn,
  signInWithGsi,
  googleSignOut,
  initAuth,
  ensureValidToken,
  getAccessToken,
  setCachedAccessToken,
  refreshAccessTokenSilently,
  isAuthExpiredError,
} from '../lib/firebaseAuth';
import { runWithSingleAuthRetry } from '../lib/driveAuthRetry';
import {
  fetchGoogleDriveData,
  fetchGoogleDriveFolders,
  getMyDriveRootId,
  createGoogleDriveFolder,
  moveDriveFileToFolder,
  moveDriveFileWithLog,
  moveDriveFilesWithLog,
  getDriveFileMetadata,
  undoLastMove,
  runWithUndoLock,
  dismissMoveLogEntriesLocked,
  uploadFileToDrive,
  toggleStarInDrive,
  downloadDriveFileBytes,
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
  saveAppState,
  addMoveLogEntries,
  getLastMoveBatch,
  getMoveLogEntries,
  hasMoveLogEntries,
  removeMoveLogEntries,
} from '../lib/appDb';
import { createHashVerificationUpdate, requiresLiveDriveHashVerification } from '../lib/duplicateVerification';
import { createUniqueId } from '../lib/uniqueId';
import {
  assertRemoteModifiedTimeUnchanged,
  checkSignedOutDriveMoveGuard,
  clearDriveOfflineCacheOnSignOut,
  commitOfflineBlobIfSessionCurrent,
} from '../lib/reliabilityGuards';
import { createRevisionedStatePersister, RevisionedPersister } from '../lib/idbRevisionCoordinator';
import { dispatchMountedToast } from '../lib/uiGuards';
import { commitVaultUpdateWithReadback, getVaultUpdateToastMessage } from '../lib/vaultMigration';

const LEGACY_LS_FILES = 'drive_app_files_v2';
const LEGACY_LS_FOLDERS = 'drive_app_folders_v2';
const LEGACY_LS_VAULT = 'drive_app_vault_v2';
export const SYNC_MAX_FILES = 5000;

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
  useEffect(()=>{filesRef.current=files},[files]);
  const [vaultFiles, setVaultFiles] = useState<VaultFile[]>([]);
  const vaultFilesRef = useRef<VaultFile[]>([]);
  const vaultMutationQueueRef = useRef<Promise<void>>(Promise.resolve());
  const syncGenerationRef=useRef(0); const syncAbortRef=useRef<AbortController|null>(null); const mountedRef=useRef(true); const filesRef=useRef<DriveFile[]>(INITIAL_DEMO_FILES); const offlineAbortControllersRef=useRef(new Map<string,AbortController>()); const authSessionGenRef=useRef(0); const inFlightPinsRef=useRef(new Map<string,Promise<unknown>>()); const vaultRevisionRef=useRef(0);
  const filesPersisterRef = useRef<RevisionedPersister<DriveFile> | null>(null);
  const foldersPersisterRef = useRef<RevisionedPersister<FolderItem> | null>(null);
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
  const syncFnRef = useRef<
    (
      fileType?: DriveFileTypeFilter,
      corpus?: DriveCorpus,
      driveId?: string,
      overrideToken?: string
    ) => Promise<void>
  >(async () => {});

  const showDriveToast = useCallback((msg: string) => {
    dispatchMountedToast(msg, mountedRef, toastTimerRef, setDriveNotification);
  }, []);

  const markAuthExpired = useCallback((err: unknown, fallbackMessage = 'Google Drive session expired (401). Please sign in again.') => {
    const expiredMsg =
      (err instanceof Error && err.message) ||
      (typeof (err as { error?: unknown } | null)?.error === 'string' && (err as { error: string }).error) ||
      fallbackMessage;
    setCachedAccessToken(null);
    setGoogleAccessToken(null);
    setIsGoogleConnected(false);
    setSyncStats(prev => ({ ...prev, status: 'Auth expired' }));
    setAuthErrorMessage(expiredMsg);
    setAuthErrorModalOpen(true);
    return expiredMsg;
  }, []);

  const runDriveWithAuthRetry = useCallback(
    <T,>(
      initialToken: string,
      operation: (token: string) => Promise<T>,
      shouldContinue?: () => boolean
    ): Promise<T> =>
      runWithSingleAuthRetry(initialToken, operation, {
        isAuthError: isAuthExpiredError,
        refreshToken: () => refreshAccessTokenSilently(),
        onTokenRefreshed: nextToken => {
          if (mountedRef.current) setGoogleAccessToken(nextToken);
        },
        onAuthExpired: err => {
          if (!shouldContinue || shouldContinue()) {
            markAuthExpired(err);
          }
        },
        shouldContinue,
      }),
    [markAuthExpired]
  );

  const getFilesPersister = useCallback((): RevisionedPersister<DriveFile> => {
    if (!filesPersisterRef.current) {
      filesPersisterRef.current = createRevisionedStatePersister<DriveFile>({
        saveIfRevision: (value, expectedRevision) =>
          saveAppStateIfRevision('files', value, expectedRevision),
        loadWithRevision: () => loadAppStateWithRevision<DriveFile[]>('files'),
        isConflictError: err => err instanceof AppStateConflictError,
        onConflict: ({ mergedValue, savedUserChanges, isLatest }) => {
          if (mountedRef.current && savedUserChanges && isLatest) {
            setFiles(prev => {
              const demoItems = prev.filter(item => DEMO_FILE_IDS.has(item.id));
              return demoItems.length > 0 ? [...mergedValue, ...demoItems] : mergedValue;
            });
          }
          showDriveToast(
            savedUserChanges
              ? 'File state changed in another tab. Refreshed revision and merged your changes.'
              : 'File state changed in another tab. Refreshed revision — your latest change was NOT saved yet; retry before reloading.'
          );
        },
        onError: err => {
          console.warn('Failed to persist files to IndexedDB:', err);
          showDriveToast('Warning: could not save file metadata to local storage.');
        },
      });
    }
    return filesPersisterRef.current;
  }, [showDriveToast]);

  const getFoldersPersister = useCallback((): RevisionedPersister<FolderItem> => {
    if (!foldersPersisterRef.current) {
      foldersPersisterRef.current = createRevisionedStatePersister<FolderItem>({
        saveIfRevision: (value, expectedRevision) =>
          saveAppStateIfRevision('folders', value, expectedRevision),
        loadWithRevision: () => loadAppStateWithRevision<FolderItem[]>('folders'),
        isConflictError: err => err instanceof AppStateConflictError,
        onConflict: ({ mergedValue, savedUserChanges, isLatest }) => {
          if (mountedRef.current && savedUserChanges && isLatest) {
            setFolders(prev => {
              const demoItems = prev.filter(item => DEMO_FOLDER_IDS.has(item.id));
              return demoItems.length > 0 ? [...mergedValue, ...demoItems] : mergedValue;
            });
          }
          showDriveToast(
            savedUserChanges
              ? 'Folders changed in another tab. Refreshed revision and merged your changes.'
              : 'Folders changed in another tab. Refreshed revision — your latest change was NOT saved yet; retry before reloading.'
          );
        },
        onError: err => {
          console.warn('Failed to persist folders to IndexedDB:', err);
          showDriveToast('Warning: could not save folders to local storage.');
        },
      });
    }
    return foldersPersisterRef.current;
  }, [showDriveToast]);

  useEffect(()=>()=>{mountedRef.current=false;syncGenerationRef.current+=1;syncAbortRef.current?.abort();for(const c of offlineAbortControllersRef.current.values())c.abort();offlineAbortControllersRef.current.clear();if(toastTimerRef.current)clearTimeout(toastTimerRef.current)},[]);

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
        vaultRevisionRef.current = dbVaultState.revision;

        let filesToHydrate = dbFilesState.value;
        let filesBaselineRev = dbFilesState.revision;
        if (!filesToHydrate) {
          let legacy: string | null = null;
          try { legacy = localStorage.getItem(LEGACY_LS_FILES); } catch {}
          if (legacy) {
            try { filesToHydrate = JSON.parse(legacy) as DriveFile[]; } catch {}
            if (filesToHydrate) {
              const nonDemoLegacy = filterNonDemoItems(filesToHydrate, DEMO_FILE_IDS);
              filesBaselineRev = await saveAppStateIfRevision('files', nonDemoLegacy, dbFilesState.revision);
              filesToHydrate = nonDemoLegacy;
              try { localStorage.removeItem(LEGACY_LS_FILES); } catch {}
            }
          }
        }
        if (filesToHydrate) {
          const verifiedFiles = await validateOfflineFlags(filesToHydrate);
          if (cancelled) return;
          getFilesPersister().setBaseline(
            filterNonDemoItems(filesToHydrate, DEMO_FILE_IDS),
            filesBaselineRev
          );
          setFiles(verifiedFiles);
        } else {
          // Keep demo data strictly in memory; never persist INITIAL_DEMO_FILES to IndexedDB.
          getFilesPersister().setBaseline([], filesBaselineRev);
          setFiles(INITIAL_DEMO_FILES);
        }

        let foldersToHydrate = dbFoldersState.value;
        let foldersBaselineRev = dbFoldersState.revision;
        if (!foldersToHydrate) {
          let legacy: string | null = null;
          try { legacy = localStorage.getItem(LEGACY_LS_FOLDERS); } catch {}
          if (legacy) {
            let legacyFolders: FolderItem[] | null = null;
            try { legacyFolders = JSON.parse(legacy) as FolderItem[]; } catch {}
            if (legacyFolders) {
              const nonDemoLegacy = filterNonDemoItems(legacyFolders, DEMO_FOLDER_IDS);
              foldersBaselineRev = await saveAppStateIfRevision('folders', nonDemoLegacy, dbFoldersState.revision);
              foldersToHydrate = nonDemoLegacy;
              try { localStorage.removeItem(LEGACY_LS_FOLDERS); } catch {}
            }
          }
        }
        if (foldersToHydrate) {
          getFoldersPersister().setBaseline(
            filterNonDemoItems(foldersToHydrate, DEMO_FOLDER_IDS),
            foldersBaselineRev
          );
          setFolders(foldersToHydrate);
        } else {
          // Keep demo folders strictly in memory; never persist INITIAL_FOLDERS to IndexedDB.
          getFoldersPersister().setBaseline([], foldersBaselineRev);
          setFolders(INITIAL_FOLDERS);
        }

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
              await saveAppState('vault', legacyVault);
              vaultFilesRef.current = legacyVault;
              setVaultFiles(legacyVault);
              try { localStorage.removeItem(LEGACY_LS_VAULT); } catch {}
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
  }, [getFilesPersister, getFoldersPersister, showDriveToast]);

  // Persist changes to IndexedDB with revision checks, skipping unchanged hydrated snapshots
  // and keeping in-memory demo data out of IndexedDB.
  useEffect(() => {
    if (!dbHydrated) return;
    void getFilesPersister().persist(filterNonDemoItems(files, DEMO_FILE_IDS));
  }, [files, dbHydrated, getFilesPersister]);

  useEffect(() => {
    if (!dbHydrated) return;
    void getFoldersPersister().persist(filterNonDemoItems(folders, DEMO_FOLDER_IDS));
  }, [folders, dbHydrated, getFoldersPersister]);

  // Vault mutations persist transactionally through commitVaultFiles. Do not add
  // a second state-driven writer here: it could race the serialized queue and
  // overwrite a newer committed record list with an older render snapshot.

  useEffect(() => {
    let active = true;
    Promise.all([hasMoveLogEntries(), getMoveLogEntries()])
      .then(([has, entries]) => {
        if (!active) return;
        setCanUndoMove(has);
        const pending = entries.filter(e => e.status === 'pending' || e.status === 'cleanup_pending');
        if (pending.length > 0) {
          showDriveToast(
            pending.some(e => e.status === 'cleanup_pending')
              ? 'A previous Drive move was completed but its local Undo log needs recovery. Review Undo before making another move.'
              : 'A previous Drive move may have been interrupted. Review Undo to reconcile it safely.'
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
      const generation=++syncGenerationRef.current;syncAbortRef.current?.abort();const controller=new AbortController();syncAbortRef.current=controller;const isCurrent=()=>mountedRef.current&&syncGenerationRef.current===generation&&!controller.signal.aborted;
      const token=overrideToken||(await ensureValidToken());
      if(!token||!isCurrent()){
        showDriveToast('Please connect to Google Drive first.');
        return;
      }

      if(!isCurrent())return;setIsGoogleLoading(true);
      setSyncStats(prev => ({ ...prev, status: 'Syncing...' }));

      try {
        const typeToFetch = fileType || driveFileTypeFilter;
        const corpusToFetch = corpus || driveCorpus;
        const sharedId = driveId !== undefined ? driveId : sharedDriveId;

        const [{ files: fetchedFiles, isTruncated }, fetchedFolders, drives] =
          await runDriveWithAuthRetry(
            token,
            activeToken =>
              Promise.all([
                fetchGoogleDriveData(activeToken, {
                  fileType: typeToFetch,
                  corpus: corpusToFetch,
                  driveId: sharedId || undefined,
                  maxFiles: SYNC_MAX_FILES,
                  signal: controller.signal,
                }),
                fetchGoogleDriveFolders(activeToken, {
                  corpus: corpusToFetch,
                  driveId: sharedId || undefined,
                  signal: controller.signal,
                }).catch(err => {
                  if (isAuthExpiredError(err) || err?.name === 'AbortError') throw err;
                  console.warn('Folder sync warning:', err);
                  return null;
                }),
                listSharedDrives(activeToken, { signal: controller.signal }),
              ]),
            isCurrent
          );

        // Purge offline snapshots when their Drive revision changes or disappears.
        if(!isCurrent())return;const { files: mergedFiles, staleOfflineIds } = mergeDriveFiles(filesRef.current, fetchedFiles);
        if (staleOfflineIds.length > 0&&isCurrent()) {
          try {
            await removeOfflineBlobs(staleOfflineIds);
          } catch (cacheError) {
            console.warn('Could not purge stale offline Drive snapshots:', cacheError);
            showDriveToast('Some outdated offline cache entries could not be removed. They are no longer marked available offline.');
          }
        }

        // Drive metadata, offline flags, and local hashes are merged by revision.
        if(!isCurrent())return;setFiles(prev=>mergeDriveFiles(prev,fetchedFiles).files);

        if(!isCurrent())return;if(fetchedFolders!==null){
          setFolders(prev=>mergeDriveFolders(prev,fetchedFolders,mergedFiles));
        }
        setSharedDrives(drives);

        setDriveTruncated(isTruncated);
        setSyncStats({
          status: 'Synced',
          lastSyncedAt: new Date().toLocaleTimeString(),
        });
        const baseMsg = `Synced ${fetchedFiles.length.toLocaleString()} file(s)${fetchedFolders ? ` and ${fetchedFolders.length} folder(s)` : ''} from Google Drive.`;
        showDriveToast(
          isTruncated
            ? `${baseMsg} Capped at ${SYNC_MAX_FILES.toLocaleString()} — duplicate detection is incomplete; use type filters to narrow.`
            : baseMsg
        );
      } catch(err:any){if(!isCurrent())return;console.warn('Sync failed:',err);
        const msg = err?.message || 'Failed to sync Google Drive files';
        if (isAuthExpiredError(err) || msg.includes('origin_mismatch')) {
          if (!isAuthExpiredError(err)) {
            setSyncStats(prev => ({ ...prev, status: 'Sync error' }));
            setAuthErrorMessage(msg);
            setAuthErrorModalOpen(true);
          }
          showDriveToast(`Sync failed: ${msg}`);
        } else {
          setSyncStats(prev => ({ ...prev, status: 'Sync error' }));
          showDriveToast(`Sync failed: ${msg}`);
        }
      } finally {if(isCurrent())setIsGoogleLoading(false);}
    },
    [driveCorpus, driveFileTypeFilter, googleAccessToken, runDriveWithAuthRetry, sharedDriveId, showDriveToast]
  );

  useEffect(() => {
    syncFnRef.current = handleSyncGoogleDrive;
  }, [handleSyncGoogleDrive]);

  // Listen to Firebase Auth state (reads latest sync handler via ref to prevent stale closures)
  useEffect(() => {
    const unsubscribe = initAuth(
      async (user, token) => {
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
        authSessionGenRef.current += 1;
        for (const c of offlineAbortControllersRef.current.values()) c.abort();
        offlineAbortControllersRef.current.clear();
        setIsDemoDrive(false);
        setIsGoogleConnected(false);
        setGoogleAccessToken(null);
        setUserProfile({ displayName: '', email: '', photoURL: '' });
      }
    );

    return () => {
      unsubscribe();
    };
  }, [showDriveToast]);

  // Google Sign-In with Firebase
  const handleGoogleSignIn = async () => {
    setIsGoogleLoading(true);
    setSyncStats(prev => ({ ...prev, status: 'Signing in...' }));

    try {
      const res = await googleSignIn();
      if (!res) {
        setSyncStats(prev => ({ ...prev, status: 'Ready' }));
        return;
      }

      authSessionGenRef.current += 1;
      for (const c of offlineAbortControllersRef.current.values()) c.abort();
      offlineAbortControllersRef.current.clear();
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

      await handleSyncGoogleDrive(undefined, undefined, undefined, res.accessToken);
    } catch (err: any) {
      console.error('Google Sign-In Error:', err);
      const msg = err?.message || 'Authentication failed';
      setAuthErrorMessage(msg);
      setAuthErrorModalOpen(true);
      setSyncStats(prev => ({ ...prev, status: 'Auth error' }));
    } finally {
      setIsGoogleLoading(false);
    }
  };

  // Direct GIS Sign-In (must be triggered directly by a user click)
  const handleGsiSignIn = async () => {
    setIsGoogleLoading(true);
    setSyncStats(prev => ({ ...prev, status: 'Signing in...' }));

    try {
      const res = await signInWithGsi();
      if (!res) {
        setSyncStats(prev => ({ ...prev, status: 'Ready' }));
        return;
      }

      authSessionGenRef.current += 1;
      for (const c of offlineAbortControllersRef.current.values()) c.abort();
      offlineAbortControllersRef.current.clear();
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

      await handleSyncGoogleDrive(undefined, undefined, undefined, res.accessToken);
    } catch (err: any) {
      console.error('GIS Sign-In Error:', err);
      const msg = err?.message || 'Google Identity Sign-In failed';
      setAuthErrorMessage(msg);
      setAuthErrorModalOpen(true);
      setSyncStats(prev => ({ ...prev, status: 'Auth error' }));
    } finally {
      setIsGoogleLoading(false);
    }
  };

  // Sign out
  const handleGoogleSignOut = async () => {
    syncGenerationRef.current += 1;
    syncAbortRef.current?.abort();
    authSessionGenRef.current += 1;
    for (const c of offlineAbortControllersRef.current.values()) c.abort();
    offlineAbortControllersRef.current.clear();
    try {
      const driveFileIds = filesRef.current.filter(f => f.isGoogleDriveItem || DEMO_FILE_IDS.has(f.id)).map(f => f.id);
      const signOutClean = await googleSignOut();
      let cacheCleared = true;
      try {
        await clearDriveOfflineCacheOnSignOut({
          driveFileIds,
          inFlightPins: inFlightPinsRef.current,
          removeBlobs: removeOfflineBlobs,
        });
      } catch (cacheError) {
        cacheCleared = false;
        console.warn('Could not clear all cached Drive blobs on sign-out:', cacheError);
      }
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
      setFiles(prev => prev.filter(f => !f.isGoogleDriveItem && !DEMO_FILE_IDS.has(f.id)));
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
    syncGenerationRef.current += 1;
    syncAbortRef.current?.abort();
    if (googleAccessToken || isGoogleConnected) {
      showDriveToast('Sign out of the real Google Drive account before switching to Demo Drive.');
      return;
    }
    authSessionGenRef.current += 1;
    for (const c of offlineAbortControllersRef.current.values()) c.abort();
    offlineAbortControllersRef.current.clear();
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
      return [...INITIAL_DEMO_FILES, ...localOnly.filter(f => !demoIds.has(f.id))];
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
    const uploaded = await runDriveWithAuthRetry(token, activeToken =>
      uploadFileToDrive(activeToken, file)
    );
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
        const created = await runDriveWithAuthRetry(token, async activeToken => {
          const parentId =
            driveCorpus === 'drive' && sharedDriveId
              ? sharedDriveId
              : await getMyDriveRootId(activeToken);
          return createGoogleDriveFolder(activeToken, trimmed, parentId);
        });
        setFolders(prev => (prev.some(f => f.id === created.id) ? prev : [...prev, created]));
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
    const driveTargets = targets.filter(f => f.isGoogleDriveItem === true && !DEMO_FILE_IDS.has(f.id));

    const token =
      driveTargets.length > 0 && googleAccessToken
        ? await ensureValidToken()
        : null;

    const authGuard = checkSignedOutDriveMoveGuard(targets, token, DEMO_FILE_IDS);
    if (!authGuard.allowed) {
      showDriveToast(authGuard.message || 'Sign in to Google Drive to move these files.');
      return [];
    }

    const batchId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `batch-${Date.now()}`;
    const timestamp = new Date().toISOString();

    if (token && driveTargets.length > 0) {
      let resolvedParentId = targetFolderId;
      let activeToken = token;
      if (!resolvedParentId) {
        try {
          resolvedParentId =
            driveCorpus === 'drive' && sharedDriveId
              ? sharedDriveId
              : await runDriveWithAuthRetry(activeToken, t => {
                  activeToken = t;
                  return getMyDriveRootId(t);
                });
        } catch (err: any) {
          showDriveToast(`Could not resolve root folder ID: ${err?.message || 'Drive API error'}`);
          return [];
        }
      }

      const updatedParentsMap = new Map<string, string[]>();
      const localLogEntries: Array<{
        batchId: string;
        fileId: string;
        fileName: string;
        fromParents: string[];
        toParentId: string;
        actualParents?: string[];
        status: 'committed';
        timestamp: string;
        isGoogleDriveItem: boolean;
      }> = [];
      let failCount = 0;
      let walBlockedCount = 0;
      let pendingRetainedCount = 0;
      let logWarningCount = 0;

      let authExpiredMsg: string | null = null;

      const moveEntries=driveTargets.map(file=>({batchId,fileId:file.id,fileName:file.name,newParentId:resolvedParentId!,oldParents:Array.isArray(file.parents)?[...file.parents]:[],expectedModifiedTime:file.modifiedTime,timestamp}));
      try{const results=await runDriveWithAuthRetry(activeToken,t=>moveDriveFilesWithLog(t,moveEntries));for(let i=0;i<results.length;i++){const file=driveTargets[i],result=results[i];updatedParentsMap.set(file.id,result.parents);setCanUndoMove(true);if(result.logWarning){logWarningCount++;console.warn(`Move log warning for ${file.name}:`,result.logWarning)}}}
      catch(err:any){console.warn('Drive move batch failed:',err);if(isAuthExpiredError(err)){authExpiredMsg=err?.message||'Google Drive session expired (401). Please sign in again.';failCount=driveTargets.length}else if(err?.busy||err?.walBlocked){failCount=driveTargets.length}else if(err?.pendingRetained){pendingRetainedCount=driveTargets.length;setCanUndoMove(true)}else failCount=driveTargets.length;}

      const localTargets = targets.filter(f => !f.isGoogleDriveItem);
      const localTargetIds = new Set(localTargets.map(f => f.id));
      for (const localFile of localTargets) {
        localLogEntries.push({
          batchId,
          fileId: localFile.id,
          fileName: localFile.name,
          fromParents: Array.isArray(localFile.parents) ? [...localFile.parents] : [],
          toParentId: targetFolderId || '',
          actualParents: targetFolderId ? [targetFolderId] : [],
          status: 'committed',
          timestamp,
          isGoogleDriveItem: false,
        });
      }

      setFiles(prev =>
        prev.map(f => {
          const nextParents = updatedParentsMap.get(f.id);
          if (nextParents) {
            return { ...f, parents: nextParents };
          }
          if (localTargetIds.has(f.id)) {
            return { ...f, parents: targetFolderId ? [targetFolderId] : [] };
          }
          return f;
        })
      );

      if(localLogEntries.length>0){await runWithUndoLock(async()=>{await addMoveLogEntries(localLogEntries);setCanUndoMove(true)},()=>{throw new Error('Another Move/Undo operation is already in progress.')}).catch(err=>{logWarningCount++;console.warn('Failed to persist local move log:',err)})}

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
      if (walBlockedCount > 0) {
        parts.push(`${walBlockedCount} blocked locally (Undo log write failed before contacting Drive)`);
      }
      if (authExpiredMsg) {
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
    setFiles(prev =>
      prev.map(f =>
        idSet.has(f.id) ? { ...f, parents: targetFolderId ? [targetFolderId] : [] } : f
      )
    );
    let logWriteFailed = false;
    if (localLogEntries.length > 0) {
      await addMoveLogEntries(localLogEntries)
        .then(() => setCanUndoMove(true))
        .catch(err => {
          logWriteFailed = true;
          console.warn('Failed to persist local move log:', err);
        });
    }
    showDriveToast(
      logWriteFailed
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
        showDriveToast('Another tab is running Undo right now. Please wait and try again.');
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
              return { busy: false, restored: 0, cleanupError: undefined as string | undefined };
            }
            setFiles(prev =>
              prev.map(f =>
                restoreMap.has(f.id) ? { ...f, parents: restoreMap.get(f.id)! } : f
              )
            );
            try {
              await removeMoveLogEntries(idsToRemove);
              return { busy: false, restored: restoreMap.size, cleanupError: undefined };
            } catch (cleanupErr: any) {
              return {
                busy: false,
                restored: restoreMap.size,
                cleanupError: cleanupErr?.message || 'Storage error',
              };
            }
          },
          () => ({ busy: true, restored: 0, cleanupError: undefined as string | undefined })
        );
        if (localOutcome.busy) {
          showDriveToast('Another tab or action is already running Undo. Please wait and try again.');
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

      let result = await undoLastMove(token);
      if (result.busy) {
        showDriveToast('Another tab or action is already running Undo. Please wait and try again.');
        return;
      }

      const initialRestoreMap = new Map<string, string[]>(Object.entries(result.updatedParents));
      const initialSkippedLocal = [...result.skippedLocal];
      const initialUndone = [...result.undone];
      const initialAlreadyRestored = [...result.alreadyRestored];
      const initialCleanupFailed = [...result.cleanupFailed];

      const initialAuthFailure = result.failed.find(f => isAuthExpiredError(f));
      if (initialAuthFailure) {
        const refreshed = await refreshAccessTokenSilently();
        if (refreshed && refreshed !== token) {
          if (mountedRef.current) setGoogleAccessToken(refreshed);
          const retryResult = await undoLastMove(refreshed);
          if (retryResult.busy) {
            showDriveToast('Another tab or action is already running Undo. Please wait and try again.');
            return;
          }
          for (const [fid, parents] of Object.entries(retryResult.updatedParents)) {
            initialRestoreMap.set(fid, parents);
          }
          result = {
            ...retryResult,
            undone: [...initialUndone, ...retryResult.undone],
            alreadyRestored: [...initialAlreadyRestored, ...retryResult.alreadyRestored],
            cleanupFailed: [...initialCleanupFailed, ...retryResult.cleanupFailed],
            skippedLocal: [...initialSkippedLocal, ...retryResult.skippedLocal],
            updatedParents: Object.fromEntries(initialRestoreMap.entries()),
          };
        }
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

      const authFailure = result.failed.find(f => isAuthExpiredError(f));
      if (authFailure) {
        markAuthExpired(authFailure);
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
        await runDriveWithAuthRetry(token, activeToken =>
          toggleStarInDrive(activeToken, id, newStarred)
        );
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
   * Real offline pinning: downloads file bytes (or exports Workspace docs) and saves them to IndexedDB.
   * Only sets isOffline=true AFTER bytes are successfully stored.
   */
  const handleToggleOffline = async (id: string) => {
    const target = files.find(f => f.id === id);
    if (!target) return;

    if (target.isOffline) {
      try {
        await removeOfflineBlob(id);
        setFiles(prev => prev.map(f => (f.id === id ? { ...f, isOffline: false } : f)));
        showDriveToast(`Removed "${target.name}" from offline cache.`);
      } catch (err: any) {
        console.warn('Offline unpin failed:', err);
        showDriveToast(`Could not remove "${target.name}" from offline cache: ${err?.message || 'Storage error'}`);
      }
      return;
    }

    if (target.isGoogleDriveItem && googleAccessToken) {
      const token = await ensureValidToken();
      if (!token) {
        showDriveToast('Sign in expired. Reconnect to pin Drive files offline.');
        return;
      }
      showDriveToast(`Caching "${target.name}" for offline access...`);
      offlineAbortControllersRef.current.get(target.id)?.abort();
      const controller = new AbortController();
      offlineAbortControllersRef.current.set(target.id, controller);
      const capturedSessionGen = authSessionGenRef.current;

      const pinPromise = (async () => {
        try {
          const { bytes, contentType, shaHex } = await runDriveWithAuthRetry(
            token,
            async activeToken => {
              const before = await getDriveFileMetadata(activeToken, target.id);
              if (before.modifiedTime && before.modifiedTime !== target.modifiedTime) {
                throw new Error('File changed remotely before offline download. Sync and retry.');
              }
              const dl = await downloadDriveFileBytes(
                activeToken,
                target.id,
                target.mimeType,
                controller.signal
              );
              if (controller.signal.aborted || authSessionGenRef.current !== capturedSessionGen) {
                throw new DOMException('Offline pin cancelled', 'AbortError');
              }
              const computedSha = await computeSha256Hex(dl.bytes);
              if (controller.signal.aborted || authSessionGenRef.current !== capturedSessionGen) {
                throw new DOMException('Offline pin cancelled', 'AbortError');
              }
              const after = await getDriveFileMetadata(activeToken, target.id);
              assertRemoteModifiedTimeUnchanged(
                before.modifiedTime,
                after.modifiedTime,
                'File changed remotely or revision could not be verified after offline download. The snapshot was discarded.'
              );
              if (controller.signal.aborted || authSessionGenRef.current !== capturedSessionGen) {
                throw new DOMException('Offline pin cancelled', 'AbortError');
              }
              return { ...dl, shaHex: computedSha };
            },
            () => !controller.signal.aborted && authSessionGenRef.current === capturedSessionGen
          );
          if (controller.signal.aborted || authSessionGenRef.current !== capturedSessionGen) {
            throw new DOMException('Offline pin cancelled', 'AbortError');
          }
          const blob = new Blob([bytes], { type: contentType });
          await commitOfflineBlobIfSessionCurrent({
            fileId: target.id,
            blob,
            capturedSessionGen,
            getCurrentSessionGen: () => authSessionGenRef.current,
            saveBlob: saveOfflineBlob,
            removeBlob: removeOfflineBlob,
          });
          if (authSessionGenRef.current !== capturedSessionGen || !mountedRef.current) {
            return;
          }
          const hashPrefix = isGoogleWorkspaceNative(target.mimeType) ? 'export-sha256' : 'sha256';
          const verification = target.md5Checksum
            ? null
            : createHashVerificationUpdate(target, `${hashPrefix}:${shaHex}`);
          setFiles(prev =>
            prev.map(f =>
              f.id === id
                ? {
                    ...f,
                    isOffline: true,
                    ...(verification && !f.md5Checksum && f.modifiedTime === target.modifiedTime
                      ? verification
                      : {}),
                  }
                : f
            )
          );
          showDriveToast(`"${target.name}" saved offline in IndexedDB.`);
        } catch (err: any) {
          if (authSessionGenRef.current !== capturedSessionGen || !mountedRef.current) {
            return;
          }
          console.warn('Offline pin failed:', err);
          showDriveToast(`Could not cache "${target.name}": ${err?.message || 'Download failed'}`);
        } finally {
          if (offlineAbortControllersRef.current.get(target.id) === controller) {
            offlineAbortControllersRef.current.delete(target.id);
          }
        }
      })();

      inFlightPinsRef.current.set(target.id, pinPromise);
      try {
        await pinPromise;
      } finally {
        if (inFlightPinsRef.current.get(target.id) === pinPromise) {
          inFlightPinsRef.current.delete(target.id);
        }
      }
      return;
    }

    // Check if bytes were already cached locally
    try {
      const existingBlob = await getOfflineBlob(id);
      if (existingBlob) {
        setFiles(prev => prev.map(f => (f.id === id ? { ...f, isOffline: true } : f)));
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
      let activeToken = token;
      let authRefreshedOnce = false;

      const idSet = new Set(fileIds);
      const targets = files.filter(f => idSet.has(f.id));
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

        const verifyLive = async (tok: string) => {
          const before = await getDriveFileMetadata(tok, file.id);
          if (before.modifiedTime && before.modifiedTime !== file.modifiedTime) {
            return null;
          }
          const { bytes } = await downloadDriveFileBytes(tok, file.id, file.mimeType);
          const hex = await computeSha256Hex(bytes);
          const after = await getDriveFileMetadata(tok, file.id);
          try {
            assertRemoteModifiedTimeUnchanged(
              before.modifiedTime,
              after.modifiedTime,
              'File changed remotely or revision could not be verified after hash download.'
            );
          } catch {
            return null;
          }
          return hex;
        };

        try {
          if (requiresLiveDriveHashVerification(file)) {
            // Cached Drive bytes are snapshots and may be stale after a remote edit.
            // Only a fresh download can prove the current remote content hash.
            if (!activeToken) {
              failed++;
              continue;
            }
            const hex = await verifyLive(activeToken);
            if (!hex) {
              failed++;
              continue;
            }
            hashed.set(file.id, createHashVerificationUpdate(file, `${prefix}:${hex}`));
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
          if (requiresLiveDriveHashVerification(file) && isAuthExpiredError(err) && !authRefreshedOnce && activeToken) {
            authRefreshedOnce = true;
            const refreshed = await refreshAccessTokenSilently();
            if (refreshed && refreshed !== activeToken) {
              activeToken = refreshed;
              if (mountedRef.current) setGoogleAccessToken(refreshed);
              try {
                const retryHex = await verifyLive(refreshed);
                if (!retryHex) {
                  failed++;
                } else {
                  hashed.set(file.id, createHashVerificationUpdate(file, `${prefix}:${retryHex}`));
                  if (isWorkspace) exportedCount++;
                }
                continue;
              } catch (retryErr: any) {
                console.warn(`SHA-256 verify retry failed for ${file.name}:`, retryErr);
                failed++;
                if (isAuthExpiredError(retryErr)) {
                  markAuthExpired(retryErr);
                  break;
                }
                continue;
              }
            }
          }
          console.warn(`SHA-256 verify failed for ${file.name}:`, err);
          failed++;
          if (isAuthExpiredError(err)) {
            markAuthExpired(err);
            break;
          }
        }
      }

      if (hashed.size > 0) {
        const verifiedBinary = hashed.size - exportedCount;
        setFiles(prev =>
          prev.map(f => {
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
          })
        );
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

  // Serialize Vault writes so concurrent mutations cannot overwrite one another
  // using stale React state snapshots.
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
      const nextRevision=await saveAppStateIfRevision('vault',nextVaultFiles,vaultRevisionRef.current);vaultRevisionRef.current=nextRevision;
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

  const handleUpdateVaultFile = async (
    updatedFile: VaultFile,
    options?: { skipToast?: boolean; verifyV2ReadBack?: boolean }
  ): Promise<void> => {
    let previousFile: VaultFile | undefined;
    if (options?.verifyV2ReadBack) {
      const operation = vaultMutationQueueRef.current.then(async () => {
        if (!vaultHydrated) {
          throw new Error(vaultHydrationFailed
            ? 'Saved Vault notes could not be loaded. Reload the app before changing Vault data.'
            : 'Vault is still loading saved notes. Please wait a moment and try again.');
        }
        const result = await commitVaultUpdateWithReadback({
          currentList: vaultFilesRef.current,
          updatedFile,
          saveList: nextList =>
            saveAppStateIfRevision('vault', nextList, vaultRevisionRef.current),
          readBack: async id => {
            const stored = await loadAppStateWithRevision<VaultFile[]>('vault');
            return stored.value?.find(file => file.id === id) ?? null;
          },
          onRevisionSaved: nextRevision => {
            vaultRevisionRef.current = nextRevision;
          },
          setVaultState: nextList => {
            vaultFilesRef.current = nextList;
            setVaultFiles(nextList);
          },
        });
        previousFile = result.previousFile;
      });
      vaultMutationQueueRef.current = operation.catch(() => undefined);
      await operation;
    } else {
      await commitVaultFiles(current => {
        previousFile = current.find(file => file.id === updatedFile.id);
        if (!previousFile) {
          throw new Error('Vault note no longer exists. Reload the Vault and try again.');
        }
        return current.map(file => file.id === updatedFile.id ? updatedFile : file);
      });
    }
    if (!options?.skipToast) {
      showDriveToast(getVaultUpdateToastMessage(previousFile, updatedFile));
    }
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
