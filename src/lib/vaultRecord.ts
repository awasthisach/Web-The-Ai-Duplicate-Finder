import type { FileCategory } from '../types';

export interface VaultNoteMetadata {
  name: string;
  category: FileCategory;
  tags: string[];
  description?: string;
  size: number;
  createdTime?: string;
}

export type DecodedVaultNote =
  | { version: 1; content: string; metadata: null }
  | { version: 2; content: string; metadata: VaultNoteMetadata };

const FILE_CATEGORIES: readonly FileCategory[] = [
  'document', 'spreadsheet', 'presentation', 'pdf', 'image',
  'video', 'audio', 'archive', 'code', 'other',
];

export function encodeVaultNotePayload(content: string, metadata: VaultNoteMetadata): string {
  return JSON.stringify({ version: 2, content, metadata });
}

/**
 * AES-GCM records created before v2 contain only the note body as plaintext.
 * Keep those records readable while requiring strict validation for v2 envelopes.
 */
export function decodeVaultNotePayload(plaintext: string): DecodedVaultNote {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return { version: 1, content: plaintext, metadata: null };
  }

  if (!parsed || typeof parsed !== 'object' || !('version' in parsed) || parsed.version !== 2) {
    return { version: 1, content: plaintext, metadata: null };
  }

  const value = parsed as {
    version: unknown;
    content?: unknown;
    metadata?: {
      name?: unknown;
      category?: unknown;
      tags?: unknown;
      description?: unknown;
      size?: unknown;
      createdTime?: unknown;
    };
  };
  const metadata = value.metadata;

  if (
    typeof value.content !== 'string' ||
    !metadata ||
    typeof metadata.name !== 'string' ||
    typeof metadata.category !== 'string' ||
    !FILE_CATEGORIES.includes(metadata.category as FileCategory) ||
    !Array.isArray(metadata.tags) ||
    !metadata.tags.every(tag => typeof tag === 'string') ||
    typeof metadata.size !== 'number' ||
    !Number.isFinite(metadata.size) ||
    metadata.size < 0 ||
    (metadata.description !== undefined && typeof metadata.description !== 'string') ||
    (metadata.createdTime !== undefined && typeof metadata.createdTime !== 'string')
  ) {
    throw new Error('Invalid encrypted vault note payload.');
  }

  return {
    version: 2,
    content: value.content,
    metadata: {
      name: metadata.name,
      category: metadata.category as FileCategory,
      tags: metadata.tags as string[],
      ...(metadata.description === undefined ? {} : { description: metadata.description }),
      size: metadata.size,
      ...(metadata.createdTime === undefined ? {} : { createdTime: metadata.createdTime }),
    },
  };
}
