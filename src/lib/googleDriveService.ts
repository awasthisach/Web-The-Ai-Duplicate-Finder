import { DriveFile, FileCategory } from '../types';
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

  if (
    lower.includes('pdf') ||
    lowerName.endsWith('.pdf')
  ) {
    return 'pdf';
  }

  if (
    lower.includes('json') ||
    lower.includes('javascript') ||
    lower.includes('typescript') ||
    lower.includes('python') ||
    lower.includes('html') ||
    lower.includes('xml') ||
    /\.(js|jsx|ts|tsx|py|html|css|json|yaml|yml|sh|rs|go|c|cpp|h)$/.test(lowerName)
  ) {
    return 'code';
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

/**
 * Service to fetch file metadata from the user's Google Drive.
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
    maxFiles = 250,
    pageSize = 100,
    onProgress,
  } = options;

  const files: DriveFile[] = [];
  let pageToken: string | undefined = undefined;
  let isTruncated = false;

  const fields =
    'nextPageToken, files(id, name, mimeType, size, modifiedTime, createdTime, webViewLink, thumbnailLink, iconLink, description, parents, trashed, shared, starred, owners(displayName, emailAddress, photoLink))';

  do {
    const params = new URLSearchParams();
    params.set('pageSize', String(Math.min(pageSize, 100)));
    params.set('fields', fields);
    params.set('supportsAllDrives', 'true');
    params.set('includeItemsFromAllDrives', 'true');
    params.set('q', buildQuery(fileType));

    if (corpus === 'allDrives') {
      params.set('corpora', 'allDrives');
    } else if (corpus === 'drive' && driveId) {
      params.set('corpora', 'drive');
      params.set('driveId', driveId);
    } else {
      params.set('corpora', 'user');
    }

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

    for (const item of rawFiles) {
      // Exclude folders from the flat searchable file list
      if (item.mimeType === 'application/vnd.google-apps.folder') continue;

      const cat = mapMimeTypeToCategory(item.mimeType || '', item.name || '');
      const parsedSize = item.size ? parseInt(item.size, 10) : 0;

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
        contentHash: item.id + '-' + (item.modifiedTime || ''),
        tags: [cat, 'drive', ...(item.shared ? ['shared'] : [])],
        semanticSummary:
          item.description ||
          `Google Drive file: ${item.name} (${cat}). Modified: ${item.modifiedTime ? new Date(item.modifiedTime).toLocaleDateString() : 'N/A'}`,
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
        isTruncated = Boolean(data.nextPageToken);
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
 * List Shared Drives (Google Workspace)
 */
export async function listSharedDrives(
  accessToken: string
): Promise<SharedDriveInfo[]> {
  if (!accessToken) return [];

  try {
    const url =
      'https://www.googleapis.com/drive/v3/drives?pageSize=50&fields=drives(id,name)';
    const response = await fetchWithBackoff(
      url,
      {
        headers: { Authorization: 'Bearer ' + accessToken },
      },
      { maxRetries: 2, label: 'listSharedDrives' }
    );

    if (!response.ok) return [];
    const data = await response.json();
    return (data.drives || []).map((d: any) => ({
      id: d.id,
      name: d.name || 'Shared Drive',
    }));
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
  const metadata: Record<string, any> = {
    name: file.name,
    mimeType: file.type || 'application/octet-stream',
  };
  if (folderId) {
    metadata.parents = [folderId];
  }

  const boundary = '-------314159265358979323846';
  const delimiter = '\r\n--' + boundary + '\r\n';
  const closeDelim = '\r\n--' + boundary + '--';

  const reader = new FileReader();
  const fileData = await new Promise<ArrayBuffer>((resolve, reject) => {
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });

  const metadataPart =
    delimiter +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata);

  const mediaPartHeader =
    delimiter +
    `Content-Type: ${file.type || 'application/octet-stream'}\r\n\r\n`;

  const enc = new TextEncoder();
  const part1 = enc.encode(metadataPart + mediaPartHeader);
  const part2 = new Uint8Array(fileData);
  const part3 = enc.encode(closeDelim);

  const fullBody = new Uint8Array(part1.length + part2.length + part3.length);
  fullBody.set(part1, 0);
  fullBody.set(part2, part1.length);
  fullBody.set(part3, part1.length + part2.length);

  const res = await fetchWithBackoff(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,size,modifiedTime,createdTime,webViewLink,thumbnailLink,iconLink',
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
  const cat = mapMimeTypeToCategory(item.mimeType || file.type, item.name || file.name);

  return {
    id: item.id,
    name: item.name || file.name,
    mimeType: item.mimeType || file.type || 'application/octet-stream',
    size: file.size,
    modifiedTime: item.modifiedTime || new Date().toISOString(),
    createdTime: item.createdTime || new Date().toISOString(),
    category: cat,
    isOffline: true,
    isEncrypted: false,
    contentHash: item.id + '-' + Date.now(),
    tags: [cat, 'drive', 'uploaded'],
    semanticSummary: `Uploaded to Drive: ${item.name}`,
    starred: false,
    webViewLink: item.webViewLink,
    thumbnailLink: item.thumbnailLink,
    iconLink: item.iconLink,
    isGoogleDriveItem: true,
  };
}

/**
 * Delete / trash file in Google Drive
 */
export async function deleteFileFromDrive(
  accessToken: string,
  fileId: string
): Promise<void> {
  const res = await fetchWithBackoff(
    `https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true`,
    {
      method: 'DELETE',
      headers: { Authorization: 'Bearer ' + accessToken },
    },
    { maxRetries: 2, label: 'deleteFileFromDrive' }
  );

  if (!res.ok && res.status !== 404) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || `Delete failed: ${res.statusText}`);
  }
}

/**
 * Toggle starred status in Google Drive
 */
export async function toggleStarInDrive(
  accessToken: string,
  fileId: string,
  starred: boolean
): Promise<void> {
  await fetchWithBackoff(
    `https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true`,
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
}
