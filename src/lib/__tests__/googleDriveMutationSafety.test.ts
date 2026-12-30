import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createGoogleDriveFolder,
  moveDriveFileToFolder,
  uploadFileToDrive,
} from '../googleDriveService';

describe('Google Drive mutation safety', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not replay a file move after a rate-limit response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: { message: 'Rate limit exceeded' } }),
        { status: 429, statusText: 'Too Many Requests' }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      moveDriveFileToFolder('test-token', 'file/id', 'target-folder', ['old-folder'])
    ).rejects.toThrow('Rate limit exceeded');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/files/file%2Fid?');
    expect(String(url)).toContain('addParents=target-folder');
    expect(String(url)).toContain('removeParents=old-folder');
    expect(init.method).toBe('PATCH');
    expect(init.headers.Authorization).toBe('Bearer test-token');
  });

  it('does not replay folder creation after a transient server failure', async () => {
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
          JSON.stringify({ error: { message: 'Temporary Drive outage' } }),
          { status: 503, statusText: 'Service Unavailable' }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createGoogleDriveFolder('test-token', 'Disposable integration-test folder')
    ).rejects.toThrow('Temporary Drive outage');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].method).toBe('GET');
    const [url, init] = fetchMock.mock.calls[1];
    expect(String(url)).toContain('/drive/v3/files?');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer test-token');
    expect(JSON.parse(init.body)).toEqual({
      name: 'Disposable integration-test folder',
      mimeType: 'application/vnd.google-apps.folder',
    });
  });

  it('uploads multipart content as Blob parts without copying the File into an ArrayBuffer', async () => {
    const file = new File(['sample upload bytes'], 'sample.txt', { type: 'text/plain' });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        id: 'uploaded-1', name: 'sample.txt', mimeType: 'text/plain',
        size: String(file.size), modifiedTime: '2026-12-28T00:00:00Z',
        createdTime: '2026-12-28T00:00:00Z', parents: ['root'],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    );
    vi.stubGlobal('fetch', fetchMock);

    const uploaded = await uploadFileToDrive('test-token', file);
    expect(uploaded.id).toBe('uploaded-1');
    const requestInit = fetchMock.mock.calls[0][1] as RequestInit;
    expect(requestInit.body).toBeInstanceOf(Blob);
    expect(await (requestInit.body as Blob).text()).toContain('sample upload bytes');
  });

  it('rejects an empty folder name without making a network request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(createGoogleDriveFolder('test-token', '   ')).rejects.toThrow(
      'Folder name cannot be empty.'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
