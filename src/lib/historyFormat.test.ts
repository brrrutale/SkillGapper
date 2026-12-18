import { describe, it, expect } from 'vitest';
import { buildNameLookup, canRestore, describeEvaluationEntry, describeProjectEntry, groupByDay, skillChanges, fromLocalInput, toLocalInput } from './historyFormat';
import type { HistoryEntry } from './dataProvider';

const base = { id: 'x', at: 0, source: 'save' as const };

describe('historyFormat', () => {
  it('beschreibt Bewertungsänderungen in einem Satz', () => {
    const e = (before: Record<string, number> | null, after: Record<string, number> | null, source: 'save' | 'restore' = 'save') =>
      describeEvaluationEntry({ ...base, source, kind: 'evaluation', evaluatorId: 'A', evaluatedUserId: 'B', before, after });
    expect(e(null, { s1: 1 })).toBe('Neu bewertet');
    expect(e({ s1: 1 }, null)).toBe('Zurückgesetzt');
    expect(e({ s1: 1, s2: 2 }, { s1: 3, s2: 4 })).toBe('2 Werte geändert');
    expect(e({ s1: 1 }, { s1: 3 }, 'restore')).toBe('Wiederhergestellt');
  });

  it('findet nur die Werte, die sich unterscheiden', () => {
    expect(skillChanges({ s1: 1, s2: 2 }, { s1: 1, s2: 3, s3: 1 })).toEqual([
      { skillId: 's2', before: 2, after: 3 }, { skillId: 's3', before: undefined, after: 1 },
    ]);
  });

  it('kennt Namen entfernter Personen aus dem Verlauf', () => {
    const entries: HistoryEntry[] = [{ ...base, kind: 'project', summary: { usersRemoved: [{ id: 'C', name: 'Cem' }] } }];
    const name = buildNameLookup([{ id: 'A', name: 'Anna' }], entries, 'users', '?');
    expect(name('A')).toBe('Anna');
    expect(name('C')).toBe('Cem');
    expect(name('Z')).toBe('?');
  });

  it('bietet Zurückholen nur an, wo es etwas bringt', () => {
    expect(canRestore({ ...base, kind: 'project', summary: { passwordChanged: true } })).toBe(false);
    expect(canRestore({ ...base, kind: 'project', summary: { usersAdded: [{ id: 'Z', name: 'Zoe' }] } })).toBe(false);
    expect(canRestore({ ...base, kind: 'project', summary: { skillsRemoved: [{ id: 's', name: 'S' }] } })).toBe(true);
    expect(describeProjectEntry({ skillsRemoved: [{ id: 's', name: 'Figma' }] })).toEqual(['Kompetenz entfernt: Figma']);
  });

  it('gruppiert nach Tag', () => {
    const now = new Date(2026, 11, 17, 18).getTime();
    const groups = groupByDay([{ at: now - 1000 }, { at: now - 2000 }, { at: now - 26 * 3600_000 }], now);
    expect(groups.map(g => [g.label, g.items.length])).toEqual([['Heute', 2], ['Gestern', 1]]);
  });

  it('Datumseingabe hin und zurück ohne Zeitzonen-Verschiebung', () => {
    const t = new Date(2026, 11, 17, 9, 30).getTime();
    expect(fromLocalInput(toLocalInput(t))).toBe(t);
  });
});
