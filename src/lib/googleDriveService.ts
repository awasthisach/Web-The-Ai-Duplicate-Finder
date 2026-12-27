import { DriveFile, FileCategory, FolderItem } from '../types';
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
  } = options;

  const files: DriveFile[] = [];
  let pageToken: string | undefined = undefined;
  let isTruncated = false;

  const fields =
    'nextPageToken, files(id, name, mimeType, size, md5Checksum, modifiedTime, createdTime, webViewLink, thumbnailLink, iconLink, description, parents, trashed, shared, starred, shortcutDetails(targetId,targetMimeType), owners(displayName, emailAddress, photoLink))';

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
      },
      { maxRetries: 3, label: 'fetchGoogleDriveData' }
    );

    if (!response.ok) {
      const errJson = await response.json().catch(() => ({}));
      const msg =
        errJson?.error?.message ||
        `Google Drive API error (${response.status}): ${response.statusText}`;
      throw new Error(msg);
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
  options: { corpus?: DriveCorpus; driveId?: string; maxFolders?: number } = {}
): Promise<FolderItem[]> {
  if (!accessToken) return [];

  const { corpus = 'user', driveId, maxFolders = 500 } = options;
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
      },
      { maxRetries: 2, label: 'fetchGoogleDriveFolders' }
    );

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(
        errJson?.error?.message || `Failed to load folders (${res.status}): ${res.statusText}`
      );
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
    if (
      reason === 'cannotMoveItemOutOfSharedDrive' ||
      rawMsg.toLowerCase().includes('shared drive') ||
      rawMsg.toLowerCase().includes('team drive')
    ) {
      throw new Error(
        'Cannot move this file out of its Shared Drive into another drive or My Drive Root. Select a folder inside the same Shared Drive.'
      );
    }
    throw new Error(rawMsg);
  }

  const data = await res.json();
  return {
    id: data.id || fileId,
    parents: Array.isArray(data.parents) ? data.parents : [newParentId],
  };
}

/**
 * List Shared Drives (Google Workspace)
 */
export async function listSharedDrives(
  accessToken: string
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
        },
        { maxRetries: 2, label: 'listSharedDrives' }
      );

      if (!response.ok) {
        throw new Error(`Shared Drive listing failed (${response.status}): ${response.statusText}`);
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
  } catch (err) {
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

  const fileData = await file.arrayBuffer();

  const metadataPart =
    delimiter +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata);

  const mediaPartHeader =
    delimiter +
    `Content-Type: ${safeMimeType}\r\n\r\n`;

  const enc = new TextEncoder();
  const part1 = enc.encode(metadataPart + mediaPartHeader);
  const part2 = new Uint8Array(fileData);
  const part3 = enc.encode(closeDelim);

  const fullBody = new Uint8Array(part1.length + part2.length + part3.length);
  fullBody.set(part1, 0);
  fullBody.set(part2, part1.length);
  fullBody.set(part3, part1.length + part2.length);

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

/**
 * Download raw bytes for offline pinning.
 * Exports Google Workspace native docs/sheets/slides to readable formats.
 */
export async function downloadDriveFileBytes(
  accessToken: string,
  fileId: string,
  mimeType: string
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
    },
    { maxRetries: 2, label: 'downloadDriveFileBytes' }
  );

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Download failed (${res.status}): ${res.statusText}`);
  }

  const contentType = res.headers.get('Content-Type') || fallbackMime;
  return { bytes: await res.arrayBuffer(), contentType };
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
    throw new Error(err?.error?.message || `Star update failed (${res.status}): ${res.statusText}`);
  }
}
