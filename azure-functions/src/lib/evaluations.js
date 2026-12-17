/**
 * evaluations.js
 *
 * Bewertungen als eigene Dokumente ("Overlay") neben dem Projekt-Dokument.
 *
 * Warum: Frueher lagen alle Bewertungen eines Projekts im Array
 * `evaluations` des Projekt-Dokuments. Jeder Speichern-Klick musste dieses
 * eine Dokument neu schreiben; bewerten viele Personen gleichzeitig (Workshop),
 * kollidieren die Schreibvorgaenge (412) und muessen wiederholt werden.
 * Jetzt bekommt jedes Paar "wer bewertet wen" ein eigenes kleines Dokument.
 * Zwei Personen schreiben damit nie mehr in dasselbe Dokument.
 *
 * Bestehende Daten bleiben unangetastet:
 *   - Das eingebettete Array im Projekt-Dokument wird von diesem Modul nie
 *     geschrieben, gekuerzt oder geloescht. Es bleibt die Basis.
 *   - Beim Lesen wird darueber gelegt: ein Overlay-Dokument ersetzt die
 *     eingebettete Bewertung desselben Paars, ein Grabstein (`deleted: true`)
 *     blendet sie aus. Die eingebettete Bewertung selbst bleibt physisch
 *     erhalten.
 *
 * Ablage: gleicher Container, aber eigene logische Partition pro Projekt
 * (`TeamId = "evals:<projectId>"`). Die Projektliste fragt nur die Partition
 * `TEAM_ID` ab und sieht diese Dokumente deshalb nie — auch nicht eine aeltere
 * API-Version nach einem Rollback.
 */

import crypto from 'node:crypto';
import { ValidationError } from './validate.js';

export const EVAL_LIMITS = {
    changes: 5000,     // set + remove pro Request
    idLength: 200,
    skillsPerEval: 200
};

/** Logische Partition fuer die Bewertungen eines Projekts. */
export function evalPartition(projectId) {
    return `evals:${projectId}`;
}

/** Schluessel eines Paars — identisch zur Logik im Frontend. */
export function pairKey(evaluatorId, evaluatedUserId) {
    return `${evaluatorId}\u0000${evaluatedUserId}`;
}

/**
 * Dokument-ID eines Paars. Gehasht, weil Cosmos-IDs keine '/', '\\', '?'
 * oder '#' enthalten duerfen und die Personen-IDs vom Client kommen.
 */
export function evalDocId(evaluatorId, evaluatedUserId) {
    return crypto.createHash('sha256')
        .update(pairKey(evaluatorId, evaluatedUserId))
        .digest('hex');
}

/** Gleiche Werte, unabhaengig von der Reihenfolge der Schluessel. */
export function sameSkills(a, b) {
    const ka = Object.keys(a || {});
    const kb = Object.keys(b || {});
    if (ka.length !== kb.length) return false;
    return ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
}

/** Alle Overlay-Dokumente eines Projekts (inkl. Grabsteine). */
export async function loadOverlay(container, projectId) {
    const { resources } = await container.items.query(
        { query: 'SELECT * FROM c' },
        { partitionKey: evalPartition(projectId) }
    ).fetchAll();
    return resources || [];
}

/**
 * Eingebettete Bewertungen + Overlay = Sicht, die der Client bekommt.
 * Reihenfolge: eingebettete zuerst (wie bisher), neue Paare hinten,
 * nach Erstellzeit.
 */
export function mergeEvaluations(embedded, overlayDocs) {
    const byKey = new Map();
    for (const e of embedded || []) {
        if (!e || typeof e !== 'object') continue;
        byKey.set(pairKey(e.evaluatorId, e.evaluatedUserId), e);
    }
    const added = [...(overlayDocs || [])]
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    for (const d of added) {
        const key = pairKey(d.evaluatorId, d.evaluatedUserId);
        if (d.deleted) {
            byKey.delete(key);
        } else {
            byKey.set(key, {
                evaluatorId: d.evaluatorId,
                evaluatedUserId: d.evaluatedUserId,
                skills: d.skills || {}
            });
        }
    }
    return [...byKey.values()];
}

function overlayDoc(projectId, evaluatorId, evaluatedUserId, fields, previous) {
    const now = Date.now();
    return {
        id: evalDocId(evaluatorId, evaluatedUserId),
        TeamId: evalPartition(projectId),
        docType: 'evaluation',
        projectId,
        evaluatorId,
        evaluatedUserId,
        createdAt: previous && previous.createdAt ? previous.createdAt : now,
        updatedAt: now,
        ...fields
    };
}

async function upsertAll(container, docs) {
    // Kleine Gruppen, damit ein grosser Settings-Save Cosmos nicht flutet.
    const CHUNK = 20;
    for (let i = 0; i < docs.length; i += CHUNK) {
        await Promise.all(docs.slice(i, i + CHUNK).map(d => container.items.upsert(d)));
    }
}

function checkId(value, field) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new ValidationError(`${field} must be a non-empty string`);
    }
    if (value.length > EVAL_LIMITS.idLength) {
        throw new ValidationError(`${field} too long (max ${EVAL_LIMITS.idLength})`);
    }
}

function checkSkills(skills) {
    if (!skills || typeof skills !== 'object' || Array.isArray(skills)) {
        throw new ValidationError('skills must be an object');
    }
    const entries = Object.entries(skills);
    if (entries.length > EVAL_LIMITS.skillsPerEval) {
        throw new ValidationError(`too many skills (max ${EVAL_LIMITS.skillsPerEval})`);
    }
    for (const [k, v] of entries) {
        if (k.length > EVAL_LIMITS.idLength) throw new ValidationError('skill id too long');
        if (typeof v !== 'number' || !Number.isFinite(v)) {
            throw new ValidationError('skill ratings must be numbers');
        }
    }
}

/**
 * Prueft `{ set: Evaluation[], remove: {evaluatorId, evaluatedUserId}[] }`.
 * Ein Paar darf nur einmal vorkommen — sonst waere unklar, was gilt.
 */
export function validateEvaluationChanges(body) {
    const set = body && body.set != null ? body.set : [];
    const remove = body && body.remove != null ? body.remove : [];
    if (!Array.isArray(set)) throw new ValidationError('set must be an array');
    if (!Array.isArray(remove)) throw new ValidationError('remove must be an array');
    if (set.length + remove.length > EVAL_LIMITS.changes) {
        throw new ValidationError(`too many changes (max ${EVAL_LIMITS.changes})`);
    }
    const seen = new Set();
    for (const e of [...set, ...remove]) {
        if (!e || typeof e !== 'object') throw new ValidationError('invalid evaluation entry');
        checkId(e.evaluatorId, 'evaluatorId');
        checkId(e.evaluatedUserId, 'evaluatedUserId');
        const key = pairKey(e.evaluatorId, e.evaluatedUserId);
        if (seen.has(key)) throw new ValidationError('duplicate evaluation pair');
        seen.add(key);
    }
    for (const e of set) checkSkills(e.skills);
    return { set, remove };
}

/**
 * Schreibt die Aenderungen einer Person als eigene Dokumente.
 * Kein ETag noetig: jedes Paar ist ein eigenes Dokument, andere Paare
 * werden nicht beruehrt.
 */
export async function applyEvaluationChanges(container, projectId, { set, remove }, overlayDocs) {
    const previous = new Map((overlayDocs || []).map(d => [d.id, d]));
    const docs = [
        ...set.map(e => {
            const id = evalDocId(e.evaluatorId, e.evaluatedUserId);
            return overlayDoc(projectId, e.evaluatorId, e.evaluatedUserId,
                { skills: e.skills, deleted: false }, previous.get(id));
        }),
        // Grabstein statt Loeschen: blendet auch eine eingebettete Bewertung
        // aus, ohne das Projekt-Dokument anzufassen.
        ...remove.map(e => {
            const id = evalDocId(e.evaluatorId, e.evaluatedUserId);
            return overlayDoc(projectId, e.evaluatorId, e.evaluatedUserId,
                { skills: {}, deleted: true }, previous.get(id));
        })
    ];
    await upsertAll(container, docs);
    return docs;
}

/**
 * Alter Schreibweg (PUT /projects/{id} mit kompletter `evaluations`-Liste),
 * den bereits geoeffnete Browser mit dem alten Frontend weiter benutzen.
 *
 * Das eingebettete Array wird dort wie bisher geschrieben. Gibt es fuer ein
 * Paar aber schon ein Overlay-Dokument, wuerde die Aenderung beim Lesen
 * verdeckt. Darum: Hat der alte Client ein Paar gegenueber dem bisherigen
 * eingebetteten Stand wirklich veraendert, wird das Overlay nachgezogen.
 * Paare, die der alte Client nur unveraendert mitschickt (veraltete Liste),
 * beruehren das Overlay nicht — so ueberschreibt ein alter Browser keine
 * neuere Bewertung, die jemand ueber den neuen Weg gespeichert hat.
 * Fehlende Paare loeschen nichts im Overlay (eine veraltete Liste kennt
 * neue Bewertungen schlicht nicht).
 */
export async function syncLegacyWrite(container, projectId, previousEmbedded, incoming, overlayDocs) {
    if (!Array.isArray(incoming) || !overlayDocs || overlayDocs.length === 0) return [];
    const overlayById = new Map(overlayDocs.map(d => [d.id, d]));
    const before = new Map((previousEmbedded || [])
        .filter(e => e && typeof e === 'object')
        .map(e => [pairKey(e.evaluatorId, e.evaluatedUserId), e]));

    const docs = [];
    for (const e of incoming) {
        if (!e || typeof e !== 'object') continue;
        const doc = overlayById.get(evalDocId(e.evaluatorId, e.evaluatedUserId));
        if (!doc) continue;
        const old = before.get(pairKey(e.evaluatorId, e.evaluatedUserId));
        const changedByClient = !old || !sameSkills(old.skills, e.skills);
        const differsFromOverlay = doc.deleted || !sameSkills(doc.skills, e.skills);
        if (changedByClient && differsFromOverlay) {
            docs.push(overlayDoc(projectId, e.evaluatorId, e.evaluatedUserId,
                { skills: e.skills || {}, deleted: false }, doc));
        }
    }
    await upsertAll(container, docs);
    return docs;
}
