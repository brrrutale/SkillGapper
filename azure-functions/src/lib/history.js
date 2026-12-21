/**
 * history.js — Versionsverlauf.
 *
 * Jede Aenderung an Bewertungen und am Projekt (Name, Personen, Kompetenzen)
 * wird zusaetzlich als eigener, unveraenderlicher Eintrag abgelegt:
 * wann, was, Stand vorher, Stand nachher. Eintraege werden nur angelegt
 * (`items.create`), nie ueberschrieben oder geloescht.
 *
 * Warum vorher UND nachher: Faellt das Schreiben eines Eintrags einmal aus,
 * steht der Wert trotzdem im Verlauf — spaetestens als "vorher" der
 * naechsten Aenderung. Kein Stand kann so unbemerkt verschwinden.
 *
 * Ablage: gleicher Container, eigene logische Partition pro Projekt
 * (`TeamId = "history:<projectId>"`). Projektliste (Partition `default`) und
 * Bewertungs-Overlay (Partition `evals:<projectId>`) sehen diese Dokumente
 * nie — auch keine aeltere API-Version nach einem Rollback.
 *
 * Wiederherstellen schreibt ueber die normalen Wege (Overlay-Dokumente,
 * Projekt-Update) und erzeugt dabei selbst wieder Verlaufseintraege.
 * Ein Wiederherstellen laesst sich also auch wieder rueckgaengig machen.
 */

import crypto from 'node:crypto';
import { pairKey } from './evaluations.js';

export const HISTORY_LIMITS = {
    pageSize: 200,
    maxPageSize: 1000
};

/** Logische Partition fuer den Verlauf eines Projekts. */
export function historyPartition(projectId) {
    return `history:${projectId}`;
}

/** JSON mit sortierten Schluesseln — fuer Vergleiche unabhaengig von der Reihenfolge. */
export function stableStringify(value) {
    if (value === undefined) return 'null';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function sameJson(a, b) {
    return stableStringify(a) === stableStringify(b);
}

function entryId(at, seq) {
    // Zeit vorne, damit die IDs grob chronologisch sortieren; Zufall hinten,
    // damit zwei Requests in derselben Millisekunde nie kollidieren.
    return `${String(at).padStart(13, '0')}-${String(seq).padStart(4, '0')}-${crypto.randomBytes(4).toString('hex')}`;
}

function baseEntry(projectId, kind, meta, seq) {
    const at = meta.at || Date.now();
    return {
        id: entryId(at, seq),
        TeamId: historyPartition(projectId),
        docType: 'history',
        projectId,
        kind,
        at,
        seq,
        source: meta.source || 'save',
        ...(meta.restoredFrom ? { restoredFrom: meta.restoredFrom } : {})
    };
}

function evalMap(list) {
    const m = new Map();
    for (const e of list || []) {
        if (!e || typeof e !== 'object') continue;
        m.set(pairKey(e.evaluatorId, e.evaluatedUserId), e);
    }
    return m;
}

/**
 * Verlaufseintraege fuer alle Paare, deren Bewertung sich zwischen `before`
 * und `after` (je die Sicht, die der Client bekommt) unterscheidet.
 * `onlyPairs` (Set von pairKeys) begrenzt auf die Paare, die dieser Request
 * wirklich geschrieben hat — gleichzeitige Saves anderer Personen werden so
 * nicht diesem Request zugeschrieben.
 */
export function evaluationEntries(projectId, before, after, meta = {}, onlyPairs = null) {
    const b = evalMap(before);
    const a = evalMap(after);
    const keys = new Set([...b.keys(), ...a.keys()]);
    const at = meta.at || Date.now();
    const entries = [];
    for (const key of keys) {
        if (onlyPairs && !onlyPairs.has(key)) continue;
        const prev = b.get(key);
        const next = a.get(key);
        const prevSkills = prev ? prev.skills || {} : null;
        const nextSkills = next ? next.skills || {} : null;
        if (sameJson(prevSkills, nextSkills)) continue;
        const ref = prev || next;
        entries.push({
            ...baseEntry(projectId, 'evaluation', { ...meta, at }, entries.length),
            evaluatorId: ref.evaluatorId,
            evaluatedUserId: ref.evaluatedUserId,
            before: prevSkills,
            after: nextSkills
        });
    }
    return entries;
}

const PROJECT_FIELDS = ['name', 'users', 'template'];

/** Ein Eintrag fuer geaenderte Projektfelder (ohne Bewertungen, ohne Passwort-Hash). */
export function projectEntry(projectId, existing, next, meta = {}) {
    const changes = {};
    for (const f of PROJECT_FIELDS) {
        const prev = existing ? existing[f] : undefined;
        const cur = next ? next[f] : undefined;
        if (!sameJson(prev ?? null, cur ?? null)) {
            changes[f] = { before: prev ?? null, after: cur ?? null };
        }
    }
    const extra = {};
    if (meta.passwordChanged) extra.passwordChanged = true;
    if (meta.deleted) extra.deleted = true;
    if (Object.keys(changes).length === 0 && Object.keys(extra).length === 0) return null;
    return {
        ...baseEntry(projectId, 'project', meta, 0),
        changes,
        ...extra
    };
}

/**
 * Legt Eintraege an. Ein Fehler hier darf die eigentliche Aenderung nicht
 * scheitern lassen (die ist schon gespeichert) — er wird aber laut geloggt.
 */
export async function recordHistory(container, context, entries) {
    if (!entries || entries.length === 0) return { written: 0, failed: 0 };
    const CHUNK = 20;
    let failed = 0;
    for (let i = 0; i < entries.length; i += CHUNK) {
        const results = await Promise.allSettled(
            entries.slice(i, i + CHUNK).map(e => createWithRetry(container, e)));
        for (const r of results) {
            if (r.status === 'rejected') {
                failed++;
                const msg = r.reason && r.reason.message ? r.reason.message : String(r.reason);
                if (context && context.error) context.error(`HISTORY_WRITE_FAILED ${msg}`);
            }
        }
    }
    return { written: entries.length - failed, failed };
}

async function createWithRetry(container, entry) {
    try {
        await container.items.create(entry);
    } catch (e) {
        if (e && e.code === 409) return; // gibt es schon — nichts zu tun
        await container.items.create(entry);
    }
}

/** Alle Eintraege eines Projekts, aelteste zuerst. */
export async function loadHistory(container, projectId) {
    const { resources } = await container.items.query(
        { query: 'SELECT * FROM c' },
        { partitionKey: historyPartition(projectId) }
    ).fetchAll();
    return (resources || [])
        .filter(d => d && d.docType === 'history')
        .sort(compareEntries);
}

export function compareEntries(a, b) {
    return (a.at - b.at) || ((a.seq || 0) - (b.seq || 0)) || String(a.id).localeCompare(String(b.id));
}

/** Kurzfassung eines Projekt-Eintrags fuer die Liste (ohne grosse Blobs). */
export function summarizeProjectEntry(entry) {
    const s = {};
    const c = entry.changes || {};
    if (c.name) s.name = { before: c.name.before, after: c.name.after };
    if (c.users) {
        const before = new Map((c.users.before || []).map(u => [u.id, u]));
        const after = new Map((c.users.after || []).map(u => [u.id, u]));
        s.usersAdded = [...after.values()].filter(u => !before.has(u.id)).map(u => ({ id: u.id, name: u.name }));
        s.usersRemoved = [...before.values()].filter(u => !after.has(u.id)).map(u => ({ id: u.id, name: u.name }));
        s.usersChanged = [...after.values()]
            .filter(u => before.has(u.id) && !sameJson(before.get(u.id), u))
            .map(u => ({ id: u.id, name: u.name }));
    }
    if (c.template) {
        const skillsOf = t => (t && Array.isArray(t.skills) ? t.skills : []);
        const before = new Map(skillsOf(c.template.before).map(k => [k.id, k]));
        const after = new Map(skillsOf(c.template.after).map(k => [k.id, k]));
        s.skillsAdded = [...after.values()].filter(k => !before.has(k.id)).map(k => ({ id: k.id, name: k.name }));
        s.skillsRemoved = [...before.values()].filter(k => !after.has(k.id)).map(k => ({ id: k.id, name: k.name }));
        const { skills: _a, ...restBefore } = c.template.before || {};
        const { skills: _b, ...restAfter } = c.template.after || {};
        const renamedOrMoved = !sameJson(skillsOf(c.template.before).filter(k => after.has(k.id)),
                                         skillsOf(c.template.after).filter(k => before.has(k.id)));
        s.templateOther = renamedOrMoved || !sameJson(restBefore, restAfter);
    }
    if (entry.passwordChanged) s.passwordChanged = true;
    if (entry.deleted) s.deleted = true;
    return s;
}

/** Listen-Darstellung: Bewertungen vollstaendig, Projekt-Eintraege zusammengefasst. */
export function publicEntry(entry) {
    const common = {
        id: entry.id, at: entry.at, kind: entry.kind, source: entry.source,
        ...(entry.restoredFrom ? { restoredFrom: entry.restoredFrom } : {})
    };
    if (entry.kind === 'evaluation') {
        return {
            ...common,
            evaluatorId: entry.evaluatorId,
            evaluatedUserId: entry.evaluatedUserId,
            before: entry.before,
            after: entry.after
        };
    }
    return { ...common, summary: summarizeProjectEntry(entry) };
}

/**
 * Bewertungen zum Zeitpunkt `at`, rekonstruiert aus dem aktuellen Stand und
 * dem Verlauf. Pro Paar gilt:
 *   - letzter Eintrag bis `at`        → dessen "nachher"
 *   - sonst erster Eintrag nach `at`  → dessen "vorher"
 *   - sonst (nie geaendert)           → aktueller Stand
 * Verlaesslich fuer Zeitpunkte ab Beginn des Verlaufs.
 */
export function evaluationsAt(entries, current, at) {
    const byPair = new Map();
    for (const e of entries) {
        if (e.kind !== 'evaluation') continue;
        const key = pairKey(e.evaluatorId, e.evaluatedUserId);
        if (!byPair.has(key)) byPair.set(key, []);
        byPair.get(key).push(e);
    }
    const result = evalMap(current);
    for (const [key, list] of byPair) {
        list.sort(compareEntries);
        let value;
        const lastBefore = [...list].reverse().find(e => e.at <= at);
        if (lastBefore) value = lastBefore.after;
        else value = list[0].before;
        if (value == null) {
            result.delete(key);
        } else {
            const ref = list[0];
            result.set(key, { evaluatorId: ref.evaluatorId, evaluatedUserId: ref.evaluatedUserId, skills: value });
        }
    }
    return [...result.values()];
}

/** Paare, die sich zwischen zwei Staenden unterscheiden. */
export function diffStates(then, now) {
    const t = evalMap(then);
    const n = evalMap(now);
    const out = [];
    for (const key of new Set([...t.keys(), ...n.keys()])) {
        const a = t.get(key);
        const b = n.get(key);
        const thenSkills = a ? a.skills || {} : null;
        const nowSkills = b ? b.skills || {} : null;
        if (sameJson(thenSkills, nowSkills)) continue;
        const ref = a || b;
        out.push({ evaluatorId: ref.evaluatorId, evaluatedUserId: ref.evaluatedUserId, then: thenSkills, now: nowSkills });
    }
    return out;
}

/** Wandelt Zielwerte pro Paar in `{ set, remove }` fuer applyEvaluationChanges um. */
export function changesToReach(targets) {
    const set = [];
    const remove = [];
    for (const t of targets) {
        if (t.skills == null) remove.push({ evaluatorId: t.evaluatorId, evaluatedUserId: t.evaluatedUserId });
        else set.push({ evaluatorId: t.evaluatorId, evaluatedUserId: t.evaluatedUserId, skills: t.skills });
    }
    return { set, remove };
}

/**
 * Plant das Wiederherstellen eines Projekt-Eintrags, ohne spaetere
 * Aenderungen zu ueberschreiben:
 *   - Personen, die dieser Eintrag entfernt hat, kommen zurueck
 *     (wenn es sie aktuell nicht gibt). Alle anderen bleiben, wie sie sind.
 *   - Kompetenzen ebenso, samt ihrem Zielwert.
 *   - Personen/Kompetenzen, die dieser Eintrag geaendert hat (z. B.
 *     umbenannt), bekommen den alten Stand nur, wenn sie seither niemand
 *     mehr angefasst hat.
 *   - Der Projektname nur, wenn er seither nicht wieder geaendert wurde.
 * Liefert die neuen Felder oder null, wenn nichts zu tun ist.
 */
export function planProjectRestore(entry, current) {
    const c = entry.changes || {};
    const patch = {};

    if (c.name && current.name === c.name.after && c.name.before != null) {
        patch.name = c.name.before;
    }

    if (c.users) {
        const before = c.users.before || [];
        const afterById = new Map((c.users.after || []).map(u => [u.id, u]));
        const users = [...(current.users || [])];
        const curIndex = new Map(users.map((u, i) => [u.id, i]));
        let changed = false;
        before.forEach((u, pos) => {
            if (!curIndex.has(u.id)) {
                if (afterById.has(u.id)) return; // spaeter von jemand anderem entfernt — nicht anfassen
                users.splice(Math.min(pos, users.length), 0, u);
                users.forEach((x, i) => curIndex.set(x.id, i));
                changed = true;
            } else if (afterById.has(u.id) && !sameJson(u, afterById.get(u.id))
                       && sameJson(users[curIndex.get(u.id)], afterById.get(u.id))) {
                users[curIndex.get(u.id)] = u;
                changed = true;
            }
        });
        if (changed) patch.users = users;
    }

    if (c.template) {
        const tb = c.template.before || {};
        const ta = c.template.after || {};
        const beforeSkills = Array.isArray(tb.skills) ? tb.skills : [];
        const afterById = new Map((Array.isArray(ta.skills) ? ta.skills : []).map(k => [k.id, k]));
        const template = { ...(current.template || {}) };
        const skills = [...(Array.isArray(template.skills) ? template.skills : [])];
        const curIndex = new Map(skills.map((k, i) => [k.id, i]));
        const targets = { ...(template.targetValues || {}) };
        let changed = false;
        beforeSkills.forEach((k, pos) => {
            if (!curIndex.has(k.id)) {
                if (afterById.has(k.id)) return;
                skills.splice(Math.min(pos, skills.length), 0, k);
                skills.forEach((x, i) => curIndex.set(x.id, i));
                const tv = tb.targetValues && tb.targetValues[k.id];
                if (tv != null && targets[k.id] == null) targets[k.id] = tv;
                changed = true;
            } else if (afterById.has(k.id) && !sameJson(k, afterById.get(k.id))
                       && sameJson(skills[curIndex.get(k.id)], afterById.get(k.id))) {
                skills[curIndex.get(k.id)] = k;
                changed = true;
            }
        });
        // Uebrige Template-Einstellungen (Stufen, Anzeige) nur, wenn sie
        // seither niemand mehr geaendert hat.
        for (const key of ['ratingLevels', 'displaySettings']) {
            if (!sameJson(tb[key] ?? null, ta[key] ?? null) && sameJson(template[key] ?? null, ta[key] ?? null)) {
                if (tb[key] === undefined) delete template[key];
                else template[key] = tb[key];
                changed = true;
            }
        }
        if (changed) {
            template.skills = skills;
            if (Object.keys(targets).length > 0 || template.targetValues) template.targetValues = targets;
            patch.template = template;
        }
    }

    return Object.keys(patch).length > 0 ? patch : null;
}
