import { describe, expect, it } from 'vitest';
import { INITIAL_DEMO_FILES, INITIAL_FOLDERS } from '../demoData';

describe('Demo workspace identity', () => {
  it('marks every sample file as a Drive item so sign-out removes it', () => {
    expect(INITIAL_DEMO_FILES.length).toBeGreaterThan(0);
    expect(INITIAL_DEMO_FILES.every(file => file.isGoogleDriveItem === true)).toBe(true);
  });
  it('marks every sample folder as a Drive folder so sign-out removes it', () => {
    expect(INITIAL_FOLDERS.length).toBeGreaterThan(0);
    expect(INITIAL_FOLDERS.every(folder => folder.isGoogleDriveFolder === true)).toBe(true);
  });
});
