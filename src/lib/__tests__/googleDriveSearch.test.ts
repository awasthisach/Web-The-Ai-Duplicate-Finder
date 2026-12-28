import { describe, it, expect, vi } from 'vitest';
import { searchFilesByKeyword } from '../searchEngine';
import { mapMimeTypeToCategory, fetchGoogleDriveData, listSharedDrives } from '../googleDriveService';
import { DriveFile } from '../../types';

describe('searchFilesByKeyword', () => {
  const sampleFiles: DriveFile[] = [
    {
      id: '1',
      name: 'Q3 Financial Budget.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size: 1024,
      modifiedTime: new Date().toISOString(),
      createdTime: new Date().toISOString(),
      category: 'spreadsheet',
      isOffline: false,
      isEncrypted: false,
      contentHash: 'h1',
      tags: ['finance', 'budget'],
      semanticSummary: 'Executive financial report',
      starred: false,
    },
    {
      id: '2',
      name: 'Machine Learning Deep Dive.pdf',
      mimeType: 'application/pdf',
      size: 2048,
      modifiedTime: new Date().toISOString(),
      createdTime: new Date().toISOString(),
      category: 'pdf',
      isOffline: true,
      isEncrypted: false,
      contentHash: 'h2',
      tags: ['ai', 'research'],
      semanticSummary: 'Vector embeddings and transformer neural networks',
      starred: true,
    },
    {
      id: '3',
      name: 'Project Marketing Presentation.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      size: 4096,
      modifiedTime: new Date().toISOString(),
      createdTime: new Date().toISOString(),
      category: 'presentation',
      isOffline: false,
      isEncrypted: false,
      contentHash: 'h3',
      tags: ['marketing', 'slides'],
      semanticSummary: 'Brand strategy slides',
      starred: false,
    },
  ];

  it('returns all files when search query is empty', () => {
    expect(searchFilesByKeyword(sampleFiles, '')).toHaveLength(3);
    expect(searchFilesByKeyword(sampleFiles, '   ')).toHaveLength(3);
  });

  it('filters files matching by filename keywords', () => {
    const results = searchFilesByKeyword(sampleFiles, 'financial');
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe('1');
  });

  it('matches across description and semantic summary', () => {
    const results = searchFilesByKeyword(sampleFiles, 'embeddings');
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe('2');
  });

  it('matches across tags', () => {
    const results = searchFilesByKeyword(sampleFiles, 'marketing');
    expect(results).toHaveLength(1);
    expect(results[0].id).toBe('3');
  });

  it('does not match short English concepts inside unrelated words', () => {
    const paidFile = {
      ...sampleFiles[0], id: 'paid', name: 'Paid invoice.pdf', tags: [],
      description: 'Payment record', semanticSummary: 'Payment record', category: 'document' as const,
    };
    expect(searchFilesByKeyword([paidFile], 'ai')).toHaveLength(0);
  });

  it('does not match short Hindi concepts inside unrelated words', () => {
    const policyFile = {
      ...sampleFiles[0], id: 'policy', name: 'Sarkar policy.pdf', tags: [],
      description: 'सरकार की नीति', semanticSummary: 'सरकार की नीति', category: 'document' as const,
    };
    expect(searchFilesByKeyword([policyFile], 'कर')).toHaveLength(0);
  });
});

describe('mapMimeTypeToCategory', () => {
  it('correctly categorizes Google Docs and Word files', () => {
    expect(mapMimeTypeToCategory('application/vnd.google-apps.document', 'Notes.docx')).toBe('document');
    expect(mapMimeTypeToCategory('application/pdf', 'Doc.pdf')).toBe('pdf');
    expect(mapMimeTypeToCategory('application/vnd.google-apps.spreadsheet', 'Data.xlsx')).toBe('spreadsheet');
    expect(mapMimeTypeToCategory('image/png', 'photo.png')).toBe('image');
    expect(mapMimeTypeToCategory('video/mp4', 'movie.mp4')).toBe('video');
    expect(mapMimeTypeToCategory('text/x-python', 'script.py')).toBe('code');
  });
});

describe('fetchGoogleDriveData', () => {
  it('fetches and maps Google Drive file metadata', async () => {
    const mockFilesResponse = {
      files: [
        {
          id: 'drive-file-123',
          name: 'Annual Report.pdf',
          mimeType: 'application/pdf',
          size: '5242880',
          modifiedTime: '2026-09-20T10:00:00Z',
          webViewLink: 'https://drive.google.com/file/d/drive-file-123',
          description: 'Official annual report',
          starred: true,
        },
      ],
      nextPageToken: undefined,
    };

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(mockFilesResponse), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const { files, isTruncated } = await fetchGoogleDriveData('mock-token-abc', {
      fileType: 'all',
    });

    expect(files).toHaveLength(1);
    expect(files[0].id).toBe('drive-file-123');
    expect(files[0].name).toBe('Annual Report.pdf');
    expect(files[0].category).toBe('pdf');
    expect(files[0].size).toBe(5242880);
    expect(files[0].starred).toBe(true);
    expect(files[0].isGoogleDriveItem).toBe(true);
    expect(isTruncated).toBe(false);

    vi.unstubAllGlobals();
  });
});


describe('listSharedDrives', () => {
  it('loads all pages of Shared Drives', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        drives: [{ id: 'drive-1', name: 'First' }],
        nextPageToken: 'page-2',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        drives: [{ id: 'drive-2', name: 'Second' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(listSharedDrives('mock-token')).resolves.toEqual([
      { id: 'drive-1', name: 'First' },
      { id: 'drive-2', name: 'Second' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain('pageToken=page-2');
    vi.unstubAllGlobals();
  });
});
