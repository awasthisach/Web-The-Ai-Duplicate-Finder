import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildStableDeviceFileId,
  canDismissModal,
  classifyAuthError,
  dispatchMountedToast,
} from '../uiGuards';
import { runSemanticSearch, scoreFileByKeyword, tokenize } from '../searchEngine';
import type { DriveFile } from '../../types';

function makeFile(name: string, overrides: Partial<DriveFile> = {}): DriveFile {
  return {
    id: name,
    name,
    mimeType: 'application/octet-stream',
    size: 1024,
    modifiedTime: '2026-01-01T00:00:00.000Z',
    createdTime: '2026-01-01T00:00:00.000Z',
    category: 'other',
    isOffline: false,
    isEncrypted: false,
    contentHash: '',
    tags: [],
    semanticSummary: '',
    starred: false,
    ...overrides,
  };
}

describe('UI guards behavior tests (D7) and search cases', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('canDismissModal blocks dismissal only while busy', () => {
    expect(canDismissModal(true)).toBe(false);
    expect(canDismissModal(false)).toBe(true);
  });

  it('dispatchMountedToast updates state while mounted, clears matching message on expiry, resets timer, and ignores calls after unmount', () => {
    vi.useFakeTimers();
    let state: string | null = null;
    const setNotification = vi.fn((val: string | ((prev: string | null) => string | null)) => {
      state = typeof val === 'function' ? val(state) : val;
    });
    const timerRef: { current: ReturnType<typeof setTimeout> | null } = { current: null };
    const mountedRef = { current: true };

    dispatchMountedToast('First', mountedRef, timerRef, setNotification, 4500);
    expect(state).toBe('First');
    expect(setNotification).toHaveBeenCalledTimes(1);

    // Replacing a toast clears the prior timer so it does not clear the newer message.
    vi.advanceTimersByTime(2000);
    dispatchMountedToast('Second', mountedRef, timerRef, setNotification, 4500);
    expect(state).toBe('Second');
    vi.advanceTimersByTime(3000);
    expect(state).toBe('Second');
    vi.advanceTimersByTime(1500);
    expect(state).toBeNull();

    // Unmount before timeout fires: timer callback must NOT call setNotification.
    const callsBeforeUnmount = setNotification.mock.calls.length;
    dispatchMountedToast('Hello', mountedRef, timerRef, setNotification, 4500);
    expect(setNotification).toHaveBeenCalledTimes(callsBeforeUnmount + 1);
    mountedRef.current = false;
    vi.advanceTimersByTime(4500);
    expect(setNotification).toHaveBeenCalledTimes(callsBeforeUnmount + 1);

    // Calling dispatchMountedToast after unmount must NOT call setNotification at all.
    dispatchMountedToast('Late toast', mountedRef, timerRef, setNotification, 4500);
    expect(setNotification).toHaveBeenCalledTimes(callsBeforeUnmount + 1);
  });

  it('classifyAuthError matches only explicit Firebase Auth error codes (D9)', () => {
    expect(classifyAuthError('Firebase: Error (auth/unauthorized-domain).')).toEqual({
      isUnauthorizedDomain: true,
      isPopupBlocked: false,
      isPopupClosed: false,
    });
    expect(classifyAuthError('Firebase: Error (auth/popup-blocked).')).toEqual({
      isUnauthorizedDomain: false,
      isPopupBlocked: true,
      isPopupClosed: false,
    });
    expect(classifyAuthError('Firebase: Error (auth/popup-closed-by-user).')).toEqual({
      isUnauthorizedDomain: false,
      isPopupBlocked: false,
      isPopupClosed: true,
    });
    expect(classifyAuthError('')).toEqual({
      isUnauthorizedDomain: false,
      isPopupBlocked: false,
      isPopupClosed: false,
    });

    // Unrelated messages containing broad substrings must NOT match domain/popup errors.
    expect(classifyAuthError('Unexpected origin check in custom plugin')).toEqual({
      isUnauthorizedDomain: false,
      isPopupBlocked: false,
      isPopupClosed: false,
    });
    expect(classifyAuthError('Checksum mismatch while reading file')).toEqual({
      isUnauthorizedDomain: false,
      isPopupBlocked: false,
      isPopupClosed: false,
    });
    expect(classifyAuthError('Browser blocked a background popup notification')).toEqual({
      isUnauthorizedDomain: false,
      isPopupBlocked: false,
      isPopupClosed: false,
    });
  });

  it('buildStableDeviceFileId is deterministic across repeated scans and sensitive to source, path, size, and lastModified', () => {
    const id1 = buildStableDeviceFileId('phone_internal', 'DCIM/photo.jpg', 2048, 1700000000000);
    const id2 = buildStableDeviceFileId('phone_internal', 'DCIM/photo.jpg', 2048, 1700000000000);
    const idDifferentSource = buildStableDeviceFileId('sd_card', 'DCIM/photo.jpg', 2048, 1700000000000);
    const idDifferentPath = buildStableDeviceFileId('phone_internal', 'DCIM/other.jpg', 2048, 1700000000000);
    const idDifferentSize = buildStableDeviceFileId('phone_internal', 'DCIM/photo.jpg', 4096, 1700000000000);
    const idDifferentTime = buildStableDeviceFileId('phone_internal', 'DCIM/photo.jpg', 2048, 1700000001000);

    expect(id1).toBe(id2);
    expect(id1).toMatch(/^scanned-phone_internal-[0-9a-f]{8}$/);
    expect(id1).not.toBe(idDifferentSource);
    expect(id1).not.toBe(idDifferentPath);
    expect(id1).not.toBe(idDifferentSize);
    expect(id1).not.toBe(idDifferentTime);
  });

  it('verifies searchEngine cases without changing searchEngine.ts', () => {
    const emailBackup = makeFile('Email backup notes.pdf', { category: 'pdf' });
    const indexHtml = makeFile('index.html', { category: 'code' });
    const aiNotes = makeFile('AI Notes.pdf', { category: 'pdf' });

    // 'ai' vs "Email backup notes.pdf": not an exact match (no match at all).
    const aiOnEmail = scoreFileByKeyword(emailBackup, tokenize('ai'));
    expect(aiOnEmail.matchType).not.toBe('exact');
    expect(aiOnEmail.score).toBe(0);

    // 'ml' vs "index.html": not an exact match (no match at all).
    const mlOnHtml = scoreFileByKeyword(indexHtml, tokenize('ml'));
    expect(mlOnHtml.matchType).not.toBe('exact');
    expect(mlOnHtml.score).toBe(0);

    // 'mom' vs "Email backup notes.pdf": semantic match only via 'notes' peer, not substring.
    const momResults = runSemanticSearch('mom', [emailBackup]);
    expect(momResults).toHaveLength(1);
    expect(momResults[0].matchType).toBe('semantic');
    expect(momResults[0].matchedFields).toEqual(['name (semantic)']);

    // 'AI Notes.pdf' with 'ai': exact match.
    const aiExact = runSemanticSearch('ai', [aiNotes]);
    expect(aiExact).toHaveLength(1);
    expect(aiExact[0].matchType).toBe('exact');
    expect(aiExact[0].matchedFields).toContain('name');
  });
});
