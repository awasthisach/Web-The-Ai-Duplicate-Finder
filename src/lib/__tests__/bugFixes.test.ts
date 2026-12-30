import { describe, it, expect, vi, afterEach } from 'vitest';
import { tokenize, searchFilesByKeyword, runSemanticSearch } from '../searchEngine';
import {
  mapMimeTypeToCategory,
  fetchGoogleDriveData,
  fetchGoogleDriveFolders,
  getMyDriveRootId,
  createGoogleDriveFolder,
  moveDriveFileToFolder,
  toggleStarInDrive,
} from '../googleDriveService';
import { findDuplicates, countWorkspaceNativeFiles } from '../duplicateEngine';
import { encryptVaultText, decryptVaultText, computeSha256Hex } from '../vaultCrypto';
import { googleSignOut, setCachedAccessToken } from '../firebaseAuth';
import { formatDate } from '../driveApi';
import { readSavedDriveCorpus } from '../../hooks/useDriveApp';
import { createUniqueId } from '../uniqueId';
import { DriveFile } from '../../types';

function makeFile(overrides: Partial<DriveFile>): DriveFile {
  return {
    id: 'f-default',
    name: 'Document.txt',
    mimeType: 'text/plain',
    size: 100,
    modifiedTime: '2026-10-01T00:00:00Z',
    createdTime: '2026-10-01T00:00:00Z',
    category: 'document',
    isOffline: false,
    isEncrypted: false,
    contentHash: '',
    tags: [],
    semanticSummary: '',
    starred: false,
    ...overrides,
  };
}

describe('Unicode & Devanagari search', () => {
  it('preserves Devanagari letters and combining marks during tokenization', () => {
    const tokens = tokenize('बजट और बेरोज़गारी रिपोर्ट 2026!');
    expect(tokens).toContain('बजट');
    expect(tokens).toContain('रिपोर्ट');
    expect(tokens).toContain('2026');
  });

  it('finds Hindi documents and excludes non-matching documents', () => {
    const files: DriveFile[] = [
      makeFile({
        id: 'hi-1',
        name: 'वित्तीय बजट रिपोर्ट.pdf',
        semanticSummary: 'साल 2026 का वार्षिक बजट और खर्च विवरण',
        tags: ['वित्त', 'बजट'],
      }),
      makeFile({
        id: 'en-1',
        name: 'Holiday Photos.zip',
        semanticSummary: 'Summer beach album',
        tags: ['travel'],
      }),
    ];

    expect(searchFilesByKeyword(files, 'बजट').map(f => f.id)).toEqual(['hi-1']);
    expect(runSemanticSearch('रिपोर्ट', files).map(r => r.file.id)).toEqual(['hi-1']);
  });

  it('returns empty results for punctuation-only queries', () => {
    const files = [makeFile({ id: '1', name: 'notes.txt' })];
    expect(searchFilesByKeyword(files, '!!! ... ---')).toEqual([]);
    expect(runSemanticSearch('???', files)).toEqual([]);
  });
});

describe('Office OpenXML MIME classification', () => {
  it('classifies .docx, .xlsx, .pptx accurately instead of code', () => {
    expect(
      mapMimeTypeToCategory(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'report.docx'
      )
    ).toBe('document');
    expect(
      mapMimeTypeToCategory(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'budget.xlsx'
      )
    ).toBe('spreadsheet');
    expect(
      mapMimeTypeToCategory(
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'slides.pptx'
      )
    ).toBe('presentation');
    expect(mapMimeTypeToCategory('application/xml', 'config.xml')).toBe('code');
    expect(mapMimeTypeToCategory('text/xml', 'feed.xml')).toBe('code');
  });
});

describe('Google Drive real Move, Folders, MD5 & API hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requests md5Checksum and populates contentHash accurately without faking id+modifiedTime', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'bin-1',
              name: 'photo.jpg',
              mimeType: 'image/jpeg',
              size: '500',
              md5Checksum: 'abcdef123456',
              ownedByMe: true,
              starred: true,
              imageMediaMetadata: { width: 1920, height: 1080, time: '2026:12:01 10:00:00' },
              modifiedTime: '2026-12-01T00:00:00Z',
            },
            {
              id: 'doc-1',
              name: 'Notes',
              mimeType: 'application/vnd.google-apps.document',
              ownedByMe: false,
              modifiedTime: '2026-12-01T00:00:00Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchGoogleDriveData('tok');
    expect(String(fetchMock.mock.calls[0][0])).toContain('md5Checksum');
    expect(String(fetchMock.mock.calls[0][0])).toContain('ownedByMe');
    expect(String(fetchMock.mock.calls[0][0])).toContain('imageMediaMetadata');
    expect(result.files[0].md5Checksum).toBe('abcdef123456');
    expect(result.files[0].contentHash).toBe('md5:abcdef123456');
    expect(result.files[0].ownedByMe).toBe(true);
    expect(result.files[0].starred).toBe(true);
    expect(result.files[0].imageMediaMetadata).toEqual({
      width: 1920,
      height: 1080,
      time: '2026:12:01 10:00:00',
    });
    expect(result.files[1].md5Checksum).toBeUndefined();
    expect(result.files[1].contentHash).toBe('');
    expect(result.files[1].ownedByMe).toBe(false);
    expect(result.files[1].imageMediaMetadata).toBeUndefined();
  });

  it('reports isTruncated=true when maxFiles is reached mid-page without nextPageToken', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          files: [
            { id: '1', name: 'A.pdf', mimeType: 'application/pdf', size: '10' },
            { id: '2', name: 'B.pdf', mimeType: 'application/pdf', size: '20' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchGoogleDriveData('tok', { maxFiles: 1 });
    expect(result.files).toHaveLength(1);
    expect(result.isTruncated).toBe(true);
  });

  it('fetches Drive folders matching the active corpus and Shared Drive', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          files: [{ id: 'fld-1', name: 'Review', parents: ['sd-9'] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const folders = await fetchGoogleDriveFolders('tok', { corpus: 'drive', driveId: 'sd-9' });
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('application%2Fvnd.google-apps.folder');
    expect(url).toContain('corpora=drive');
    expect(url).toContain('driveId=sd-9');
    expect(url).toContain('supportsAllDrives=true');
    expect(folders).toEqual([
      { id: 'fld-1', name: 'Review', parentId: 'sd-9', isGoogleDriveFolder: true },
    ]);
  });

  it('resolves real My Drive root folder ID', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: '0AHrootRealId' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const rootId = await getMyDriveRootId('tok');
    expect(rootId).toBe('0AHrootRealId');
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      'https://www.googleapis.com/drive/v3/files/root?fields=id'
    );
  });

  it('creates a real Google Drive folder with mimeType and parents', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ files: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ id: 'new-fld-1', name: 'Duplicates', parents: ['root-1'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const folder = await createGoogleDriveFolder('tok', 'Duplicates', 'root-1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].method).toBe('GET');
    const [url, init] = fetchMock.mock.calls[1];
    expect(String(url)).toContain('supportsAllDrives=true');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      name: 'Duplicates',
      mimeType: 'application/vnd.google-apps.folder',
      parents: ['root-1'],
    });
    expect(folder).toEqual({
      id: 'new-fld-1',
      name: 'Duplicates',
      parentId: 'root-1',
      isGoogleDriveFolder: true,
    });
  });

  it('moves a file via PATCH addParents/removeParents with supportsAllDrives=true', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: 'file/1', parents: ['target-fld'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const moved = await moveDriveFileToFolder('tok', 'file/1', 'target-fld', [
      'old-fld-1',
      'target-fld',
      'old-fld-2',
    ]);
    const [url, init] = fetchMock.mock.calls[0];
    const parsedUrl = new URL(String(url));
    expect(init.method).toBe('PATCH');
    expect(parsedUrl.pathname).toContain('file%2F1');
    expect(parsedUrl.searchParams.get('addParents')).toBe('target-fld');
    expect(parsedUrl.searchParams.get('removeParents')).toBe('old-fld-1,old-fld-2');
    expect(parsedUrl.searchParams.get('supportsAllDrives')).toBe('true');
    expect(moved).toEqual({ id: 'file/1', parents: ['target-fld'] });
  });

  it('URL-encodes fileId and throws on non-OK status in toggleStarInDrive', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Forbidden' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(toggleStarInDrive('tok', 'x/y&z', true)).rejects.toThrow('Forbidden');
    expect(String(fetchMock.mock.calls[0][0])).toContain('x%2Fy%26z');
  });
});

describe('duplicateEngine (MD5-first + candidates)', () => {
  it('groups binary files by md5Checksum first and marks them confirmed', () => {
    const files = [
      makeFile({ id: '1', name: 'report.pdf', size: 500, md5Checksum: 'aaa111' }),
      makeFile({ id: '2', name: 'report-copy.pdf', size: 500, md5Checksum: 'AAA111' }),
      makeFile({ id: '3', name: 'unique.pdf', size: 500, md5Checksum: 'bbb222' }),
    ];
    const groups = findDuplicates(files);
    expect(groups).toHaveLength(1);
    expect(groups[0].confirmed).toBe(true);
    expect(groups[0].hash).toBe('md5:aaa111');
    expect(groups[0].reclaimableSize).toBe(500);
  });

  it('marks same name+size files without checksum as unconfirmed candidates', () => {
    const files = [
      makeFile({ id: '1', name: 'scan.bin', size: 200 }),
      makeFile({ id: '2', name: 'scan.bin', size: 200 }),
    ];
    const groups = findDuplicates(files);
    expect(groups).toHaveLength(1);
    expect(groups[0].confirmed).toBe(false);
    expect(groups[0].hash).toBe('name-size:scan.bin:200');
  });

  it('keeps Google Workspace native files unconfirmed and counts them accurately', () => {
    const files = [
      makeFile({
        id: 'g1',
        name: 'Notes',
        mimeType: 'application/vnd.google-apps.document',
        size: 0,
        contentHash: 'export-sha256:abc123def456',
      }),
      makeFile({
        id: 'g2',
        name: 'Notes',
        mimeType: 'application/vnd.google-apps.document',
        size: 0,
        contentHash: 'export-sha256:abc123def456',
      }),
    ];
    expect(countWorkspaceNativeFiles(files)).toBe(2);
    const groups = findDuplicates(files);
    expect(groups).toHaveLength(1);
    expect(groups[0].confirmed).toBe(false);
    expect(groups[0].hash.startsWith('workspace-candidate:')).toBe(true);
  });
});

describe('vaultCrypto & OAuth revocation security', () => {
  afterEach(() => {
    setCachedAccessToken(null);
    vi.unstubAllGlobals();
  });

  it('encrypts and decrypts Unicode / Devanagari text with PBKDF2 + AES-GCM', async () => {
    const secret = 'गोपनीय पासवर्ड व नोट्स 🔐 2026';
    const encrypted = await encryptVaultText(secret, 'strong-pass-123');
    expect(encrypted.encryptedData).not.toBe(secret);
    expect(encrypted.iv).not.toMatch(/^iv-/);
    expect(encrypted.salt).not.toMatch(/^salt-/);

    const decrypted = await decryptVaultText(encrypted, 'strong-pass-123');
    expect(decrypted).toBe(secret);

    await expect(decryptVaultText(encrypted, 'wrong-pass')).rejects.toThrow();
  });

  it('computes accurate SHA-256 hex digest', async () => {
    const data = new TextEncoder().encode('hello').buffer;
    const hex = await computeSha256Hex(data);
    expect(hex).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  });

  it('sends revoked token in POST body instead of URL query string', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    setCachedAccessToken('secret-oauth-tok', 3600);

    await googleSignOut();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://oauth2.googleapis.com/revoke');
    expect(String(url)).not.toContain('secret-oauth-tok');
    expect(init.method).toBe('POST');
    expect(String(init.body)).toContain('token=secret-oauth-tok');
  });
});

describe('Polish & edge-case guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns clear guidance when Drive rejects moving out of a Shared Drive', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            message: 'Moving items between shared drives is not supported',
            errors: [{ reason: 'cannotMoveItemOutOfSharedDrive' }],
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(moveDriveFileToFolder('tok', 'sd-file', 'my-root', ['sd-folder'])).rejects.toThrow(
      /same Shared Drive/
    );
  });

  it('formats valid ISO dates and guards invalid dates', () => {
    expect(formatDate('')).toBe('Unknown date');
    expect(formatDate('not-a-date')).toBe('Unknown date');
    expect(formatDate('2026-12-26T00:00:00Z')).not.toBe('Unknown date');
  });

  it('safely restores drive_corpus and drive_shared_id from sessionStorage', () => {
    const store = new Map<string, string>([
      ['drive_corpus', 'drive'],
      ['drive_shared_id', 'sd-42'],
    ]);
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
    });
    expect(readSavedDriveCorpus()).toEqual({ corpus: 'drive', sharedDriveId: 'sd-42' });

    store.set('drive_corpus', 'allDrives');
    expect(readSavedDriveCorpus()).toEqual({ corpus: 'allDrives', sharedDriveId: '' });

    store.set('drive_corpus', 'drive');
    store.delete('drive_shared_id');
    expect(readSavedDriveCorpus()).toEqual({ corpus: 'user', sharedDriveId: '' });
  });

  it('matches cross-lingual Hindi/English/Hinglish concepts and fuzzy stems locally', () => {
    const files: DriveFile[] = [
      makeFile({ id: 'sem-1', name: 'बेरोजगारी और नीति 2026.pdf', semanticSummary: 'रोजगार योजना' }),
      makeFile({ id: 'sem-2', name: 'Wild Hemp Harvest Request.pdf', semanticSummary: 'Agriculture study' }),
      makeFile({ id: 'sem-3', name: 'Unrelated Music.mp3', semanticSummary: 'Album notes' }),
    ];

    const empResults = runSemanticSearch('employment', files);
    expect(empResults.map(r => r.file.id)).toContain('sem-1');
    expect(empResults.find(r => r.file.id === 'sem-1')?.matchType).toBe('semantic');

    const hempResults = runSemanticSearch('भांग', files);
    expect(hempResults.map(r => r.file.id)).toContain('sem-2');
    expect(hempResults.find(r => r.file.id === 'sem-2')?.matchType).toBe('semantic');

    const fuzzyResults = runSemanticSearch('harves', files);
    expect(fuzzyResults.map(r => r.file.id)).toContain('sem-2');
    expect(fuzzyResults.find(r => r.file.id === 'sem-2')?.matchType).toBe('fuzzy');
  });

  it('tags Google Drive shortcuts using shortcutDetails.targetMimeType', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          files: [
            {
              id: 'sc-1',
              name: 'Project Charter HEMP.pdf',
              mimeType: 'application/vnd.google-apps.shortcut',
              shortcutDetails: {
                targetId: 'real-1',
                targetMimeType: 'application/pdf',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const { files } = await fetchGoogleDriveData('tok');
    expect(files[0].category).toBe('pdf');
    expect(files[0].tags).toContain('shortcut');
    expect(String(fetchMock.mock.calls[0][0])).toContain('shortcutDetails');
  });
});


describe('unique ID generation', () => {
  it('generates distinct IDs for rapid same-prefix records', () => {
    const ids = Array.from({ length: 1000 }, () => createUniqueId('file'));
    expect(new Set(ids).size).toBe(1000);
    expect(ids.every(id => id.startsWith('file-'))).toBe(true);
  });
});
