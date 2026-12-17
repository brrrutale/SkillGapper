/**
 * index.js — Entry-Point fuer alle SkillGapper HTTP-Functions.
 *
 * Datenmodell (1 Dokument pro Projekt):
 *   {
 *     id: "<projectId>",
 *     TeamId: "<teamId>",           — Partition Key Path /TeamId
 *     name: string,
 *     password: string | null,      — scrypt-Hash, nie Klartext (siehe lib/auth.js)
 *     template: { skills, targetValues, ratingLevels, displaySettings },
 *     users: [ { id, name, color, disabledSkills, orderIndex } ],
 *     evaluations: [ { evaluatorId, evaluatedUserId, skills: { [skillId]: rating } } ],
 *                                   — Altbestand. Wird nur noch vom alten PUT-Weg
 *                                     geschrieben; neue Bewertungen liegen als
 *                                     eigene Dokumente daneben (lib/evaluations.js).
 *     createdAt: number,            — Unix-ms
 *     updatedAt: number,
 *     deletedAt?: number            — Soft-Delete-Marker
 *   }
 *
 * Endpoints:
 *   GET    /api/projects                            → Meta-Liste (ohne Inhalte, ohne Token)
 *   POST   /api/projects                            → Neues Projekt anlegen
 *   GET    /api/projects/{id}                       → Volles Dokument  [Token]
 *   PUT    /api/projects/{id}                       → Update            [Token + If-Match]
 *   DELETE /api/projects/{id}                       → Soft-Delete       [Token]
 *   PUT    /api/projects/{id}/evaluations           → Bewertungen einzeln speichern [Token]
 *   GET    /api/projects/{id}/history               → Versionsverlauf (neueste zuerst) [Token]
 *   GET    /api/projects/{id}/history/snapshot?at=  → Bewertungen zu einem Zeitpunkt [Token]
 *   POST   /api/projects/{id}/history/restore       → Frueheren Stand wiederherstellen [Token]
 *   POST   /api/projects/{id}/validate-password     → Passwort → Token
 *
 * Autorisierung: Projekt-gebundenes HMAC-Token (8h) aus validate-password.
 * Entra-ID-SSO waere staerker, ist im Migros-Tenant aber nicht moeglich
 * (allowedToCreateApps=false). Sobald eine App-Registrierung vorliegt,
 * sollte hier auf echte Identitaeten umgestellt werden.
 */

import crypto from 'node:crypto';
import { app } from '@azure/functions';
import { getContainer } from './lib/cosmos.js';
import { jsonResponse, emptyResponse, preflightResponse, TEAM_ID } from './lib/http.js';
import {
    hashPassword, isHashed, verifyPassword,
    issueToken, verifyToken, bearerFrom,
    rateLimitCheck, rateLimitRecord, rateLimitReset, clientIp
} from './lib/auth.js';
import {
    readJsonBody, validateProjectFields, guardAgainstWipe, ValidationError
} from './lib/validate.js';
import { audit } from './lib/audit.js';
import {
    loadOverlay, mergeEvaluations, validateEvaluationChanges,
    applyEvaluationChanges, syncLegacyWrite, pairKey
} from './lib/evaluations.js';
import {
    evaluationEntries, projectEntry, recordHistory, loadHistory, publicEntry,
    evaluationsAt, diffStates, changesToReach, planProjectRestore, sameJson, HISTORY_LIMITS
} from './lib/history.js';

function newProjectId() {
    return crypto.randomUUID();
}

/** Nur Metadaten — nie Inhalte, nie das Passwort(-Hash). */
function projectMeta(doc) {
    return {
        id: doc.id,
        name: doc.name,
        hasPassword: doc.password != null && doc.password !== '',
        createdAt: doc.createdAt || (doc._ts ? doc._ts * 1000 : Date.now())
    };
}

/**
 * Entfernt Felder, die nie an einen Client gehen duerfen, und legt die
 * einzeln gespeicherten Bewertungen ueber die eingebetteten. Der Client
 * sieht weiterhin genau ein `evaluations`-Array — alte Frontends merken
 * vom neuen Speicherort nichts.
 */
function sanitizeProject(doc, overlayDocs = []) {
    const { password, _rid, _self, _attachments, ...safe } = doc;
    return {
        ...safe,
        evaluations: mergeEvaluations(doc.evaluations || [], overlayDocs),
        hasPassword: password != null && password !== ''
    };
}

/** Einheitliche Fehlerantwort — nie interne Details nach aussen. */
function fail(request, context, where, e) {
    const requestId = crypto.randomUUID();
    context.error(`[${requestId}] ${where}: ${e && e.stack ? e.stack : e}`);
    return jsonResponse(request, 500, { error: 'internal error', requestId });
}

/** Token-Gate fuer alle Endpoints, die Projektinhalte anfassen. */
function requireToken(request, projectId) {
    return verifyToken(bearerFrom(request), projectId);
}

// ── /projects — GET (list) + POST (create) ─────────────────────────────────
// Azure Functions v4 erlaubt nur EINE Function-Declaration pro Route,
// darum kombinieren wir beide HTTP-Methoden in einem Handler.
app.http('projectsRoot', {
    methods: ['GET', 'POST', 'OPTIONS'],
    route: 'projects',
    authLevel: 'anonymous',
    handler: async (request, context) => {
        if (request.method === 'OPTIONS') return preflightResponse(request);
        const container = getContainer();
        try {
            if (request.method === 'GET') {
                // Die Liste bleibt ohne Token erreichbar — sie ist der
                // Projekt-Picker. Sie liefert aber ausschliesslich Metadaten:
                // keine Personen, keine Bewertungen, kein Passwort-Hash.
                // Soft-geloeschte Projekte werden ausgeblendet.
                const querySpec = {
                    query: 'SELECT c.id, c.name, c.password, c.createdAt, c._ts FROM c '
                         + 'WHERE c.TeamId = @teamId AND (NOT IS_DEFINED(c.deletedAt) OR IS_NULL(c.deletedAt))',
                    parameters: [{ name: '@teamId', value: TEAM_ID }]
                };
                const { resources } = await container.items
                    .query(querySpec, { partitionKey: TEAM_ID }).fetchAll();
                const projects = resources
                    .map(projectMeta)
                    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
                return jsonResponse(request, 200, { projects });
            }

            if (request.method === 'POST') {
                const body = await readJsonBody(request);
                if (!body || !body.name) return jsonResponse(request, 400, { error: 'name required' });
                validateProjectFields(body);

                // id und teamId kommen bewusst NICHT vom Client — sonst kann
                // ein Aufrufer fremde IDs belegen oder in andere Partitionen
                // schreiben.
                const doc = {
                    id: newProjectId(),
                    TeamId: TEAM_ID,
                    name: String(body.name),
                    password: body.password ? hashPassword(body.password) : null,
                    template: body.template || { skills: [] },
                    users: body.users || [],
                    evaluations: body.evaluations || [],
                    createdAt: Date.now(),
                    updatedAt: Date.now()
                };
                const { resource } = await container.items.create(doc);
                audit(context, request, 'project.create', { project: resource.id, name: resource.name });
                // Direkt ein Token mitgeben, damit der Ersteller ohne
                // zusaetzlichen Login weiterarbeiten kann.
                return jsonResponse(request, 201, {
                    ...projectMeta(resource),
                    token: issueToken(resource.id)
                });
            }

            return jsonResponse(request, 405, { error: 'method not allowed' });
        } catch (e) {
            if (e instanceof ValidationError) return jsonResponse(request, 400, { error: e.message });
            if (e.code === 409) return jsonResponse(request, 409, { error: 'project id already exists' });
            return fail(request, context, 'projectsRoot ' + request.method, e);
        }
    }
});

// ── projects/{id} — GET / PUT / DELETE ─────────────────────────────────────
app.http('projectById', {
    methods: ['GET', 'PUT', 'DELETE', 'OPTIONS'],
    route: 'projects/{id}',
    authLevel: 'anonymous',
    handler: (request, context) => projectByIdHandler(request, context)
});

export async function projectByIdHandler(request, context) {
    if (request.method === 'OPTIONS') return preflightResponse(request);
    const id = request.params.id;
    const container = getContainer();

    // Jeder Zugriff auf Projektinhalte braucht ein gueltiges,
    // projekt-gebundenes Token aus validate-password.
    if (!requireToken(request, id)) {
        return jsonResponse(request, 401, { error: 'unauthorized' });
    }

    try {
        if (request.method === 'GET') {
            const { resource } = await container.item(id, TEAM_ID).read();
            if (!resource || resource.deletedAt) {
                return jsonResponse(request, 404, { error: 'not found' });
            }
            const overlay = await loadOverlay(container, id);
            // ETag mitgeben, damit der Client ihn beim PUT zurueckschicken kann.
            const res = jsonResponse(request, 200, sanitizeProject(resource, overlay));
            res.headers.ETag = resource._etag;
            return res;
        }

        if (request.method === 'PUT') {
            const body = await readJsonBody(request);
            validateProjectFields(body);

            const ifMatch = request.headers.get('if-match');
            if (!ifMatch) {
                return jsonResponse(request, 428, {
                    error: 'If-Match header required — GET the project first and echo its ETag'
                });
            }

            const { resource: existing } = await container.item(id, TEAM_ID).read();
            if (!existing || existing.deletedAt) {
                return jsonResponse(request, 404, { error: 'not found' });
            }

            guardAgainstWipe(body, existing);

            const next = {
                ...existing,
                name:        body.name        != null ? String(body.name)  : existing.name,
                template:    body.template    != null ? body.template      : existing.template,
                users:       body.users       != null ? body.users         : existing.users,
                evaluations: body.evaluations != null ? body.evaluations   : existing.evaluations,
                updatedAt:   Date.now()
            };

            // Passwort nur anfassen, wenn es explizit mitgeschickt wurde —
            // und dann immer gehasht ablegen.
            if (body.password !== undefined) {
                next.password = body.password ? hashPassword(body.password) : null;
            }

            // Stand vorher fuer den Verlauf (nur noetig, wenn Bewertungen mitkommen).
            const overlayBefore = Array.isArray(body.evaluations) ? await loadOverlay(container, id) : null;

            const { resource } = await container.items.upsert(next, {
                accessCondition: { type: 'IfMatch', condition: ifMatch }
            });

            // Alter Client hat die ganze Liste geschickt: echte Aenderungen
            // an Paaren, die schon einzeln gespeichert sind, nachziehen.
            let overlay = overlayBefore || await loadOverlay(container, id);
            if (Array.isArray(body.evaluations)) {
                const synced = await syncLegacyWrite(
                    container, id, existing.evaluations || [], body.evaluations, overlay);
                if (synced.length > 0) overlay = await loadOverlay(container, id);
            }

            const history = [];
            const pEntry = projectEntry(id, existing, resource, {
                source: 'save', passwordChanged: body.password !== undefined
            });
            if (pEntry) history.push(pEntry);
            if (overlayBefore) {
                history.push(...evaluationEntries(id,
                    mergeEvaluations(existing.evaluations || [], overlayBefore),
                    mergeEvaluations(resource.evaluations || [], overlay),
                    { source: 'legacy' }));
            }
            await recordHistory(container, context, history);
            audit(context, request, 'project.update', {
                project: id,
                users: String((resource.users || []).length),
                passwordChanged: body.password !== undefined ? 'yes' : 'no'
            });
            const res = jsonResponse(request, 200, sanitizeProject(resource, overlay));
            res.headers.ETag = resource._etag;
            return res;
        }

        if (request.method === 'DELETE') {
            // Soft-Delete: das Dokument bleibt erhalten und faellt nur aus
            // der Liste. Zusammen mit Cosmos Continuous Backup (7 Tage
            // Point-in-Time-Restore) gibt es damit zwei unabhaengige Wege
            // zurueck.
            const { resource: existing } = await container.item(id, TEAM_ID).read();
            if (!existing || existing.deletedAt) return emptyResponse(request, 204);
            await container.items.upsert({
                ...existing,
                deletedAt: Date.now(),
                updatedAt: Date.now()
            });
            await recordHistory(container, context, [
                projectEntry(id, existing, existing, { source: 'save', deleted: true })
            ]);
            audit(context, request, 'project.delete', { project: id, name: existing.name });
            return emptyResponse(request, 204);
        }

        return jsonResponse(request, 405, { error: 'method not allowed' });
    } catch (e) {
        if (e instanceof ValidationError) return jsonResponse(request, 400, { error: e.message });
        if (e.code === 404 && request.method === 'DELETE') return emptyResponse(request, 204);
        if (e.code === 404) return jsonResponse(request, 404, { error: 'not found' });
        if (e.code === 412) return jsonResponse(request, 412, { error: 'etag mismatch (conflict)' });
        return fail(request, context, 'projectById ' + request.method, e);
    }
}

// ── projects/{id}/evaluations — PUT ────────────────────────────────────────
// Speichert nur die geaenderten Bewertungen, jede als eigenes Dokument.
// Body: { set: Evaluation[], remove: [{ evaluatorId, evaluatedUserId }] }
// Kein If-Match: verschiedene Paare liegen in verschiedenen Dokumenten und
// koennen sich nicht mehr gegenseitig ueberschreiben.
app.http('projectEvaluations', {
    methods: ['PUT', 'OPTIONS'],
    route: 'projects/{id}/evaluations',
    authLevel: 'anonymous',
    handler: evaluationsHandler
});

export async function evaluationsHandler(request, context) {
    if (request.method === 'OPTIONS') return preflightResponse(request);
    const id = request.params.id;
    if (!requireToken(request, id)) {
        return jsonResponse(request, 401, { error: 'unauthorized' });
    }
    const container = getContainer();
    try {
        if (request.method !== 'PUT') return jsonResponse(request, 405, { error: 'method not allowed' });
        const changes = validateEvaluationChanges(await readJsonBody(request));

        const { resource: project } = await container.item(id, TEAM_ID).read();
        if (!project || project.deletedAt) {
            return jsonResponse(request, 404, { error: 'not found' });
        }

        const evaluations = await saveEvaluationChanges(container, context, project, changes, { source: 'save' });
        audit(context, request, 'evaluations.update', {
            project: id,
            set: String(changes.set.length),
            removed: String(changes.remove.length)
        });

        // Frischer Gesamtstand zurueck — inkl. dem, was andere gespeichert haben.
        return jsonResponse(request, 200, { evaluations });
    } catch (e) {
        if (e instanceof ValidationError) return jsonResponse(request, 400, { error: e.message });
        if (e.code === 404) return jsonResponse(request, 404, { error: 'not found' });
        return fail(request, context, 'projectEvaluations ' + request.method, e);
    }
}

/**
 * Schreibt Bewertungsaenderungen als Overlay-Dokumente und haelt sie im
 * Verlauf fest. Liefert den frischen Gesamtstand.
 */
async function saveEvaluationChanges(container, context, project, changes, meta) {
    const id = project.id;
    const before = await loadOverlay(container, id);
    const written = await applyEvaluationChanges(container, id, changes, before);
    const overlay = await loadOverlay(container, id);
    const now = mergeEvaluations(project.evaluations || [], overlay);
    // Nur die Paare dieses Requests — was andere gleichzeitig speichern,
    // landet in deren eigenen Eintraegen.
    const mine = new Set(written.map(d => pairKey(d.evaluatorId, d.evaluatedUserId)));
    const after = mergeEvaluations(project.evaluations || [], [
        ...before.filter(d => !mine.has(pairKey(d.evaluatorId, d.evaluatedUserId))),
        ...written
    ]);
    await recordHistory(container, context, evaluationEntries(id,
        mergeEvaluations(project.evaluations || [], before), after, meta, mine));
    return now;
}

// ── projects/{id}/history — Versionsverlauf ────────────────────────────────
// GET              → Eintraege, neueste zuerst (?limit=, ?before=<ms> zum Blaettern)
// GET  /snapshot   → Bewertungen zum Zeitpunkt ?at=<ms> und was seither anders ist
// POST /restore    → { entryId } oder { at, pairs?: [{evaluatorId, evaluatedUserId}] }
app.http('projectHistory', {
    methods: ['GET', 'POST', 'OPTIONS'],
    route: 'projects/{id}/history/{action?}',
    authLevel: 'anonymous',
    handler: historyHandler
});

function queryParam(request, name) {
    const q = request.query;
    if (!q) return null;
    return typeof q.get === 'function' ? q.get(name) : q[name] ?? null;
}

function parseTime(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) throw new ValidationError('at must be a unix timestamp in ms');
    return n;
}

export async function historyHandler(request, context) {
    if (request.method === 'OPTIONS') return preflightResponse(request);
    const id = request.params.id;
    const action = request.params.action || '';
    if (!requireToken(request, id)) {
        return jsonResponse(request, 401, { error: 'unauthorized' });
    }
    const container = getContainer();
    try {
        const { resource: project } = await container.item(id, TEAM_ID).read();
        if (!project || project.deletedAt) {
            return jsonResponse(request, 404, { error: 'not found' });
        }

        if (request.method === 'GET' && action === '') {
            const limitRaw = Number(queryParam(request, 'limit') || HISTORY_LIMITS.pageSize);
            const limit = Math.max(1, Math.min(HISTORY_LIMITS.maxPageSize, Number.isFinite(limitRaw) ? limitRaw : HISTORY_LIMITS.pageSize));
            const beforeRaw = queryParam(request, 'before');
            const all = await loadHistory(container, id);
            const newestFirst = all.slice().reverse();
            const start = beforeRaw ? newestFirst.findIndex(e => e.id === beforeRaw) + 1 : 0;
            const page = newestFirst.slice(Math.max(0, start), Math.max(0, start) + limit);
            const hasMore = Math.max(0, start) + limit < newestFirst.length;
            return jsonResponse(request, 200, {
                entries: page.map(publicEntry),
                nextCursor: hasMore ? page[page.length - 1].id : null,
                since: all.length > 0 ? all[0].at : null
            });
        }

        if (request.method === 'GET' && action === 'snapshot') {
            const at = parseTime(queryParam(request, 'at'));
            const [entries, overlay] = await Promise.all([loadHistory(container, id), loadOverlay(container, id)]);
            const now = mergeEvaluations(project.evaluations || [], overlay);
            const then = evaluationsAt(entries, now, at);
            return jsonResponse(request, 200, {
                at,
                since: entries.length > 0 ? entries[0].at : null,
                evaluations: then,
                differences: diffStates(then, now)
            });
        }

        if (request.method === 'POST' && action === 'restore') {
            const body = await readJsonBody(request);
            const result = await restore(container, context, project, body || {});
            audit(context, request, 'history.restore', {
                project: id,
                entry: body && body.entryId,
                at: body && body.at,
                restored: String(result.restored)
            });
            return jsonResponse(request, 200, result);
        }

        return jsonResponse(request, 405, { error: 'method not allowed' });
    } catch (e) {
        if (e instanceof ValidationError) return jsonResponse(request, 400, { error: e.message });
        if (e.code === 404) return jsonResponse(request, 404, { error: 'not found' });
        if (e.code === 412) return jsonResponse(request, 409, { error: 'project changed meanwhile, try again' });
        return fail(request, context, 'projectHistory ' + request.method, e);
    }
}

/**
 * Wiederherstellen. Schreibt nur, was sich vom aktuellen Stand unterscheidet,
 * und nur fuer die gewaehlten Paare — alles andere bleibt, wie es ist.
 */
async function restore(container, context, project, body) {
    const id = project.id;
    const entries = await loadHistory(container, id);
    const overlay = await loadOverlay(container, id);
    const now = mergeEvaluations(project.evaluations || [], overlay);
    const nowByPair = new Map(now.map(e => [pairKey(e.evaluatorId, e.evaluatedUserId), e.skills || {}]));

    let targets = [];
    let projectPatch = null;
    let restoredFrom;

    if (body.entryId != null) {
        if (typeof body.entryId !== 'string') throw new ValidationError('entryId must be a string');
        const entry = entries.find(e => e.id === body.entryId);
        if (!entry) {
            const err = new Error('entry not found'); err.code = 404; throw err;
        }
        restoredFrom = entry.id;
        if (entry.kind === 'evaluation') {
            targets = [{ evaluatorId: entry.evaluatorId, evaluatedUserId: entry.evaluatedUserId, skills: entry.before }];
        } else {
            projectPatch = planProjectRestore(entry, project);
            // Kommen Personen zurueck, auch ihre Bewertungen vom Moment
            // davor — aber nur fuer Paare, die es aktuell nicht gibt.
            const before = new Set((entry.changes?.users?.before || []).map(u => u.id));
            const current = new Set((project.users || []).map(u => u.id));
            const returning = new Set([...before].filter(u => !current.has(u)));
            if (projectPatch && projectPatch.users && returning.size > 0) {
                const then = evaluationsAt(entries, now, entry.at - 1);
                targets = then.filter(e =>
                    (returning.has(e.evaluatorId) || returning.has(e.evaluatedUserId))
                    && !nowByPair.has(pairKey(e.evaluatorId, e.evaluatedUserId)));
            }
        }
    } else if (body.at != null) {
        const at = parseTime(body.at);
        restoredFrom = `at:${at}`;
        const then = evaluationsAt(entries, now, at);
        let diffs = diffStates(then, now);
        if (body.pairs != null) {
            if (!Array.isArray(body.pairs)) throw new ValidationError('pairs must be an array');
            const wanted = new Set(body.pairs.map(p => pairKey(p && p.evaluatorId, p && p.evaluatedUserId)));
            diffs = diffs.filter(d => wanted.has(pairKey(d.evaluatorId, d.evaluatedUserId)));
        }
        targets = diffs.map(d => ({ evaluatorId: d.evaluatorId, evaluatedUserId: d.evaluatedUserId, skills: d.then }));
    } else {
        throw new ValidationError('entryId or at required');
    }

    // Nur echte Unterschiede schreiben.
    targets = targets.filter(t => {
        const cur = nowByPair.get(pairKey(t.evaluatorId, t.evaluatedUserId));
        return !sameJson(cur ?? null, t.skills ?? null);
    });

    let updatedProject = project;
    if (projectPatch) {
        const next = { ...project, ...projectPatch, updatedAt: Date.now() };
        const { resource } = await container.items.upsert(next, {
            accessCondition: { type: 'IfMatch', condition: project._etag }
        });
        updatedProject = resource;
        const pEntry = projectEntry(id, project, resource, { source: 'restore', restoredFrom });
        await recordHistory(container, context, pEntry ? [pEntry] : []);
    }

    let evaluations = now;
    if (targets.length > 0) {
        evaluations = await saveEvaluationChanges(container, context, updatedProject,
            changesToReach(targets), { source: 'restore', restoredFrom });
    }

    const { password: _pw, _rid, _self, _attachments, evaluations: _ev, ...safeProject } = updatedProject;
    return {
        restored: targets.length + (projectPatch ? 1 : 0),
        evaluations,
        ...(projectPatch ? { project: { name: safeProject.name, users: safeProject.users, template: safeProject.template } } : {})
    };
}

// ── Password validate → Token ──────────────────────────────────────────────
app.http('validatePassword', {
    methods: ['POST', 'OPTIONS'],
    route: 'projects/{id}/validate-password',
    authLevel: 'anonymous',
    handler: async (request, context) => {
        if (request.method === 'OPTIONS') return preflightResponse(request);
        const id = request.params.id;
        const rlKey = `${clientIp(request)}:${id}`;

        try {
            const limit = rateLimitCheck(rlKey);
            if (!limit.allowed) {
                audit(context, request, 'login.ratelimited', { project: id });
                const res = jsonResponse(request, 429, { error: 'too many attempts' });
                res.headers['Retry-After'] = String(limit.retryAfterSec);
                return res;
            }

            const body = await readJsonBody(request);
            const { resource } = await getContainer().item(id, TEAM_ID).read().catch(() => ({ resource: null }));

            // Nicht existierendes Projekt und falsches Passwort geben dieselbe
            // Antwort — sonst laesst sich ueber den Statuscode herausfinden,
            // welche Projekt-IDs existieren.
            if (!resource || resource.deletedAt) {
                rateLimitRecord(rlKey);
                audit(context, request, 'login.failed', { project: id, reason: 'no such project' });
                return jsonResponse(request, 200, { valid: false });
            }

            const unprotected = resource.password == null || resource.password === '';
            const ok = unprotected || verifyPassword(body && body.password, resource.password);

            if (!ok) {
                rateLimitRecord(rlKey);
                audit(context, request, 'login.failed', { project: id, reason: 'wrong password' });
                return jsonResponse(request, 200, { valid: false });
            }

            // Lazy migration: Bestandsprojekte haben das Passwort noch im
            // Klartext. Beim ersten erfolgreichen Login wird es durch den
            // scrypt-Hash ersetzt.
            if (!unprotected && !isHashed(resource.password)) {
                try {
                    await getContainer().items.upsert({
                        ...resource,
                        password: hashPassword(body.password),
                        updatedAt: Date.now()
                    });
                    context.log(`migrated plaintext password to scrypt hash for project ${id}`);
                } catch (migErr) {
                    // Migration ist best-effort — der Login soll daran nicht scheitern.
                    context.error('password hash migration failed:', migErr.message);
                }
            }

            rateLimitReset(rlKey);
            return jsonResponse(request, 200, { valid: true, token: issueToken(id) });
        } catch (e) {
            if (e instanceof ValidationError) return jsonResponse(request, 400, { error: e.message });
            return fail(request, context, 'validatePassword', e);
        }
    }
});
