import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import { VersionHistory } from './VersionHistory';
import type { HistoryEntry, HistoryPage, HistorySnapshot, RestoreResult } from '@/lib/dataProvider';

const users = [{ id: 'K', name: 'Karla', color: '#000' }, { id: 'M', name: 'Markus', color: '#000' }];
const skills = [{ id: 's1', name: 'Figma' }, { id: 's2', name: 'Research' }];
const at = new Date().setHours(10, 15, 0, 0);

const lostEval: HistoryEntry = {
  id: 'e2', at, kind: 'evaluation', source: 'save',
  evaluatorId: 'K', evaluatedUserId: 'K', before: { s1: 4, s2: 3 }, after: null,
};
const changedEval: HistoryEntry = {
  id: 'e1', at: at - 60_000, kind: 'evaluation', source: 'save',
  evaluatorId: 'M', evaluatedUserId: 'K', before: { s1: 2 }, after: { s1: 5 },
};
const removedPerson: HistoryEntry = {
  id: 'p1', at: at - 120_000, kind: 'project', source: 'save',
  summary: { usersRemoved: [{ id: 'C', name: 'Cem' }], usersAdded: [], usersChanged: [] },
};

function fakeProvider(entries: HistoryEntry[], snapshot?: HistorySnapshot) {
  const restored: RestoreResult = { restored: 1, evaluations: [] };
  return {
    getHistory: vi.fn().mockResolvedValue({ entries, nextCursor: null, since: at - 120_000 } satisfies HistoryPage),
    getHistorySnapshot: vi.fn().mockResolvedValue(snapshot),
    restoreHistory: vi.fn().mockResolvedValue(restored),
  };
}

function setup(provider: ReturnType<typeof fakeProvider>) {
  const onRestored = vi.fn();
  render(
    <VersionHistory open onOpenChange={() => {}} projectId="proj" users={users} skills={skills}
      onRestored={onRestored} provider={provider} />
  );
  return { onRestored };
}

afterEach(cleanup);

describe('VersionHistory', () => {
  it('zeigt Änderungen verständlich: wer, was, vorher → nachher', async () => {
    setup(fakeProvider([lostEval, changedEval, removedPerson]));
    expect(await screen.findByText('Karla · Selbsteinschätzung')).toBeTruthy();
    expect(screen.getByText('Zurückgesetzt')).toBeTruthy();
    expect(screen.getByText('Markus → Karla')).toBeTruthy();
    expect(screen.getByText('1 Wert geändert')).toBeTruthy();
    expect(screen.getByText('Person entfernt: Cem')).toBeTruthy();
    expect(screen.getByText('Heute')).toBeTruthy();

    fireEvent.click(screen.getByText('Markus → Karla'));
    const detail = screen.getByText('Figma').closest('dl')!;
    expect(within(detail).getByText('2')).toBeTruthy();
    expect(within(detail).getByText('5')).toBeTruthy();
  });

  it('holt einen Eintrag erst nach Bestätigung zurück und meldet das Ergebnis', async () => {
    const provider = fakeProvider([lostEval]);
    const { onRestored } = setup(provider);
    fireEvent.click(await screen.findByRole('button', { name: /Stand vor dieser Änderung zurückholen/ }));
    expect(provider.restoreHistory).not.toHaveBeenCalled();
    expect(await screen.findByText('Bewertung zurückholen?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Zurückholen' }));
    await waitFor(() => expect(provider.restoreHistory).toHaveBeenCalledWith('proj', { entryId: 'e2' }));
    expect(onRestored).toHaveBeenCalled();
    expect(await screen.findByText('1 Änderung zurückgeholt.')).toBeTruthy();
  });

  it('Zeitpunkt: wählt verlorene Bewertungen vor und holt nur die Auswahl zurück', async () => {
    const snap: HistorySnapshot = {
      at, since: at - 120_000, evaluations: [],
      differences: [
        { evaluatorId: 'K', evaluatedUserId: 'K', then: { s1: 4, s2: 3 }, now: null },
        { evaluatorId: 'M', evaluatedUserId: 'K', then: { s1: 2 }, now: { s1: 5 } },
      ],
    };
    const provider = fakeProvider([lostEval], snap);
    setup(provider);
    const tab = screen.getByRole('tab', { name: 'Zeitpunkt' });
    fireEvent.mouseDown(tab);
    fireEvent.click(tab);
    fireEvent.click(await screen.findByRole('button', { name: 'Anzeigen' }));
    expect(await screen.findByText('fehlt jetzt')).toBeTruthy();
    expect(screen.getByText('Figma 4 · Research 3')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '1 Bewertung zurückholen' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Zurückholen' }));
    await waitFor(() => expect(provider.restoreHistory).toHaveBeenCalledWith('proj', {
      at, pairs: [{ evaluatorId: 'K', evaluatedUserId: 'K' }],
    }));
  });

  it('leerer Verlauf zeigt eine freundliche Erklärung statt einer leeren Fläche', async () => {
    setup(fakeProvider([]));
    expect(await screen.findByText('Noch nichts passiert.')).toBeTruthy();
  });

  it('Fehler beim Laden wird angezeigt, nicht verschluckt', async () => {
    const provider = fakeProvider([]);
    provider.getHistory.mockRejectedValue(new Error('500'));
    setup(provider);
    expect(await screen.findByText(/Verlauf konnte nicht geladen werden/)).toBeTruthy();
  });
});
