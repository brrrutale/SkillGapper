import { describe, it, expect } from 'vitest';
import { applyLocalChanges, evaluationKey, pruneToProject } from './evaluationMerge';

const ev = (evaluatorId: string, evaluatedUserId: string, skills: Record<string, number>) =>
  ({ evaluatorId, evaluatedUserId, skills });

describe('applyLocalChanges', () => {
  it('keeps evaluations others saved and applies only the local edits', () => {
    const server = [ev('B', 'X', { s1: 1 }), ev('A', 'X', { s1: 1 })];
    const local = [ev('A', 'X', { s1: 4 })]; // lokal veraltet: kennt B nicht
    const merged = applyLocalChanges(server, local, new Set([evaluationKey('A', 'X')]));
    expect(merged).toEqual([ev('B', 'X', { s1: 1 }), ev('A', 'X', { s1: 4 })]);
  });

  it('adds new local evaluations and removes ones reset locally', () => {
    const server = [ev('A', 'X', { s1: 1 }), ev('B', 'X', { s1: 2 })];
    const local = [ev('A', 'Y', { s1: 3 })];
    const dirty = new Set([evaluationKey('A', 'X'), evaluationKey('A', 'Y')]);
    expect(applyLocalChanges(server, local, dirty)).toEqual([ev('B', 'X', { s1: 2 }), ev('A', 'Y', { s1: 3 })]);
  });

  it('leaves untouched server evaluations alone even if missing locally', () => {
    const server = [ev('A', 'X', { s1: 1 })];
    expect(applyLocalChanges(server, [], new Set())).toEqual(server);
  });
});

describe('pruneToProject', () => {
  it('drops evaluations of removed people and ratings of removed skills', () => {
    const users = [{ id: 'A', name: 'A', color: '' }, { id: 'X', name: 'X', color: '' }];
    const template = { skills: [{ id: 's1', name: 'S1' }] };
    const result = pruneToProject(
      [ev('A', 'X', { s1: 1, gone: 2 }), ev('Z', 'X', { s1: 1 })],
      users,
      template
    );
    expect(result).toEqual([ev('A', 'X', { s1: 1 })]);
  });
});
