import { describe, expect, it } from 'vitest';
import { mergeStateListsById } from '../driveSafetyGuards';

interface Item {
  id: string;
  name: string;
  parents?: string[];
}

describe('Bug B — 3-way merge for cross-tab files/folders revision conflicts', () => {
  it('merges non-overlapping edits from both tabs without losing either change', () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    const remote: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['folder-B'] },
      { id: 'f2', name: 'Two.pdf', parents: ['root'] },
    ];
    const local: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['root'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-A'] },
    ];

    const res = mergeStateListsById(base, local, remote);
    expect(res.hasConflict).toBe(false);
    expect(res.conflictedIds).toEqual([]);
    expect(res.merged).toEqual([
      { id: 'f1', name: 'One.pdf', parents: ['folder-B'] },
      { id: 'f2', name: 'Two.pdf', parents: ['folder-A'] },
    ]);
  });

  it('keeps new additions from both tabs cleanly', () => {
    const base: Item[] = [{ id: 'f1', name: 'One.pdf' }];
    const remote: Item[] = [{ id: 'f1', name: 'One.pdf' }, { id: 'fB', name: 'FromB.pdf' }];
    const local: Item[] = [{ id: 'f1', name: 'One.pdf' }, { id: 'fA', name: 'FromA.pdf' }];

    const res = mergeStateListsById(base, local, remote);
    expect(res.hasConflict).toBe(false);
    expect(res.merged.map(i => i.id)).toEqual(['f1', 'fB', 'fA']);
  });

  it('detects true conflict when both tabs edit the same item differently and keeps remote', () => {
    const base: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['root'] }];
    const remote: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['folder-B'] }];
    const local: Item[] = [{ id: 'f1', name: 'One.pdf', parents: ['folder-A'] }];

    const res = mergeStateListsById(base, local, remote);
    expect(res.hasConflict).toBe(true);
    expect(res.conflictedIds).toEqual(['f1']);
    expect(res.merged).toEqual([{ id: 'f1', name: 'One.pdf', parents: ['folder-B'] }]);
  });

  it('honors deletion in one tab when the other tab left the item untouched', () => {
    const base: Item[] = [
      { id: 'f1', name: 'One.pdf' },
      { id: 'f2', name: 'Two.pdf' },
    ];
    const remote: Item[] = [{ id: 'f1', name: 'One.pdf' }];
    const local: Item[] = [
      { id: 'f1', name: 'One.pdf', parents: ['x'] },
      { id: 'f2', name: 'Two.pdf' },
    ];

    const res = mergeStateListsById(base, local, remote);
    expect(res.hasConflict).toBe(false);
    expect(res.merged).toEqual([{ id: 'f1', name: 'One.pdf', parents: ['x'] }]);
  });
});
