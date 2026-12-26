import { DriveFile } from '../types';

export interface DuplicateGroup {
  hash: string;
  files: DriveFile[];
  fileCount: number;
  reclaimableSize: number;
}

export function findDuplicates(files: DriveFile[]): DuplicateGroup[] {
  // Group by contentHash first, then fallback to (name + size)
  const map = new Map<string, DriveFile[]>();

  for (const file of files) {
    let key = file.contentHash;
    if (!key || key.startsWith('user-') || key.startsWith(file.id)) {
      // Fallback key
      key = `name-size:${file.name.trim().toLowerCase()}:${file.size}`;
    }
    const arr = map.get(key) || [];
    arr.push(file);
    map.set(key, arr);
  }

  const groups: DuplicateGroup[] = [];
  for (const [hash, fileList] of map.entries()) {
    if (fileList.length > 1) {
      // Reclaimable size = sum of all file sizes except the first (keeper)
      const reclaimableSize = fileList.slice(1).reduce((acc, f) => acc + (f.size || 0), 0);
      groups.push({
        hash,
        files: fileList,
        fileCount: fileList.length,
        reclaimableSize,
      });
    }
  }

  return groups.sort((a, b) => b.reclaimableSize - a.reclaimableSize);
}
