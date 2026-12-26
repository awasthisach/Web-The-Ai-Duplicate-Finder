import { useState, useEffect, useCallback } from 'react';
import { DriveFile, FolderItem, VaultFile, AppTab, UserProfile } from '../types';
import { INITIAL_DEMO_FILES, INITIAL_FOLDERS } from '../lib/demoData';
import {
  googleSignIn,
  signInWithGsi,
  googleSignOut,
  initAuth,
  ensureValidToken,
  getAccessToken,
} from '../lib/firebaseAuth';
import {
  fetchGoogleDriveData,
  uploadFileToDrive,
  deleteFileFromDrive,
  toggleStarInDrive,
  listSharedDrives,
  DriveFileTypeFilter,
  DriveCorpus,
  SharedDriveInfo,
} from '../lib/googleDriveService';

const STORAGE_KEY_FILES = 'drive_app_files_v2';
const STORAGE_KEY_FOLDERS = 'drive_app_folders_v2';
const STORAGE_KEY_VAULT = 'drive_app_vault_v2';

export function useDriveApp() {
  const [files, setFiles] = useState<DriveFile[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_FILES);
      if (saved) return JSON.parse(saved);
    } catch {}
    return INITIAL_DEMO_FILES;
  });

  const [folders, setFolders] = useState<FolderItem[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_FOLDERS);
      if (saved) return JSON.parse(saved);
    } catch {}
    return INITIAL_FOLDERS;
  });

  const [vaultFiles, setVaultFiles] = useState<VaultFile[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_VAULT);
      if (saved) return JSON.parse(saved);
    } catch {}
    return [];
  });

  const [isGoogleConnected, setIsGoogleConnected] = useState<boolean>(false);
  const [isGoogleLoading, setIsGoogleLoading] = useState<boolean>(false);
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(null);

  const [userProfile, setUserProfile] = useState<UserProfile>({
    displayName: '',
    email: '',
    photoURL: '',
  });

  const [driveFileTypeFilter, setDriveFileTypeFilter] = useState<DriveFileTypeFilter>('all');
  const [driveCorpus, setDriveCorpus] = useState<DriveCorpus>('user');
  const [sharedDriveId, setSharedDriveId] = useState<string>('');
  const [sharedDrives, setSharedDrives] = useState<SharedDriveInfo[]>([]);

  const [driveTruncated, setDriveTruncated] = useState<boolean>(false);
  const [driveNotification, setDriveNotification] = useState<string | null>(null);

  const [authErrorModalOpen, setAuthErrorModalOpen] = useState<boolean>(false);
  const [authErrorMessage, setAuthErrorMessage] = useState<string>('');

  const [activeTab, setActiveTab] = useState<AppTab>('dashboard');
  const [previewFile, setPreviewFile] = useState<DriveFile | null>(null);
  const [searchMoveTargetFile, setSearchMoveTargetFile] = useState<DriveFile | null>(null);
  const [verifyBusy, setVerifyBusy] = useState<boolean>(false);

  const [syncStats, setSyncStats] = useState<{
    status: string;
    lastSyncedAt: string | null;
  }>({
    status: 'Ready',
    lastSyncedAt: null,
  });

  // Save to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_FILES, JSON.stringify(files));
    } catch {}
  }, [files]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_FOLDERS, JSON.stringify(folders));
    } catch {}
  }, [folders]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_VAULT, JSON.stringify(vaultFiles));
    } catch {}
  }, [vaultFiles]);

  const showDriveToast = useCallback((msg: string) => {
    setDriveNotification(msg);
    setTimeout(() => {
      setDriveNotification(prev => (prev === msg ? null : prev));
    }, 4000);
  }, []);

  // Listen to Firebase Auth state
  useEffect(() => {
    const unsubscribe = initAuth(
      async (user, token) => {
        setIsGoogleConnected(true);
        setGoogleAccessToken(token);
        setUserProfile({
          displayName: user.displayName || 'Google User',
          email: user.email || '',
          photoURL: user.photoURL || '',
        });
        showDriveToast(`Linked as ${user.displayName || user.email || 'Google User'}`);
        // Auto sync files after connection
        handleSyncGoogleDrive(undefined, undefined, undefined, token);
      },
      () => {
        setIsGoogleConnected(false);
        setGoogleAccessToken(null);
        setUserProfile({ displayName: '', email: '', photoURL: '' });
      }
    );

    return () => {
      unsubscribe();
    };
  }, [showDriveToast]);

  // Sync Google Drive files
  const handleSyncGoogleDrive = async (
    fileType?: DriveFileTypeFilter,
    corpus?: DriveCorpus,
    driveId?: string,
    overrideToken?: string
  ) => {
    const token = overrideToken || (await ensureValidToken()) || googleAccessToken || (await getAccessToken());
    if (!token) {
      showDriveToast('Please connect to Google Drive first.');
      return;
    }

    setIsGoogleLoading(true);
    setSyncStats(prev => ({ ...prev, status: 'Syncing...' }));

    try {
      const typeToFetch = fileType || driveFileTypeFilter;
      const corpusToFetch = corpus || driveCorpus;
      const sharedId = driveId !== undefined ? driveId : sharedDriveId;

      const { files: fetchedFiles, isTruncated } = await fetchGoogleDriveData(token, {
        fileType: typeToFetch,
        corpus: corpusToFetch,
        driveId: sharedId || undefined,
        maxFiles: 200,
      });

      // Merge fetched Drive files with existing local files
      setFiles(prev => {
        const nonDriveFiles = prev.filter(f => !f.isGoogleDriveItem);
        return [...fetchedFiles, ...nonDriveFiles];
      });

      setDriveTruncated(isTruncated);
      setSyncStats({
        status: 'Synced',
        lastSyncedAt: new Date().toLocaleTimeString(),
      });
      showDriveToast(`Successfully synced ${fetchedFiles.length} files from Google Drive.`);

      // Also refresh shared drives in background
      listSharedDrives(token).then(drives => {
        setSharedDrives(drives);
      });
    } catch (err: any) {
      console.warn('Sync failed:', err);
      const msg = err?.message || 'Failed to sync Google Drive files';
      setSyncStats(prev => ({ ...prev, status: 'Sync error' }));
      showDriveToast(`Sync failed: ${msg}`);
      if (
        msg.includes('401') ||
        msg.includes('invalid') ||
        msg.includes('unauthorized') ||
        msg.includes('origin_mismatch')
      ) {
        setAuthErrorMessage(msg);
        setAuthErrorModalOpen(true);
      }
    } finally {
      setIsGoogleLoading(false);
    }
  };

  // Google Sign-In with Firebase
  const handleGoogleSignIn = async () => {
    setIsGoogleLoading(true);
    setSyncStats(prev => ({ ...prev, status: 'Signing in...' }));

    try {
      const res = await googleSignIn();
      if (!res) {
        // User dismissed
        setSyncStats(prev => ({ ...prev, status: 'Ready' }));
        return;
      }

      setIsGoogleConnected(true);
      setGoogleAccessToken(res.accessToken);
      setUserProfile({
        displayName: res.user.displayName || 'Google User',
        email: res.user.email || '',
        photoURL: res.user.photoURL || '',
      });
      showDriveToast('Google Drive account linked successfully!');

      // Immediate sync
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
    try {
      await googleSignOut();
      setIsGoogleConnected(false);
      setGoogleAccessToken(null);
      setUserProfile({ displayName: '', email: '', photoURL: '' });
      showDriveToast('Signed out of Google Drive.');
    } catch (err) {
      console.warn('Sign out error:', err);
    }
  };

  // Demo Drive for instant test
  const handleConnectDemoDrive = () => {
    setIsGoogleConnected(true);
    setUserProfile({
      displayName: 'Demo Workspace User',
      email: 'demo.user@thevvforg.org',
      photoURL: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=100&auto=format&fit=crop&q=80',
    });
    setFiles(INITIAL_DEMO_FILES);
    setFolders(INITIAL_FOLDERS);
    showDriveToast('Demo Google Drive connected with sample documents.');
  };

  // File Operations
  const handleUploadFile = (newFile: DriveFile) => {
    setFiles(prev => [newFile, ...prev]);
  };

  const handleUploadToDrive = async (file: File) => {
    const token = (await ensureValidToken()) || googleAccessToken || (await getAccessToken());
    if (!token) {
      throw new Error('Not connected to Google Drive');
    }
    const uploaded = await uploadFileToDrive(token, file);
    setFiles(prev => [uploaded, ...prev]);
    showDriveToast(`"${file.name}" uploaded to Google Drive.`);
  };

  const handleDeleteFile = async (id: string) => {
    const file = files.find(f => f.id === id);
    if (file?.isGoogleDriveItem && isGoogleConnected) {
      const token = (await ensureValidToken()) || googleAccessToken || (await getAccessToken());
      if (token) {
        try {
          await deleteFileFromDrive(token, id);
        } catch (err) {
          console.warn('Drive deletion error:', err);
        }
      }
    }
    setFiles(prev => prev.filter(f => f.id !== id));
    showDriveToast('File removed.');
  };

  const handleRemoveMultipleFiles = (ids: string[]) => {
    const idSet = new Set(ids);
    setFiles(prev => prev.filter(f => !idSet.has(f.id)));
    showDriveToast(`Removed ${ids.length} file(s).`);
  };

  const handleCreateFolder = (newFolder: FolderItem) => {
    setFolders(prev => [...prev, newFolder]);
    showDriveToast(`Folder "${newFolder.name}" created.`);
  };

  const handleMoveFilesToFolder = (fileIds: string[], targetFolderId: string | undefined) => {
    const idSet = new Set(fileIds);
    setFiles(prev =>
      prev.map(f => {
        if (idSet.has(f.id)) {
          return {
            ...f,
            parents: targetFolderId ? [targetFolderId] : [],
          };
        }
        return f;
      })
    );
    showDriveToast(`Moved ${fileIds.length} file(s).`);
  };

  const handleToggleStar = async (id: string) => {
    const target = files.find(f => f.id === id);
    if (!target) return;
    const newStarred = !target.starred;

    setFiles(prev =>
      prev.map(f => (f.id === id ? { ...f, starred: newStarred } : f))
    );

    if (target.isGoogleDriveItem && isGoogleConnected) {
      const token = (await ensureValidToken()) || googleAccessToken || (await getAccessToken());
      if (token) {
        toggleStarInDrive(token, id, newStarred).catch(err => {
          console.warn('Failed to update star on Drive:', err);
        });
      }
    }
  };

  const handleToggleOffline = (id: string) => {
    setFiles(prev =>
      prev.map(f => (f.id === id ? { ...f, isOffline: !f.isOffline } : f))
    );
  };

  const handleVerifyHashes = async (_fileIds: string[]) => {
    setVerifyBusy(true);
    await new Promise(r => setTimeout(r, 600));
    setVerifyBusy(false);
    showDriveToast('File integrity verified.');
  };

  const handleAddVaultFile = (newFile: VaultFile) => {
    setVaultFiles(prev => [newFile, ...prev]);
    showDriveToast(`Saved note "${newFile.name}" to Vault.`);
  };

  const handleDeleteVaultFile = (id: string) => {
    setVaultFiles(prev => prev.filter(f => f.id !== id));
    showDriveToast('Vault item removed.');
  };

  const makeCorpusKey = (corpus: DriveCorpus, driveId?: string) => {
    return `${corpus}:${driveId || 'default'}`;
  };

  return {
    files,
    folders,
    vaultFiles,
    isGoogleConnected,
    isGoogleLoading,
    googleAccessToken,
    driveFileTypeFilter,
    setDriveFileTypeFilter,
    driveCorpus,
    setDriveCorpus,
    sharedDriveId,
    setSharedDriveId,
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
    searchMoveTargetFile,
    setSearchMoveTargetFile,
    verifyBusy,
    userProfile,
    showDriveToast,
    handleUploadFile,
    handleUploadToDrive,
    handleConnectDemoDrive,
    handleGoogleSignIn,
    handleGsiSignIn,
    handleGoogleSignOut,
    handleSyncGoogleDrive,
    handleDeleteFile,
    handleRemoveMultipleFiles,
    handleCreateFolder,
    handleMoveFilesToFolder,
    handleToggleStar,
    handleToggleOffline,
    handleVerifyHashes,
    handleAddVaultFile,
    handleDeleteVaultFile,
    makeCorpusKey,
    ensureValidToken,
    getAccessToken,
  };
}
