import { DriveFile, FileCategory, FolderItem, MoveLogEntry } from '../types';
import {
  addMoveLogEntries,
  getLastMoveBatch,
  removeMoveLogEntries,
  updateMoveLogEntry,
} from './appDb';
import { fetchWithBackoff } from './rateLimit';

export type DriveFileTypeFilter =
  | 'all'
  | 'documents'
  | 'pdfs'
  | 'images'
  | 'videos'
  | 'spreadsheets';

export type DriveCorpus = 'user' | 'allDrives' | 'drive';

export interface SharedDriveInfo {
  id: string;
  name: string;
}

export interface FetchDriveOptions {
  fileType?: DriveFileTypeFilter;
  corpus?: DriveCorpus;
  driveId?: string;
  maxFiles?: number;
  pageSize?: number;
  onProgress?: (loadedCount: number) => void;
  signal?: AbortSignal;
}

export function mapMimeTypeToCategory(mimeType: string, filename: string = ''): FileCategory {
  const lower = mimeType.toLowerCase();
  const lowerName = filename.toLowerCase();

  if (lower.includes('pdf') || lowerName.endsWith('.pdf')) {
    return 'pdf';
  }

  if (
    lower.includes('spreadsheet') ||
    lower.includes('excel') ||
    lower.includes('sheet') ||
    lower.includes('csv') ||
    lowerName.endsWith('.xlsx') ||
    lowerName.endsWith('.xls') ||
    lowerName.endsWith('.csv')
  ) {
    return 'spreadsheet';
  }

  if (
    lower.includes('presentation') ||
    lower.includes('powerpoint') ||
    lower.includes('slides') ||
    lowerName.endsWith('.pptx') ||
    lowerName.endsWith('.ppt')
  ) {
    return 'presentation';
  }

  if (
    lower.includes('document') ||
    lower.includes('word') ||
    lower === 'text/plain' ||
    lower === 'text/markdown' ||
    lower === 'text/rtf' ||
    lowerName.endsWith('.doc') ||
    lowerName.endsWith('.docx') ||
    lowerName.endsWith('.txt') ||
    lowerName.endsWith('.md')
  ) {
    return 'document';
  }

  if (
    lower.includes('json') ||
    lower.includes('javascript') ||
    lower.includes('typescript') ||
    lower.includes('python') ||
    lower.includes('html') ||
    lower === 'text/xml' ||
    lower === 'application/xml' ||
    /\.(js|jsx|ts|tsx|py|html|css|json|xml|yaml|yml|sh|rs|go|c|cpp|h)$/.test(lowerName)
  ) {
    return 'code';
  }

  if (
    lower.startsWith('image/') ||
    /\.(jpg|jpeg|png|gif|webp|svg|bmp|ico)$/.test(lowerName)
  ) {
    return 'image';
  }

  if (
    lower.startsWith('video/') ||
    /\.(mp4|mkv|mov|avi|webm|flv)$/.test(lowerName)
  ) {
    return 'video';
  }

  if (
    lower.startsWith('audio/') ||
    /\.(mp3|wav|ogg|m4a|aac|flac)$/.test(lowerName)
  ) {
    return 'audio';
  }

  if (
    lower.includes('zip') ||
    lower.includes('compressed') ||
    lower.includes('tar') ||
    lower.includes('gzip') ||
    /\.(zip|tar|gz|7z|rar)$/.test(lowerName)
  ) {
    return 'archive';
  }

  return 'other';
}

function buildQuery(fileType: DriveFileTypeFilter = 'all'): string {
  const parts = ['trashed = false'];

  switch (fileType) {
    case 'documents':
      parts.push(
        "(mimeType = 'application/vnd.google-apps.document' or mimeType contains 'word' or mimeType contains 'text/' or mimeType contains 'opendocument.text')"
      );
      break;
    case 'pdfs':
      parts.push("mimeType = 'application/pdf'");
      break;
    case 'images':
      parts.push("(mimeType contains 'image/' or mimeType = 'application/vnd.google-apps.photo')");
      break;
    case 'videos':
      parts.push("mimeType contains 'video/'");
      break;
    case 'spreadsheets':
      parts.push(
        "(mimeType = 'application/vnd.google-apps.spreadsheet' or mimeType contains 'excel' or mimeType contains 'sheet' or mimeType contains 'csv')"
      );
      break;
    default:
      break;
  }

  return parts.join(' and ');
}

function applyCorpusParams(params: URLSearchParams, corpus: DriveCorpus, driveId?: string): void {
  if (corpus === 'allDrives') {
    params.set('corpora', 'allDrives');
    params.set('includeItemsFromAllDrives', 'true');
  } else if (corpus === 'drive' && driveId) {
    params.set('corpora', 'drive');
    params.set('driveId', driveId);
    params.set('includeItemsFromAllDrives', 'true');
  } else {
    params.set('corpora', 'user');
    params.set('includeItemsFromAllDrives', 'true');
  }
}

/**
 * Service to fetch file metadata (including real md5Checksum) from Google Drive.
 */
export async function fetchGoogleDriveData(
  accessToken: string,
  options: FetchDriveOptions = {}
): Promise<{ files: DriveFile[]; isTruncated: boolean }> {
  if (!accessToken) {
    throw new Error('Valid Google Drive access token is required');
  }

  const {
    fileType = 'all',
    corpus = 'user',
    driveId,
    maxFiles = 5000,
    pageSize = 100,
    onProgress,
    signal,
  } = options;

  const files: DriveFile[] = [];
  let pageToken: string | undefined = undefined;
  let isTruncated = false;

  const fields =
    'nextPageToken, files(id, name, mimeType, size, md5Checksum, modifiedTime, createdTime, webViewLink, thumbnailLink, iconLink, description, parents, trashed, shared, starred, ownedByMe, imageMediaMetadata(width,height,time), shortcutDetails(targetId,targetMimeType), owners(displayName, emailAddress, photoLink))';

  do {
    const params = new URLSearchParams();
    params.set('pageSize', String(Math.min(pageSize, 100)));
    params.set('fields', fields);
    params.set('supportsAllDrives', 'true');
    params.set('q', buildQuery(fileType));
    applyCorpusParams(params, corpus, driveId);

    if (pageToken) {
      params.set('pageToken', pageToken);
    }

    const url = 'https://www.googleapis.com/drive/v3/files?' + params.toString();

    const response = await fetchWithBackoff(
      url,
      {
        headers: {
          Authorization: 'Bearer ' + accessToken,
          Accept: 'application/json',
        },
        signal,
      },
      { maxRetries: 3, label: 'fetchGoogleDriveData' }
    );

    if (!response.ok) {
      const errJson = await response.json().catch(() => ({}));
      const msg =
        errJson?.error?.message ||
        `Google Drive API error (${response.status}): ${response.statusText}`;
      const apiErr = new Error(msg) as Error & { status?: number };
      apiErr.status = response.status;
      throw apiErr;
    }

    const data = await response.json();
    const rawFiles: any[] = data.files || [];

    for (let idx = 0; idx < rawFiles.length; idx++) {
      const item = rawFiles[idx];
      if (item.mimeType === 'application/vnd.google-apps.folder') continue;

      const isShortcut = item.mimeType === 'application/vnd.google-apps.shortcut';
      const effectiveMime = isShortcut
        ? item.shortcutDetails?.targetMimeType || item.mimeType
        : item.mimeType || 'application/octet-stream';
      const cat = mapMimeTypeToCategory(effectiveMime, item.name || '');
      const parsedSize = item.size ? parseInt(item.size, 10) : 0;
      const md5 = typeof item.md5Checksum === 'string' && item.md5Checksum ? item.md5Checksum : undefined;
      const imgMeta = item.imageMediaMetadata;
      const imageMediaMetadata =
        imgMeta && (typeof imgMeta.width === 'number' || typeof imgMeta.height === 'number' || typeof imgMeta.time === 'string')
          ? {
              ...(typeof imgMeta.width === 'number' ? { width: imgMeta.width } : {}),
              ...(typeof imgMeta.height === 'number' ? { height: imgMeta.height } : {}),
              ...(typeof imgMeta.time === 'string' ? { time: imgMeta.time } : {}),
            }
          : undefined;

      const driveFile: DriveFile = {
        id: item.id,
        name: item.name || 'Untitled',
        mimeType: item.mimeType || 'application/octet-stream',
        size: isNaN(parsedSize) ? 0 : parsedSize,
        modifiedTime: item.modifiedTime || new Date().toISOString(),
        createdTime: item.createdTime || item.modifiedTime || new Date().toISOString(),
        category: cat,
        isOffline: false,
        isEncrypted: false,
        md5Checksum: md5,
        contentHash: md5 ? `md5:${md5}` : '',
        tags: [cat, 'drive', ...(item.shared ? ['shared'] : []), ...(isShortcut ? ['shortcut'] : [])],
        semanticSummary:
          item.description ||
          `Google Drive ${isShortcut ? 'shortcut' : 'file'}: ${item.name} (${cat}). Modified: ${item.modifiedTime ? new Date(item.modifiedTime).toLocaleDateString() : 'N/A'}`,
        starred: Boolean(item.starred),
        ownedByMe: typeof item.ownedByMe === 'boolean' ? item.ownedByMe : undefined,
        ...(imageMediaMetadata ? { imageMediaMetadata } : {}),
        webViewLink: item.webViewLink,
        thumbnailLink: item.thumbnailLink,
        iconLink: item.iconLink,
        sharedWithMe: Boolean(item.shared),
        isGoogleDriveItem: true,
        parents: item.parents || [],
        description: item.description,
        owners: item.owners || [],
      };

      files.push(driveFile);

      if (files.length >= maxFiles) {
        const hasMoreInPage = rawFiles
          .slice(idx + 1)
          .some(rem => rem.mimeType !== 'application/vnd.google-apps.folder');
        isTruncated = Boolean(data.nextPageToken || hasMoreInPage);
        break;
      }
    }

    if (onProgress) {
      onProgress(files.length);
    }

    pageToken = files.length >= maxFiles ? undefined : data.nextPageToken;
  } while (pageToken);

  return { files, isTruncated };
}

/**
 * Fetch folders from Google Drive matching the active corpus/shared drive.
 */
export async function fetchGoogleDriveFolders(
  accessToken: string,
  options: { corpus?: DriveCorpus; driveId?: string; maxFolders?: number; signal?: AbortSignal } = {}
): Promise<FolderItem[]> {
  if (!accessToken) return [];

  const { corpus = 'user', driveId, maxFolders = 500, signal } = options;
  const folders: FolderItem[] = [];
  let pageToken: string | undefined = undefined;

  do {
    const params = new URLSearchParams();
    params.set('pageSize', '100');
    params.set('fields', 'nextPageToken, files(id, name, parents)');
    params.set('supportsAllDrives', 'true');
    params.set('q', "mimeType = 'application/vnd.google-apps.folder' and trashed = false");
    params.set('orderBy', 'name');
    applyCorpusParams(params, corpus, driveId);
    if (pageToken) params.set('pageToken', pageToken);

    const url = 'https://www.googleapis.com/drive/v3/files?' + params.toString();
    const res = await fetchWithBackoff(
      url,
      {
        headers: {
          Authorization: 'Bearer ' + accessToken,
          Accept: 'application/json',
        },
        signal,
      },
      { maxRetries: 2, label: 'fetchGoogleDriveFolders' }
    );

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      const apiErr = new Error(
        errJson?.error?.message || `Failed to load folders (${res.status}): ${res.statusText}`
      ) as Error & { status?: number };
      apiErr.status = res.status;
      throw apiErr;
    }

    const data = await res.json();
    for (const item of data.files || []) {
      folders.push({
        id: item.id,
        name: item.name || 'Untitled Folder',
        parentId: item.parents?.[0],
        isGoogleDriveFolder: true,
      });
      if (folders.length >= maxFolders) break;
    }

    pageToken = folders.length >= maxFolders ? undefined : data.nextPageToken;
  } while (pageToken);

  return folders;
}

/**
 * Retrieve the real Drive file ID for "My Drive" root folder.
 */
export async function getMyDriveRootId(accessToken: string): Promise<string> {
  const res = await fetchWithBackoff(
    'https://www.googleapis.com/drive/v3/files/root?fields=id',
    {
      headers: {
        Authorization: 'Bearer ' + accessToken,
        Accept: 'application/json',
      },
    },
    { maxRetries: 2, label: 'getMyDriveRootId' }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Failed to resolve root folder (${res.status})`);
  }
  const data = await res.json();
  if (!data?.id) {
    throw new Error('Google Drive did not return a root folder ID.');
  }
  return data.id;
}

/**
 * Create a real folder on Google Drive (My Drive or Shared Drive).
 */
export async function createGoogleDriveFolder(
  accessToken: string,
  name: string,
  parentId?: string
): Promise<FolderItem> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Folder name cannot be empty.');
  }

  const body: Record<string, any> = {
    name: trimmed,
    mimeType: 'application/vnd.google-apps.folder',
  };
  if (parentId) {
    body.parents = [parentId];
  }

  const res = await fetchWithBackoff(
    'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,parents',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    { maxRetries: 2, label: 'createGoogleDriveFolder' }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Folder creation failed (${res.status}): ${res.statusText}`);
  }

  const item = await res.json();
  return {
    id: item.id,
    name: item.name || trimmed,
    parentId: item.parents?.[0],
    isGoogleDriveFolder: true,
  };
}

/**
 * Move a file on Google Drive using addParents / removeParents.
 * Returns the authoritative parents list returned by Drive.
 */
export async function moveDriveFileToFolder(
  accessToken: string,
  fileId: string,
  newParentId: string,
  oldParents: string[] = []
): Promise<{ id: string; parents: string[] }> {
  const safeId = encodeURIComponent(fileId);
  const toRemove = oldParents.filter(pid => pid && pid !== newParentId);

  const params = new URLSearchParams();
  params.set('addParents', newParentId);
  if (toRemove.length > 0) {
    params.set('removeParents', toRemove.join(','));
  }
  params.set('supportsAllDrives', 'true');
  params.set('fields', 'id,parents');

  const res = await fetchWithBackoff(
    `https://www.googleapis.com/drive/v3/files/${safeId}?${params.toString()}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    },
    { maxRetries: 2, label: 'moveDriveFileToFolder' }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const rawMsg: string = err?.error?.message || `Move failed (${res.status}): ${res.statusText}`;
    const reason: string = err?.error?.errors?.[0]?.reason || '';
    const message =
      reason === 'cannotMoveItemOutOfSharedDrive' ||
      rawMsg.toLowerCase().includes('shared drive') ||
      rawMsg.toLowerCase().includes('team drive')
        ? 'Cannot move this file out of its Shared Drive into another drive or My Drive Root. Select a folder inside the same Shared Drive.'
        : rawMsg;
    const moveErr = new Error(message) as Error & { status?: number };
    moveErr.status = res.status;
    throw moveErr;
  }

  const data = await res.json();
  return {
    id: data.id || fileId,
    parents: Array.isArray(data.parents) ? data.parents : [newParentId],
  };
}

export interface MoveWithLogOptions {
  batchId: string;
  fileId: string;
  fileName: string;
  newParentId: string;
  oldParents?: string[];
  expectedModifiedTime?: string;
  timestamp?: string;
}

export interface MoveWithLogResult {
  id: string;
  parents: string[];
  logEntry: MoveLogEntry;
  logWarning?: string;
}

export interface MoveBatchWithLogResult {
  busy?: boolean;
  locksUnavailable?: boolean;
  moved: MoveWithLogResult[];
  failed: Array<{ fileId: string; fileName: string; error: Error & { status?: number; walBlocked?: boolean; pendingRetained?: boolean; conflict?: boolean } }>;
  walBlockedCount: number;
  pendingRetainedCount: number;
  conflictCount: number;
  logWarningCount: number;
  authExpiredError: (Error & { status?: number }) | null;
}

function isDefiniteRejectedMoveError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
}

function isAuthErrorObject(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 401) return true;
  const msg = String((err as { message?: unknown } | null)?.message || '').toLowerCase();
  return (
    msg.includes('401') ||
    msg.includes('invalid authentication credentials') ||
    msg.includes('expected oauth 2 access token') ||
    msg.includes('unauthenticated') ||
    msg.includes('unauthorized') ||
    msg.includes('session expired') ||
    msg.includes('sign in expired')
  );
}

/**
 * Internal unlocked core — callers MUST hold `runWithUndoLock`.
 * Sequence:
 * 1. Fetch live Drive metadata (`parents`, `modifiedTime`). Fails closed on GET error.
 * 2. Validate expected snapshot (`oldParents` and/or `expectedModifiedTime` when supplied).
 * 3. Persist `pending` WAL record with authoritative live `fromParents` BEFORE PATCH.
 * 4. PATCH Drive. Remove `pending` only on definite 4xx (excluding 408 timeout).
 * 5. Promote WAL record to `committed` with authoritative `actualParents`.
 */
async function moveDriveFileWithLogInternal(
  accessToken: string,
  opts: MoveWithLogOptions
): Promise<MoveWithLogResult> {
  const timestamp = opts.timestamp || new Date().toISOString();

  // 1. Live metadata check BEFORE writing WAL or mutating Drive (prevents TOCTOU drift)
  const liveMeta = await getDriveFileMetadata(accessToken, opts.fileId);
  const liveParents = liveMeta.parents;

  // 2. Validate expected snapshot if caller provided one
  if (opts.oldParents !== undefined) {
    const expectedParents = normalizeParents(opts.oldParents);
    if (!parentSetsEqual(liveParents, expectedParents)) {
      const conflictErr = new Error(
        `File "${opts.fileName}" was moved externally on Google Drive. Sync before moving again.`
      ) as Error & { conflict?: boolean };
      conflictErr.conflict = true;
      throw conflictErr;
    }
  }
  if (
    opts.expectedModifiedTime !== undefined &&
    liveMeta.modifiedTime &&
    liveMeta.modifiedTime !== opts.expectedModifiedTime
  ) {
    const conflictErr = new Error(
      `File "${opts.fileName}" changed on Google Drive since last sync. Sync before moving again.`
    ) as Error & { conflict?: boolean };
    conflictErr.conflict = true;
    throw conflictErr;
  }

  // 3. Fail-closed WAL pending write using live authoritative parents
  let pending: MoveLogEntry;
  try {
    [pending] = await addMoveLogEntries([
      {
        batchId: opts.batchId,
        fileId: opts.fileId,
        fileName: opts.fileName,
        fromParents: liveParents,
        toParentId: opts.newParentId,
        status: 'pending',
        timestamp,
        isGoogleDriveItem: true,
      },
    ]);
  } catch (walErr: any) {
    const blockedErr = new Error(
      `Move blocked before contacting Google Drive (local Undo log write failed): ${walErr?.message || 'Storage error'}`
    ) as Error & { walBlocked?: boolean };
    blockedErr.walBlocked = true;
    throw blockedErr;
  }

  // 4. PATCH Drive
  let moved: { id: string; parents: string[] };
  try {
    moved = await moveDriveFileToFolder(
      accessToken,
      opts.fileId,
      opts.newParentId,
      liveParents
    );
  } catch (err) {
    if (isDefiniteRejectedMoveError(err) && typeof pending?.id === 'number') {
      await removeMoveLogEntries([pending.id]).catch(() => {
        // Pending entry stays for live-parent reconciliation on Undo if cleanup also fails
      });
    } else if (!isDefiniteRejectedMoveError(err)) {
      const wrapped = (err instanceof Error ? err : new Error(String(err))) as Error & {
        pendingRetained?: boolean;
      };
      wrapped.pendingRetained = true;
      throw wrapped;
    }
    throw err;
  }

  // 5. Commit WAL record only after PATCH succeeds
  const committed: MoveLogEntry = {
    ...pending,
    actualParents: normalizeParents(moved.parents),
    status: 'committed',
  };

  let logWarning: string | undefined;
  try {
    await updateMoveLogEntry(committed);
  } catch (err: any) {
    logWarning =
      err?.message ||
      'File moved on Drive, but updating the local Undo log failed. The pending entry was kept for safe reconciliation.';
  }

  return {
    id: moved.id,
    parents: moved.parents,
    logEntry: logWarning ? pending : committed,
    ...(logWarning ? { logWarning } : {}),
  };
}

/**
 * Write-ahead logged Drive Move serialized under the shared Move/Undo lock.
 */
export async function moveDriveFileWithLog(
  accessToken: string,
  opts: MoveWithLogOptions
): Promise<MoveWithLogResult> {
  return runWithUndoLock(
    () => moveDriveFileWithLogInternal(accessToken, opts),
    reason => {
      const locksUnavailable = reason === 'locks_unavailable';
      const busyErr = new Error(
        locksUnavailable
          ? 'Move blocked: this browser does not support Web Locks (navigator.locks) for safe cross-tab locking. Update your browser and try again.'
          : 'Another tab or action is already running Move or Undo. Please wait and try again.'
      ) as Error & { busy?: boolean; locksUnavailable?: boolean };
      busyErr.busy = true;
      if (locksUnavailable) busyErr.locksUnavailable = true;
      throw busyErr;
    }
  );
}

/**
 * Moves a batch of Drive files atomically with respect to the shared Move/Undo lock
 * so Undo or another Move cannot interleave mid-batch.
 */
export async function moveDriveFilesWithLog(
  accessToken: string,
  items: MoveWithLogOptions[]
): Promise<MoveBatchWithLogResult> {
  const emptyResult = (busy = false, locksUnavailable = false): MoveBatchWithLogResult => ({
    ...(busy ? { busy: true } : {}),
    ...(locksUnavailable ? { locksUnavailable: true } : {}),
    moved: [],
    failed: [],
    walBlockedCount: 0,
    pendingRetainedCount: 0,
    conflictCount: 0,
    logWarningCount: 0,
    authExpiredError: null,
  });

  if (items.length === 0) return emptyResult(false, false);

  return runWithUndoLock(
    async () => {
      const outcome = emptyResult(false, false);
      for (const item of items) {
        try {
          const res = await moveDriveFileWithLogInternal(accessToken, item);
          outcome.moved.push(res);
          if (res.logWarning) {
            outcome.logWarningCount++;
          }
        } catch (rawErr: any) {
          const err = (rawErr instanceof Error ? rawErr : new Error(String(rawErr))) as Error & {
            status?: number;
            walBlocked?: boolean;
            pendingRetained?: boolean;
            conflict?: boolean;
          };
          outcome.failed.push({ fileId: item.fileId, fileName: item.fileName, error: err });
          if (isAuthErrorObject(err)) {
            outcome.authExpiredError = err;
            break;
          }
          if (err.walBlocked) {
            outcome.walBlockedCount++;
          } else if (err.conflict) {
            outcome.conflictCount++;
          } else if (err.pendingRetained) {
            outcome.pendingRetainedCount++;
          }
        }
      }
      return outcome;
    },
    reason => emptyResult(true, reason === 'locks_unavailable')
  );
}

export interface UndoMoveDrift {
  entry: MoveLogEntry;
  currentParents: string[];
  expectedParents: string[];
  reason: string;
}

export interface UndoMoveResult {
  undone: MoveLogEntry[];
  alreadyRestored: MoveLogEntry[];
  drifted: UndoMoveDrift[];
  cleanupFailed: Array<{ entry: MoveLogEntry; error: string }>;
  failed: Array<{ entry: MoveLogEntry; error: string; status?: number }>;
  updatedParents: Record<string, string[]>;
  skippedLocal: MoveLogEntry[];
  busy?: boolean;
  locksUnavailable?: boolean;
}

export type UndoLockBusyReason = 'busy' | 'locks_unavailable';

const UNDO_LOCK_NAME = 'drive-semantic-undo-move';
let undoInFlight = false;

export function isWebLocksSupported(): boolean {
  const locksApi =
    typeof navigator !== 'undefined' ? (navigator as any).locks : undefined;
  return Boolean(locksApi && typeof locksApi.request === 'function');
}

function normalizeParents(parents?: string[] | null): string[] {
  if (!Array.isArray(parents)) return [];
  return Array.from(new Set(parents.filter(pid => Boolean(pid)))).sort();
}

function parentSetsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function runWithUndoLock<T>(
  fn: () => Promise<T>,
  onBusy: (reason?: UndoLockBusyReason) => T
): Promise<T> {
  if (undoInFlight) {
    return onBusy('busy');
  }
  const locksApi =
    typeof navigator !== 'undefined' ? (navigator as any).locks : undefined;
  if (locksApi && typeof locksApi.request === 'function') {
    return locksApi.request(
      UNDO_LOCK_NAME,
      { ifAvailable: true },
      async (lock: unknown) => {
        if (!lock || undoInFlight) {
          return onBusy('busy');
        }
        undoInFlight = true;
        try {
          return await fn();
        } finally {
          undoInFlight = false;
        }
      }
    );
  }
  // Fail closed in browsers lacking Web Locks so cross-tab Move/Undo cannot race.
  if (typeof window !== 'undefined') {
    return onBusy('locks_unavailable');
  }
  undoInFlight = true;
  try {
    return await fn();
  } finally {
    undoInFlight = false;
  }
}

/**
 * Removes acknowledged drifted/stuck moveLog entries under the shared Undo lock
 * so older healthy batches are not permanently blocked. Does not touch Google Drive.
 */
export async function dismissMoveLogEntriesLocked(
  ids: number[]
): Promise<{ dismissed: number; busy?: boolean; locksUnavailable?: boolean }> {
  const validIds = ids.filter((id): id is number => typeof id === 'number');
  if (validIds.length === 0) return { dismissed: 0 };
  return runWithUndoLock(
    async () => {
      await removeMoveLogEntries(validIds);
      return { dismissed: validIds.length };
    },
    reason => ({
      dismissed: 0,
      busy: true,
      ...(reason === 'locks_unavailable' ? { locksUnavailable: true } : {}),
    })
  );
}

export interface DriveFileMetadata {
  id: string;
  parents: string[];
  modifiedTime?: string;
}

/**
 * Fetches a Drive file's authoritative current parents and modifiedTime (read-only GET with backoff).
 */
export async function getDriveFileMetadata(
  accessToken: string,
  fileId: string,
  signal?: AbortSignal
): Promise<DriveFileMetadata> {
  const safeId = encodeURIComponent(fileId);
  const res = await fetchWithBackoff(
    `https://www.googleapis.com/drive/v3/files/${safeId}?supportsAllDrives=true&fields=id,parents,modifiedTime`,
    {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        Accept: 'application/json',
      },
      signal,
    },
    { maxRetries: 2, label: 'getDriveFileMetadata' }
  );
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const apiErr = new Error(
      err?.error?.message || `Failed to inspect current file location (${res.status}): ${res.statusText}`
    ) as Error & { status?: number };
    apiErr.status = res.status;
    throw apiErr;
  }
  const data = await res.json().catch(() => ({}));
  return {
    id: typeof data?.id === 'string' && data.id ? data.id : fileId,
    parents: normalizeParents(data?.parents),
    modifiedTime: typeof data?.modifiedTime === 'string' && data.modifiedTime ? data.modifiedTime : undefined,
  };
}

/**
 * Fetches a Drive file's authoritative current parents (read-only GET with backoff).
 */
export async function getDriveFileParents(
  accessToken: string,
  fileId: string,
  signal?: AbortSignal
): Promise<string[]> {
  const meta = await getDriveFileMetadata(accessToken, fileId, signal);
  return meta.parents;
}

/**
 * Reverses the most recent batch recorded in IndexedDB `moveLog` (Move-only — no Delete).
 * - Guarded by Web Locks (`navigator.locks`) + in-process mutex against concurrent tabs.
 * - Always fetches live Drive `parents` before sending any PATCH.
 * - Detects external/manual moves (drift) and refuses to PATCH, keeping the log entry.
 * - Reconciles already-restored entries safely without re-sending PATCH.
 * - Separates IndexedDB cleanup failures from remote PATCH failures so callers never
 *   falsely report a completed remote Undo as failed.
 */
export async function undoLastMove(accessToken: string): Promise<UndoMoveResult> {
  const emptyResult = (busy = false, locksUnavailable = false): UndoMoveResult => ({
    undone: [],
    alreadyRestored: [],
    drifted: [],
    cleanupFailed: [],
    failed: [],
    updatedParents: {},
    skippedLocal: [],
    ...(busy ? { busy: true } : {}),
    ...(locksUnavailable ? { locksUnavailable: true } : {}),
  });

  return runWithUndoLock(
    async () => {
      const batch = await getLastMoveBatch();
      const result = emptyResult(false);

      if (batch.length === 0) {
        return result;
      }

      for (const entry of batch) {
        if (entry.isGoogleDriveItem === false) {
          result.skippedLocal.push(entry);
          continue;
        }

        if (!accessToken) {
          result.failed.push({
            entry,
            error: 'Not connected to Google Drive.',
          });
          continue;
        }

        const fromParents = normalizeParents(entry.fromParents);
        const expectedParents = normalizeParents(
          Array.isArray(entry.actualParents) && entry.actualParents.length > 0
            ? entry.actualParents
            : entry.toParentId
              ? [entry.toParentId]
              : []
        );

        let currentParents: string[];
        try {
          currentParents = await getDriveFileParents(accessToken, entry.fileId);
        } catch (err: any) {
          result.failed.push({
            entry,
            error: err?.message || 'Could not read current Drive parents before Undo.',
            ...(typeof err?.status === 'number' ? { status: err.status } : {}),
          });
          continue;
        }

        // Case A: File is already back at its original parents (e.g., crash recovery / prior cleanup failure)
        if (parentSetsEqual(currentParents, fromParents)) {
          result.updatedParents[entry.fileId] = currentParents;
          result.alreadyRestored.push(entry);
          if (typeof entry.id === 'number') {
            try {
              await removeMoveLogEntries([entry.id]);
            } catch (cleanupErr: any) {
              result.cleanupFailed.push({
                entry,
                error: cleanupErr?.message || 'File was already restored, but log cleanup failed.',
              });
            }
          }
          continue;
        }

        // Case B: External/manual move detected — refuse to PATCH and retain log entry
        if (!parentSetsEqual(currentParents, expectedParents)) {
          result.drifted.push({
            entry,
            currentParents,
            expectedParents,
            reason:
              entry.status === 'pending'
                ? 'Pending move record does not match current Drive parents; manual review required.'
                : 'File was moved outside this app after our Move; Undo blocked to avoid overwriting your change.',
          });
          continue;
        }

        // Case C: Live Drive parents match expected post-move state -> safe reverse PATCH
        const safeId = encodeURIComponent(entry.fileId);
        const toAdd = fromParents.filter(pid => !currentParents.includes(pid));
        const toRemove = currentParents.filter(pid => !fromParents.includes(pid));

        if (toAdd.length === 0 && toRemove.length === 0) {
          result.alreadyRestored.push(entry);
          if (typeof entry.id === 'number') {
            try {
              await removeMoveLogEntries([entry.id]);
            } catch (cleanupErr: any) {
              result.cleanupFailed.push({
                entry,
                error: cleanupErr?.message || 'Log cleanup failed after reconciliation.',
              });
            }
          }
          continue;
        }

        const params = new URLSearchParams();
        if (toAdd.length > 0) {
          params.set('addParents', toAdd.join(','));
        }
        if (toRemove.length > 0) {
          params.set('removeParents', toRemove.join(','));
        }
        params.set('supportsAllDrives', 'true');
        params.set('fields', 'id,parents');

        let nextParents: string[];
        try {
          const res = await fetchWithBackoff(
            `https://www.googleapis.com/drive/v3/files/${safeId}?${params.toString()}`,
            {
              method: 'PATCH',
              headers: {
                Authorization: 'Bearer ' + accessToken,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({}),
            },
            { maxRetries: 2, label: 'undoLastMove' }
          );

          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            const rawMsg: string =
              err?.error?.message || `Undo move failed (${res.status}): ${res.statusText}`;
            const patchErr = new Error(rawMsg) as Error & { status?: number };
            patchErr.status = res.status;
            throw patchErr;
          }

          const data = await res.json().catch(() => ({}));
          nextParents = Array.isArray(data.parents) ? normalizeParents(data.parents) : fromParents;
        } catch (err: any) {
          result.failed.push({
            entry,
            error: err?.message || 'Failed to undo move',
            ...(typeof err?.status === 'number' ? { status: err.status } : {}),
          });
          continue;
        }

        // Remote PATCH succeeded — keep log cleanup failure strictly isolated from PATCH failure
        result.updatedParents[entry.fileId] = nextParents;
        result.undone.push(entry);

        if (typeof entry.id === 'number') {
          try {
            await removeMoveLogEntries([entry.id]);
          } catch (cleanupErr: any) {
            result.cleanupFailed.push({
              entry,
              error:
                cleanupErr?.message ||
                'Move was undone on Google Drive, but local log cleanup failed.',
            });
            try {
              await updateMoveLogEntry({ ...entry, status: 'cleanup_pending' });
            } catch {
              // Best-effort mark; next Undo will still reconcile via live GET parents
            }
          }
        }
      }

      return result;
    },
    reason => emptyResult(true, reason === 'locks_unavailable')
  );
}

/**
 * List Shared Drives (Google Workspace)
 */
export async function listSharedDrives(
  accessToken: string,
  signal?: AbortSignal
): Promise<SharedDriveInfo[]> {
  if (!accessToken) return [];

  try {
    const drives: SharedDriveInfo[] = [];
    let pageToken: string | undefined;
    const seenPageTokens = new Set<string>();

    do {
      const params = new URLSearchParams({
        pageSize: '100',
        fields: 'nextPageToken,drives(id,name)',
      });
      if (pageToken) params.set('pageToken', pageToken);

      const response = await fetchWithBackoff(
        `https://www.googleapis.com/drive/v3/drives?${params.toString()}`,
        {
          headers: { Authorization: 'Bearer ' + accessToken },
          signal,
        },
        { maxRetries: 2, label: 'listSharedDrives' }
      );

      if (!response.ok) {
        const apiErr = new Error(
          `Shared Drive listing failed (${response.status}): ${response.statusText}`
        ) as Error & { status?: number };
        apiErr.status = response.status;
        throw apiErr;
      }

      const data = await response.json();
      drives.push(...(data.drives || []).map((drive: any) => ({
        id: drive.id,
        name: drive.name || 'Shared Drive',
      })));

      pageToken = typeof data.nextPageToken === 'string' && data.nextPageToken
        ? data.nextPageToken
        : undefined;
      if (pageToken && seenPageTokens.has(pageToken)) {
        throw new Error('Google Drive returned a repeated Shared Drive page token.');
      }
      if (pageToken) seenPageTokens.add(pageToken);
    } while (pageToken);

    return drives;
  } catch (err: any) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      throw err;
    }
    console.warn('Failed to fetch shared drives:', err);
    return [];
  }
}

/**
 * Upload a local file to the user's Google Drive
 */
export async function uploadFileToDrive(
  accessToken: string,
  file: File,
  folderId?: string
): Promise<DriveFile> {
  const safeMimeType = (file.type || 'application/octet-stream').replace(/[\r\n]/g, '');
  const metadata: Record<string, any> = {
    name: file.name,
    mimeType: safeMimeType,
  };
  if (folderId) {
    metadata.parents = [folderId];
  }

  const boundary = `drive-upload-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const delimiter = '\r\n--' + boundary + '\r\n';
  const closeDelim = '\r\n--' + boundary + '--';

  const metadataPart =
    delimiter +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata);

  const mediaPartHeader =
    delimiter +
    `Content-Type: ${safeMimeType}\r\n\r\n`;

  const enc = new TextEncoder();
  const part1 = enc.encode(metadataPart + mediaPartHeader);
  const part3 = enc.encode(closeDelim);

  // Keep the original File as a Blob part instead of copying the entire file into RAM.
  const fullBody = new Blob([part1, file, part3], {
    type: `multipart/related; boundary=${boundary}`,
  });

  const res = await fetchWithBackoff(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,size,md5Checksum,modifiedTime,createdTime,webViewLink,thumbnailLink,iconLink,parents',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: fullBody,
    },
    { maxRetries: 2, label: 'uploadFileToDrive' }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Upload failed: ${res.statusText}`);
  }

  const item = await res.json();
  const cat = mapMimeTypeToCategory(item.mimeType || safeMimeType, item.name || file.name);
  const md5 = typeof item.md5Checksum === 'string' && item.md5Checksum ? item.md5Checksum : undefined;

  return {
    id: item.id,
    name: item.name || file.name,
    mimeType: item.mimeType || safeMimeType,
    size: file.size,
    modifiedTime: item.modifiedTime || new Date().toISOString(),
    createdTime: item.createdTime || new Date().toISOString(),
    category: cat,
    isOffline: false,
    isEncrypted: false,
    md5Checksum: md5,
    contentHash: md5 ? `md5:${md5}` : '',
    tags: [cat, 'drive', 'uploaded'],
    semanticSummary: `Uploaded to Drive: ${item.name || file.name}`,
    starred: false,
    webViewLink: item.webViewLink,
    thumbnailLink: item.thumbnailLink,
    iconLink: item.iconLink,
    parents: item.parents || (folderId ? [folderId] : []),
    isGoogleDriveItem: true,
  };
}

export const DEFAULT_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

function formatDownloadLimit(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) {
    return `${Math.round(maxBytes / (1024 * 1024))} MiB`;
  }
  return `${maxBytes} bytes`;
}

/**
 * Download raw bytes for offline pinning.
 * Exports Google Workspace native docs/sheets/slides to readable formats.
 * Enforces a streaming byte limit (default 100 MiB) to prevent tab OOM crashes.
 */
export async function downloadDriveFileBytes(
  accessToken: string,
  fileId: string,
  mimeType: string,
  signal?: AbortSignal,
  maxBytes: number = DEFAULT_MAX_DOWNLOAD_BYTES
): Promise<{ bytes: ArrayBuffer; contentType: string }> {
  const safeId = encodeURIComponent(fileId);
  let url: string;
  let fallbackMime = mimeType || 'application/octet-stream';
  if (mimeType === 'application/vnd.google-apps.document') {
    url = `https://www.googleapis.com/drive/v3/files/${safeId}/export?mimeType=text%2Fplain`;
    fallbackMime = 'text/plain';
  } else if (mimeType === 'application/vnd.google-apps.spreadsheet') {
    url = `https://www.googleapis.com/drive/v3/files/${safeId}/export?mimeType=text%2Fcsv`;
    fallbackMime = 'text/csv';
  } else if (mimeType === 'application/vnd.google-apps.presentation') {
    url = `https://www.googleapis.com/drive/v3/files/${safeId}/export?mimeType=text%2Fplain`;
    fallbackMime = 'text/plain';
  } else {
    url = `https://www.googleapis.com/drive/v3/files/${safeId}?alt=media&supportsAllDrives=true`;
  }

  const res = await fetchWithBackoff(
    url,
    {
      headers: { Authorization: 'Bearer ' + accessToken },
      signal,
    },
    { maxRetries: 2, label: 'downloadDriveFileBytes' }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const apiErr = new Error(
      err?.error?.message || `Download failed (${res.status}): ${res.statusText}`
    ) as Error & { status?: number };
    apiErr.status = res.status;
    throw apiErr;
  }

  const contentType = res.headers.get('Content-Type') || fallbackMime;
  const limitLabel = formatDownloadLimit(maxBytes);
  const contentLength = Number(res.headers.get('Content-Length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    if (res.body?.cancel) {
      await res.body.cancel().catch(() => undefined);
    }
    throw new Error(
      `File is too large for offline storage: download exceeds the offline cache limit of ${limitLabel}.`
    );
  }

  if (!res.body?.getReader) {
    const bytes = await res.arrayBuffer();
    if (bytes.byteLength > maxBytes) {
      throw new Error(
        `File is too large for offline storage: download exceeds the offline cache limit of ${limitLabel}.`
      );
    }
    return { bytes, contentType };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `File is too large for offline storage: download exceeds the offline cache limit of ${limitLabel}.`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: bytes.buffer, contentType };
}

/**
 * Toggle starred status in Google Drive
 */
export async function toggleStarInDrive(
  accessToken: string,
  fileId: string,
  starred: boolean
): Promise<void> {
  const safeId = encodeURIComponent(fileId);
  const res = await fetchWithBackoff(
    `https://www.googleapis.com/drive/v3/files/${safeId}?supportsAllDrives=true`,
    {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ starred }),
    },
    { maxRetries: 2, label: 'toggleStarInDrive' }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const apiErr = new Error(
      err?.error?.message || `Star update failed (${res.status}): ${res.statusText}`
    ) as Error & { status?: number };
    apiErr.status = res.status;
    throw apiErr;
  }
}
