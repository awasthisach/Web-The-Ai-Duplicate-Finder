import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createGoogleDriveFolder,
  moveDriveFileToFolder,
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
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ error: { message: 'Temporary Drive outage' } }),
        { status: 503, statusText: 'Service Unavailable' }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      createGoogleDriveFolder('test-token', 'Disposable integration-test folder')
    ).rejects.toThrow('Temporary Drive outage');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/drive/v3/files?');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer test-token');
    expect(JSON.parse(init.body)).toEqual({
      name: 'Disposable integration-test folder',
      mimeType: 'application/vnd.google-apps.folder',
    });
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
