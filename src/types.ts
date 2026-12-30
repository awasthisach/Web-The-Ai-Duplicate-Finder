export type FileCategory =
  | 'document'
  | 'spreadsheet'
  | 'presentation'
  | 'pdf'
  | 'image'
  | 'video'
  | 'audio'
  | 'archive'
  | 'code'
  | 'other';

export type AppTab =
  | 'dashboard'
  | 'search'
  | 'duplicates'
  | 'vault'
  | 'storage_scanner'
  | 'offline';

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedTime: string;
  createdTime: string;
  category: FileCategory;
  isOffline: boolean;
  isEncrypted: boolean;
  contentHash: string;
  /** Modified time associated with a locally computed SHA-256 of a Drive file. */
  contentHashModifiedTime?: string;
  md5Checksum?: string;
  tags: string[];
  semanticSummary: string;
  starred: boolean;
  ownedByMe?: boolean;
  imageMediaMetadata?: {
    width?: number;
    height?: number;
    time?: string;
  };
  webViewLink?: string;
  thumbnailLink?: string;
  iconLink?: string;
  sharedWithMe?: boolean;
  isGoogleDriveItem?: boolean;
  parents?: string[];
  description?: string;
  owners?: Array<{
    displayName?: string;
    emailAddress?: string;
    photoLink?: string;
  }>;
}

export interface MoveLogEntry {
  id?: number;
  batchId?: string;
  fileId: string;
  fileName: string;
  fromParents: string[];
  toParentId: string;
  actualParents?: string[];
  status?: 'pending' | 'committed' | 'cleanup_pending';
  timestamp: string;
  isGoogleDriveItem?: boolean;
}

export interface FolderItem {
  id: string;
  name: string;
  color?: string;
  parentId?: string;
  fileCount?: number;
  isGoogleDriveFolder?: boolean;
}

export interface VaultFile {
  id: string;
  /** Version 2 stores the note body and identifying metadata in one encrypted payload. */
  formatVersion?: 2;
  /** KDF version: undefined/1 = PBKDF2-SHA256 310,000 iterations; 2 = 600,000 iterations. */
  kdfVersion?: 1 | 2;
  /** Cipher format version: undefined/1 = legacy AES-GCM record; 2 = current v2 record. */
  cipherVersion?: 1 | 2;
  name: string;
  encryptedData: string;
  iv: string;
  salt: string;
  size: number;
  createdTime: string;
  category: FileCategory;
  tags: string[];
  description?: string;
}

export interface UserProfile {
  displayName: string;
  email: string;
  photoURL: string;
}

export type StorageSource = 'phone' | 'phone_internal' | 'sd_card';

export interface DeviceStorageFile {
  id: string;
  name: string;
  path: string;
  source: StorageSource;
  size: number;
  mimeType: string;
  category: FileCategory;
  lastModified: string;
  isLargeFile?: boolean;
  isDuplicate?: boolean;
  isCacheOrJunk?: boolean;
  rawFileRef?: File;
}

export interface StorageDeviceStats {
  deviceName: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  fileCount: number;
}
