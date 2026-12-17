import type { EvaluationHistoryEntry, HistoryEntry, ProjectChangeSummary } from './dataProvider';

/** Name einer Person oder Kompetenz — auch wenn es sie nicht mehr gibt. */
export type NameLookup = (id: string) => string;

export function buildNameLookup(
  current: Array<{ id: string; name: string }>,
  entries: HistoryEntry[],
  kind: 'users' | 'skills',
  fallback: string
): NameLookup {
  const names = new Map<string, string>();
  // Aus dem Verlauf zuerst, damit aktuelle Namen gewinnen.
  for (const e of entries) {
    if (e.kind !== 'project') continue;
    const s = e.summary;
    const lists = kind === 'users'
      ? [s.usersAdded, s.usersRemoved, s.usersChanged]
      : [s.skillsAdded, s.skillsRemoved];
    for (const list of lists) for (const r of list || []) if (r.name) names.set(r.id, r.name);
  }
  for (const c of current) names.set(c.id, c.name);
  return (id: string) => names.get(id) || fallback;
}

/** "Anna → Xenia" oder "Anna · Selbsteinschätzung". */
export function pairLabel(evaluatorId: string, evaluatedUserId: string, userName: NameLookup): string {
  if (evaluatorId === evaluatedUserId) return `${userName(evaluatorId)} · Selbsteinschätzung`;
  return `${userName(evaluatorId)} → ${userName(evaluatedUserId)}`;
}

export interface SkillChange {
  skillId: string;
  before: number | undefined;
  after: number | undefined;
}

export function skillChanges(
  before: Record<string, number> | null,
  after: Record<string, number> | null
): SkillChange[] {
  const ids = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...ids]
    .map(skillId => ({ skillId, before: before?.[skillId], after: after?.[skillId] }))
    .filter(c => c.before !== c.after);
}

/** Ein Satz, der sagt, was passiert ist. */
export function describeEvaluationEntry(e: EvaluationHistoryEntry): string {
  if (e.source === 'restore') return 'Wiederhergestellt';
  if (e.before == null) return 'Neu bewertet';
  if (e.after == null) return 'Zurückgesetzt';
  const n = skillChanges(e.before, e.after).length;
  return n === 1 ? '1 Wert geändert' : `${n} Werte geändert`;
}

const names = (list?: Array<{ name: string }>) => (list || []).map(r => r.name).join(', ');

export function describeProjectEntry(s: ProjectChangeSummary): string[] {
  const lines: string[] = [];
  if (s.deleted) lines.push('Projekt gelöscht');
  if (s.name) lines.push(`Umbenannt: ${s.name.before ?? '–'} → ${s.name.after ?? '–'}`);
  if (s.usersRemoved?.length) lines.push(`Person entfernt: ${names(s.usersRemoved)}`);
  if (s.usersAdded?.length) lines.push(`Person hinzugefügt: ${names(s.usersAdded)}`);
  if (s.usersChanged?.length) lines.push(`Person geändert: ${names(s.usersChanged)}`);
  if (s.skillsRemoved?.length) lines.push(`Kompetenz entfernt: ${names(s.skillsRemoved)}`);
  if (s.skillsAdded?.length) lines.push(`Kompetenz hinzugefügt: ${names(s.skillsAdded)}`);
  if (s.templateOther) lines.push('Einstellungen geändert');
  if (s.passwordChanged) lines.push('Passwort geändert');
  return lines.length ? lines : ['Projekt geändert'];
}

/** Lässt sich dieser Eintrag sinnvoll zurückholen? */
export function canRestore(e: HistoryEntry): boolean {
  if (e.kind === 'evaluation') return true;
  const s = e.summary;
  return !!(s.name || s.usersRemoved?.length || s.usersChanged?.length
    || s.skillsRemoved?.length || s.templateOther);
}

export function formatRating(v: number | undefined): string {
  if (v === undefined) return '–';
  if (v < 0) return 'k. A.';
  return String(v);
}

const DAY = 24 * 60 * 60 * 1000;

export function dayLabel(at: number, now: number = Date.now()): string {
  const d = new Date(at);
  const startOf = (t: number) => { const x = new Date(t); x.setHours(0, 0, 0, 0); return x.getTime(); };
  const diff = Math.round((startOf(now) - startOf(at)) / DAY);
  if (diff === 0) return 'Heute';
  if (diff === 1) return 'Gestern';
  return d.toLocaleDateString('de-CH', { weekday: 'short', day: 'numeric', month: 'long', year: diff > 300 ? 'numeric' : undefined });
}

export function timeLabel(at: number): string {
  return new Date(at).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' });
}

export function groupByDay<T extends { at: number }>(items: T[], now: number = Date.now()): Array<{ label: string; items: T[] }> {
  const groups: Array<{ label: string; items: T[] }> = [];
  for (const item of items) {
    const label = dayLabel(item.at, now);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

/** Wert für <input type="datetime-local"> in lokaler Zeit. */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromLocalInput(value: string): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}
