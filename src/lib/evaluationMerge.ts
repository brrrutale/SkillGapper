import type { Evaluation, Template, User } from './dataProvider';

/** Eindeutiger Schluessel einer Bewertung: wer bewertet wen. */
export const evaluationKey = (evaluatorId: string, evaluatedUserId: string) =>
  `${evaluatorId}\u0000${evaluatedUserId}`;

const keyOf = (e: Evaluation) => evaluationKey(e.evaluatorId, e.evaluatedUserId);

/**
 * Uebertraegt die lokal geaenderten Bewertungen (`dirtyKeys`) auf den
 * Serverstand. Alles andere bleibt so, wie es auf dem Server liegt — also
 * auch Bewertungen, die andere Personen inzwischen gespeichert haben.
 * Ein geaenderter Schluessel, der lokal fehlt, wurde zurueckgesetzt und
 * wird deshalb auch auf dem Server entfernt.
 */
export function applyLocalChanges(
  server: Evaluation[],
  local: Evaluation[],
  dirtyKeys: ReadonlySet<string>
): Evaluation[] {
  const localByKey = new Map(local.map(e => [keyOf(e), e]));
  const merged = server
    .filter(e => !dirtyKeys.has(keyOf(e)) || localByKey.has(keyOf(e)))
    .map(e => (dirtyKeys.has(keyOf(e)) ? localByKey.get(keyOf(e))! : e));
  const present = new Set(merged.map(keyOf));
  for (const key of dirtyKeys) {
    const e = localByKey.get(key);
    if (e && !present.has(key)) merged.push(e);
  }
  return merged;
}

/**
 * Entfernt Bewertungen von Personen, die es nicht mehr gibt, und Werte fuer
 * geloeschte Skills. Ersetzt das fruehere Mitschicken der kompletten lokalen
 * Liste beim Speichern in den Einstellungen.
 */
export function pruneToProject(
  evaluations: Evaluation[],
  users: User[],
  template: Template
): Evaluation[] {
  const userIds = new Set(users.map(u => u.id));
  const skillIds = new Set(template.skills.map(s => s.id));
  return evaluations
    .filter(e => userIds.has(e.evaluatorId) && userIds.has(e.evaluatedUserId))
    .map(e => {
      const skills = Object.fromEntries(
        Object.entries(e.skills).filter(([id]) => skillIds.has(id))
      );
      return Object.keys(skills).length === Object.keys(e.skills).length ? e : { ...e, skills };
    });
}
