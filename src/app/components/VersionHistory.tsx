import { useCallback, useEffect, useMemo, useState } from 'react';
import { RotateCcw, ChevronRight } from 'lucide-react';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from './ui/alert-dialog';
import { cn } from './ui/utils';
import {
  dataProvider as defaultProvider,
  type DataProvider, type HistoryEntry, type HistorySnapshot, type RestoreResult,
  type Skill, type User, type EvaluationDifference,
} from '@/lib/dataProvider';
import {
  buildNameLookup, canRestore, describeEvaluationEntry, describeProjectEntry, formatRating,
  fromLocalInput, groupByDay, pairLabel, skillChanges, timeLabel, toLocalInput,
} from '@/lib/historyFormat';

type HistoryApi = Pick<DataProvider, 'getHistory' | 'getHistorySnapshot' | 'restoreHistory'>;

interface VersionHistoryProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  users: User[];
  skills: Skill[];
  /** Wird nach jedem Wiederherstellen mit dem frischen Serverstand aufgerufen. */
  onRestored: (result: RestoreResult) => void;
  provider?: HistoryApi;
}

type Pending =
  | { type: 'entry'; entry: HistoryEntry }
  | { type: 'snapshot'; at: number; pairs: EvaluationDifference[] };

const pairId = (d: { evaluatorId: string; evaluatedUserId: string }) => `${d.evaluatorId}\u0000${d.evaluatedUserId}`;
const dateTimeLabel = (at: number) =>
  new Date(at).toLocaleString('de-CH', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

/**
 * Versionsverlauf: jede gespeicherte Änderung ansehen und einzeln oder
 * für einen Zeitpunkt zurückholen. Zurückholen überschreibt nie etwas,
 * das nicht ausgewählt ist, und landet selbst wieder im Verlauf.
 */
export function VersionHistory({
  open, onOpenChange, projectId, users, skills, onRestored, provider = defaultProvider,
}: VersionHistoryProps) {
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [since, setSince] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<Pending | null>(null);
  const [restoring, setRestoring] = useState(false);

  const [atInput, setAtInput] = useState(() => toLocalInput(Date.now() - 60 * 60 * 1000));
  const [snapshot, setSnapshot] = useState<HistorySnapshot | null>(null);
  const [snapLoading, setSnapLoading] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const userName = useMemo(() => buildNameLookup(users, entries, 'users', 'Entfernte Person'), [users, entries]);
  const skillName = useMemo(() => buildNameLookup(skills, entries, 'skills', 'Entfernte Kompetenz'), [skills, entries]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await provider.getHistory(projectId);
      setEntries(page.entries);
      setCursor(page.nextCursor);
      setSince(page.since);
    } catch {
      setError('Der Verlauf konnte nicht geladen werden. Bitte später nochmals versuchen.');
    } finally {
      setLoading(false);
    }
  }, [provider, projectId]);

  useEffect(() => {
    if (open) {
      setNotice(null);
      load();
    }
  }, [open, load]);

  const loadMore = async () => {
    if (!cursor) return;
    setLoading(true);
    try {
      const page = await provider.getHistory(projectId, { cursor });
      setEntries(prev => [...prev, ...page.entries]);
      setCursor(page.nextCursor);
    } catch {
      setError('Weitere Einträge konnten nicht geladen werden.');
    } finally {
      setLoading(false);
    }
  };

  const showSnapshot = async (at: number | null) => {
    if (at == null) return;
    setSnapLoading(true);
    setError(null);
    try {
      const snap = await provider.getHistorySnapshot(projectId, at);
      setSnapshot(snap);
      // Vorauswahl: was damals da war und jetzt fehlt — der typische Datenverlust.
      setSelected(new Set(snap.differences.filter(d => d.now == null).map(pairId)));
    } catch {
      setError('Der Stand für diesen Zeitpunkt konnte nicht geladen werden.');
    } finally {
      setSnapLoading(false);
    }
  };

  const confirmRestore = async () => {
    if (!pending) return;
    setRestoring(true);
    setError(null);
    try {
      const result = pending.type === 'entry'
        ? await provider.restoreHistory(projectId, { entryId: pending.entry.id })
        : await provider.restoreHistory(projectId, {
            at: pending.at,
            pairs: pending.pairs.map(({ evaluatorId, evaluatedUserId }) => ({ evaluatorId, evaluatedUserId })),
          });
      onRestored(result);
      setNotice(result.restored === 0
        ? 'Nichts zu tun: dieser Stand gilt bereits.'
        : result.restored === 1 ? '1 Änderung zurückgeholt.' : `${result.restored} Änderungen zurückgeholt.`);
      setPending(null);
      await load();
      if (snapshot) await showSnapshot(snapshot.at);
    } catch {
      setError('Zurückholen hat nicht geklappt. Es wurde nichts verändert, bitte nochmals versuchen.');
      setPending(null);
    } finally {
      setRestoring(false);
    }
  };

  const toggleExpanded = (id: string) =>
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });

  const selectedDiffs = snapshot ? snapshot.differences.filter(d => selected.has(pairId(d))) : [];
  const allSelected = !!snapshot && snapshot.differences.length > 0 && selectedDiffs.length === snapshot.differences.length;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-xl">
        <SheetHeader className="gap-1.5 px-6 pb-4 pt-6">
          <SheetTitle className="text-xl">Versionsverlauf</SheetTitle>
          <SheetDescription className="max-w-prose leading-relaxed">
            Jede gespeicherte Änderung bleibt hier erhalten. Zurückholen betrifft nur, was du auswählst.
          </SheetDescription>
        </SheetHeader>

        <Tabs defaultValue="changes" className="min-h-0 flex-1 gap-0">
          <div className="px-6">
            <TabsList className="w-full">
              <TabsTrigger value="changes">Änderungen</TabsTrigger>
              <TabsTrigger value="snapshot">Zeitpunkt</TabsTrigger>
            </TabsList>
          </div>

          {(notice || error) && (
            <p
              role="status"
              aria-live="polite"
              className={cn('mx-6 mt-4 rounded-md px-3 py-2 text-sm',
                error ? 'bg-destructive/10 text-destructive' : 'bg-secondary text-foreground')}
            >
              {error || notice}
            </p>
          )}

          {/* ── Änderungen ─────────────────────────────────────────── */}
          <TabsContent value="changes" className="min-h-0 overflow-y-auto px-6 pb-10 pt-2">
            {loading && entries.length === 0 && <p className="py-10 text-sm text-muted-foreground">Lädt …</p>}
            {!loading && !error && entries.length === 0 && <EmptyState />}

            {groupByDay(entries).map(group => (
              <section key={group.label} className="mt-6">
                <h3 className="mb-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">{group.label}</h3>
                <ul className="divide-y divide-border">
                  {group.items.map(entry => {
                    const isOpen = expanded.has(entry.id);
                    const detailId = `history-detail-${entry.id}`;
                    return (
                      <li key={entry.id} className="grid grid-cols-[3rem_1fr_auto] items-start gap-x-4 py-3">
                        <time className="pt-0.5 text-xs tabular-nums text-muted-foreground" dateTime={new Date(entry.at).toISOString()}>
                          {timeLabel(entry.at)}
                        </time>

                        {entry.kind === 'evaluation' ? (
                          <div className="min-w-0">
                            <button
                              type="button"
                              onClick={() => toggleExpanded(entry.id)}
                              aria-expanded={isOpen}
                              aria-controls={detailId}
                              className="group flex w-full items-start gap-1 text-left"
                            >
                              <ChevronRight className={cn('mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-90')} />
                              <span className="min-w-0">
                                <span className="block truncate text-sm font-medium">{pairLabel(entry.evaluatorId, entry.evaluatedUserId, userName)}</span>
                                <span className="block text-xs text-muted-foreground">{describeEvaluationEntry(entry)}</span>
                              </span>
                            </button>
                            {isOpen && (
                              <dl id={detailId} className="ml-5 mt-2 grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-xs">
                                {skillChanges(entry.before, entry.after).map(c => (
                                  <div key={c.skillId} className="contents">
                                    <dt className="truncate text-muted-foreground">{skillName(c.skillId)}</dt>
                                    <dd className="tabular-nums">
                                      <span className="text-muted-foreground line-through decoration-1">{formatRating(c.before)}</span>
                                      <span className="px-1.5 text-muted-foreground">→</span>
                                      <span className="font-medium">{formatRating(c.after)}</span>
                                    </dd>
                                  </div>
                                ))}
                              </dl>
                            )}
                          </div>
                        ) : (
                          <div className="min-w-0">
                            <span className="block text-sm font-medium">Projekt</span>
                            {describeProjectEntry(entry.summary).map(line => (
                              <span key={line} className="block text-xs text-muted-foreground">{line}</span>
                            ))}
                          </div>
                        )}

                        {canRestore(entry) ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-muted-foreground hover:text-foreground"
                            onClick={() => setPending({ type: 'entry', entry })}
                            aria-label={`Stand vor dieser Änderung zurückholen (${timeLabel(entry.at)})`}
                          >
                            <RotateCcw />
                            <span className="hidden sm:inline">Zurückholen</span>
                          </Button>
                        ) : <span />}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}

            {cursor && (
              <div className="mt-6">
                <Button variant="outline" size="sm" onClick={loadMore} disabled={loading}>Ältere laden</Button>
              </div>
            )}
          </TabsContent>

          {/* ── Zeitpunkt ──────────────────────────────────────────── */}
          <TabsContent value="snapshot" className="flex min-h-0 flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6 pt-6">
              <form
                className="flex items-end gap-2"
                onSubmit={e => { e.preventDefault(); showSnapshot(fromLocalInput(atInput)); }}
              >
                <label className="flex-1 space-y-1.5">
                  <span className="block text-xs font-medium text-muted-foreground">Stand vom</span>
                  <Input type="datetime-local" value={atInput} onChange={e => setAtInput(e.target.value)} />
                </label>
                <Button type="submit" variant="outline" disabled={snapLoading || !atInput}>Anzeigen</Button>
              </form>

              <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
                {[
                  { label: 'Vor 1 Stunde', at: Date.now() - 60 * 60 * 1000 },
                  { label: 'Heute früh', at: new Date().setHours(0, 0, 0, 0) },
                  { label: 'Gestern', at: new Date().setHours(0, 0, 0, 0) - 24 * 60 * 60 * 1000 },
                ].map(p => (
                  <button
                    key={p.label}
                    type="button"
                    className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                    onClick={() => { setAtInput(toLocalInput(p.at)); showSnapshot(p.at); }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <p className="mt-6 text-xs leading-relaxed text-muted-foreground">
                {since
                  ? `Aufgezeichnet seit ${dateTimeLabel(since)}. Für frühere Zeitpunkte gilt der älteste bekannte Stand.`
                  : 'Noch nichts aufgezeichnet. Der Verlauf beginnt mit der nächsten gespeicherten Änderung.'}
              </p>

              {snapshot && (
                <section className="mt-8">
                  {snapshot.differences.length === 0 ? (
                    <p className="text-sm text-muted-foreground">Seit {dateTimeLabel(snapshot.at)} hat sich an den Bewertungen nichts geändert.</p>
                  ) : (
                    <>
                      <label className="flex items-center gap-3 border-b border-border pb-3 text-xs text-muted-foreground">
                        <Checkbox
                          checked={allSelected}
                          onCheckedChange={v => setSelected(v ? new Set(snapshot.differences.map(pairId)) : new Set())}
                          aria-label="Alle auswählen"
                        />
                        {snapshot.differences.length === 1 ? '1 Bewertung' : `${snapshot.differences.length} Bewertungen`} anders als am {dateTimeLabel(snapshot.at)}
                      </label>
                      <ul className="divide-y divide-border">
                        {snapshot.differences.map(d => {
                          const id = pairId(d);
                          return (
                            <li key={id}>
                              <label className="grid cursor-pointer grid-cols-[auto_1fr_auto] items-start gap-x-3 py-3">
                                <Checkbox
                                  className="mt-0.5"
                                  checked={selected.has(id)}
                                  onCheckedChange={v => setSelected(prev => {
                                    const next = new Set(prev);
                                    if (v) next.add(id); else next.delete(id);
                                    return next;
                                  })}
                                />
                                <span className="min-w-0">
                                  <span className="block truncate text-sm font-medium">{pairLabel(d.evaluatorId, d.evaluatedUserId, userName)}</span>
                                  <span className="block text-xs text-muted-foreground">
                                    {d.then == null ? 'Damals noch keine Bewertung'
                                      : skillChanges(d.now, d.then).map(c => `${skillName(c.skillId)} ${formatRating(c.after)}`).join(' · ')}
                                  </span>
                                </span>
                                <span className={cn('text-xs', d.now == null ? 'text-destructive' : 'text-muted-foreground')}>
                                  {d.now == null ? 'fehlt jetzt' : d.then == null ? 'neu seither' : 'geändert'}
                                </span>
                              </label>
                            </li>
                          );
                        })}
                      </ul>
                    </>
                  )}
                </section>
              )}
            </div>

            {snapshot && snapshot.differences.length > 0 && (
              <div className="border-t border-border px-6 py-4">
                <Button
                  className="w-full sm:w-auto"
                  disabled={selectedDiffs.length === 0}
                  onClick={() => setPending({ type: 'snapshot', at: snapshot.at, pairs: selectedDiffs })}
                >
                  <RotateCcw />
                  {selectedDiffs.length === 1 ? '1 Bewertung zurückholen' : `${selectedDiffs.length} Bewertungen zurückholen`}
                </Button>
              </div>
            )}
          </TabsContent>
        </Tabs>

        <AlertDialog open={!!pending} onOpenChange={o => { if (!o && !restoring) setPending(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{confirmTitle(pending)}</AlertDialogTitle>
              <AlertDialogDescription className="leading-relaxed">
                {pending && confirmText(pending, userName)}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={restoring}>Abbrechen</AlertDialogCancel>
              <AlertDialogAction onClick={e => { e.preventDefault(); confirmRestore(); }} disabled={restoring}>
                {restoring ? 'Wird zurückgeholt …' : 'Zurückholen'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </SheetContent>
    </Sheet>
  );
}

function confirmTitle(p: Pending | null): string {
  if (!p) return '';
  if (p.type === 'snapshot') return p.pairs.length === 1 ? '1 Bewertung zurückholen?' : `${p.pairs.length} Bewertungen zurückholen?`;
  return p.entry.kind === 'evaluation' ? 'Bewertung zurückholen?' : 'Änderung zurückholen?';
}

function confirmText(p: Pending, userName: (id: string) => string): string {
  const tail = ' Alles andere bleibt, wie es ist. Auch das Zurückholen landet im Verlauf und lässt sich wieder rückgängig machen.';
  if (p.type === 'snapshot') {
    return `Die ausgewählten Bewertungen bekommen den Stand vom ${dateTimeLabel(p.at)}.${tail}`;
  }
  const e = p.entry;
  if (e.kind === 'evaluation') {
    return `„${pairLabel(e.evaluatorId, e.evaluatedUserId, userName)}“ bekommt den Stand von vor ${timeLabel(e.at)} Uhr.${tail}`;
  }
  return 'Entfernte Personen und Kompetenzen kommen zurück, Personen samt ihren Bewertungen. Was seither dazugekommen oder geändert worden ist, bleibt. Ungespeicherte Änderungen in den Einstellungen werden dabei verworfen.';
}

/**
 * Leerer Verlauf. Die Zeichnung ist absichtlich mit zittriger Hand gemacht —
 * eine Sanduhr, die sich nicht ganz entscheiden kann, ob sie läuft.
 */
function EmptyState() {
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center">
      <svg
        width="112" height="121" viewBox="0 0 96 104" fill="none" aria-hidden="true"
        className="text-muted-foreground"
        stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"
      >
        {/* Deckel und Boden, leicht schief */}
        <path d="M22 13c12-1.5 38-2.2 52 .6" />
        <path d="M21 91.5c15 1.8 37 1.2 53-.9" />
        {/* Glaskörper, zweimal nachgezogen */}
        <path d="M27 14c-1 16 8 27 19 34.5C35 56 26.5 70 28 90.5" />
        <path d="M69 14.5c1.2 15-6.8 26.5-18.6 34 11.8 8 19.4 21 18.1 41.5" />
        <path d="M28.5 15.5c.5 13 7 24 17 32" opacity=".45" />
        {/* Sand oben, ein trauriger Rest */}
        <path d="M36 35c6 3 17 3.4 24-.4" />
        {/* der eine Sandfaden */}
        <path d="M48 49c.4 6-.6 12 .2 19" strokeDasharray="1.5 3.5" />
        {/* Sandhaufen unten */}
        <path d="M33 88c4-9 9-13.5 15-14 6.5.6 11 5 15 13.5" />
        {/* Bewegungsstriche, die nichts bewegen */}
        <path d="M80 30c3 2 4.4 5 4.6 8.5" opacity=".6" />
        <path d="M14 66c-2.6 2.6-3.6 5.4-3.4 9" opacity=".6" />
      </svg>
      <p className="mt-6 text-sm font-medium">Noch nichts passiert.</p>
      <p className="mt-1 max-w-[18rem] text-xs leading-relaxed text-muted-foreground">
        Sobald jemand speichert, landet hier jede Änderung. Diesmal wirklich.
      </p>
    </div>
  );
}
