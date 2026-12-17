// Tests fuer das Einzelspeichern von Bewertungen.
// Laeuft mit `node --test` gegen einen In-Memory-Container, der die
// Teile der Cosmos-API nachbildet, die die Functions benutzen.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.SESSION_SIGNING_KEY = 'test-signing-key-0123456789abcdef0123456789abcdef';
process.env.AZURE_FUNCTIONS_ENVIRONMENT = 'test';

const { setContainerForTests } = await import('../src/lib/cosmos.js');
const { issueToken } = await import('../src/lib/auth.js');
const { projectByIdHandler, evaluationsHandler } = await import('../src/index.js');
const { evalPartition } = await import('../src/lib/evaluations.js');

// ── In-Memory-Cosmos ───────────────────────────────────────────────────────
function fakeContainer() {
    const store = new Map(); // `${pk}|${id}` → doc
    let etagCounter = 0;
    const key = (pk, id) => `${pk}|${id}`;
    const clone = d => JSON.parse(JSON.stringify(d));
    const write = (doc) => {
        const stored = { ...clone(doc), _etag: `"e${++etagCounter}"` };
        store.set(key(doc.TeamId, doc.id), stored);
        return { resource: clone(stored) };
    };
    return {
        store,
        item(id, pk) {
            return {
                async read() {
                    const d = store.get(key(pk, id));
                    return { resource: d ? clone(d) : undefined };
                }
            };
        },
        items: {
            async create(doc) { return write(doc); },
            async upsert(doc, opts = {}) {
                const cond = opts.accessCondition;
                if (cond && cond.type === 'IfMatch') {
                    const cur = store.get(key(doc.TeamId, doc.id));
                    if (!cur || cur._etag !== cond.condition) {
                        const e = new Error('precondition failed'); e.code = 412; throw e;
                    }
                }
                return write(doc);
            },
            query(_spec, { partitionKey }) {
                return {
                    async fetchAll() {
                        const resources = [...store.values()]
                            .filter(d => d.TeamId === partitionKey).map(clone);
                        return { resources };
                    }
                };
            }
        }
    };
}

// ── Helfer ─────────────────────────────────────────────────────────────────
const ctx = { log() {}, error() {}, warn() {}, info() {} };

function req(method, id, { body, headers = {} } = {}) {
    const h = new Map(Object.entries({
        authorization: `Bearer ${issueToken(id)}`,
        ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
    }));
    return {
        method,
        params: { id },
        headers: { get: k => h.get(k.toLowerCase()) ?? null },
        text: async () => (body === undefined ? '' : JSON.stringify(body))
    };
}

const ev = (evaluatorId, evaluatedUserId, skills) => ({ evaluatorId, evaluatedUserId, skills });
const sortEv = list => [...list].sort((a, b) =>
    (a.evaluatorId + a.evaluatedUserId).localeCompare(b.evaluatorId + b.evaluatedUserId));

let container;
const PID = 'p1';
const LEGACY = [ev('A', 'X', { s1: 3 }), ev('B', 'X', { s1: 2 }), ev('C', 'Y', { s1: 4, s2: 1 })];

beforeEach(async () => {
    container = fakeContainer();
    setContainerForTests(container);
    await container.items.create({
        id: PID, TeamId: 'default', name: 'Workshop', password: null,
        template: { skills: [{ id: 's1', name: 'S1' }, { id: 's2', name: 'S2' }] },
        users: [{ id: 'A' }, { id: 'B' }, { id: 'C' }, { id: 'X' }, { id: 'Y' }],
        evaluations: LEGACY, createdAt: 1, updatedAt: 1
    });
});

const projectDoc = () => container.store.get(`default|${PID}`);
const getProject = async () => (await projectByIdHandler(req('GET', PID), ctx));
const saveEvals = (body) => evaluationsHandler(req('PUT', PID, { body }), ctx);

// ── Bestehende Bewertungen ─────────────────────────────────────────────────
test('ohne neue Dokumente liefert GET genau die bestehenden Bewertungen', async () => {
    const res = await getProject();
    assert.equal(res.status, 200);
    assert.deepEqual(res.jsonBody.evaluations, LEGACY);
});

test('Einzelspeichern laesst das Projekt-Dokument und seine Bewertungen unberuehrt', async () => {
    const before = JSON.stringify(projectDoc());
    const res = await saveEvals({ set: [ev('A', 'X', { s1: 5 }), ev('D', 'X', { s1: 1 })],
                                   remove: [{ evaluatorId: 'C', evaluatedUserId: 'Y' }] });
    assert.equal(res.status, 200);
    assert.equal(JSON.stringify(projectDoc()), before, 'Projekt-Dokument wurde veraendert');
});

test('gespeicherte Bewertungen ueberlagern die bestehenden, der Rest bleibt', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 5 }), ev('D', 'X', { s1: 1 })] });
    const { jsonBody } = await getProject();
    assert.deepEqual(sortEv(jsonBody.evaluations), sortEv([
        ev('A', 'X', { s1: 5 }), ev('B', 'X', { s1: 2 }), ev('C', 'Y', { s1: 4, s2: 1 }), ev('D', 'X', { s1: 1 })
    ]));
});

test('Zuruecksetzen blendet aus, loescht aber nichts physisch', async () => {
    await saveEvals({ remove: [{ evaluatorId: 'C', evaluatedUserId: 'Y' }] });
    const { jsonBody } = await getProject();
    assert.ok(!jsonBody.evaluations.some(e => e.evaluatorId === 'C'));
    assert.deepEqual(projectDoc().evaluations, LEGACY);
    // und wieder bewerten geht
    await saveEvals({ set: [ev('C', 'Y', { s1: 1 })] });
    const again = await getProject();
    assert.deepEqual(again.jsonBody.evaluations.find(e => e.evaluatorId === 'C').skills, { s1: 1 });
});

// ── Gleichzeitiges Speichern ───────────────────────────────────────────────
test('50 Personen speichern gleichzeitig: keine Bewertung geht verloren, kein Konflikt', async () => {
    const people = Array.from({ length: 50 }, (_, i) => `P${i}`);
    const results = await Promise.all(people.map(p =>
        saveEvals({ set: [ev(p, 'X', { s1: 3 }), ev(p, 'Y', { s2: 4 })] })));
    assert.ok(results.every(r => r.status === 200), 'mindestens ein Speichern ist fehlgeschlagen');
    const { jsonBody } = await getProject();
    assert.equal(jsonBody.evaluations.length, LEGACY.length + 100);
    for (const p of people) {
        assert.ok(jsonBody.evaluations.some(e => e.evaluatorId === p && e.evaluatedUserId === 'Y'));
    }
});

test('die Antwort enthaelt auch, was andere gespeichert haben', async () => {
    await saveEvals({ set: [ev('A', 'Y', { s1: 1 })] });
    const res = await saveEvals({ set: [ev('B', 'Y', { s1: 2 })] });
    assert.ok(res.jsonBody.evaluations.some(e => e.evaluatorId === 'A' && e.evaluatedUserId === 'Y'));
});

test('Bewertungsdokumente erscheinen nie in der Projekt-Partition', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 5 })] });
    const inProjectPartition = [...container.store.values()].filter(d => d.TeamId === 'default');
    assert.equal(inProjectPartition.length, 1);
    const evalDocs = [...container.store.values()].filter(d => d.TeamId === evalPartition(PID));
    assert.equal(evalDocs.length, 1);
});

// ── Alter Weg (bereits geoeffnete Browser mit altem Frontend) ─────────────
async function legacyPut(evaluations) {
    const etag = (await getProject()).headers.ETag;
    return projectByIdHandler(req('PUT', PID, { body: { evaluations }, headers: { 'If-Match': etag } }), ctx);
}

test('alter PUT funktioniert unveraendert, solange niemand einzeln gespeichert hat', async () => {
    const next = [...LEGACY, ev('D', 'Y', { s1: 2 })];
    const res = await legacyPut(next);
    assert.equal(res.status, 200);
    assert.deepEqual(projectDoc().evaluations, next);
    assert.deepEqual(res.jsonBody.evaluations, next);
});

test('alter PUT mit veralteter Liste ueberschreibt keine neue Einzel-Bewertung', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 5 })] }); // neu: A→X = 5
    // Alter Browser kennt noch A→X = 3 und aendert nur B→X
    const stale = [ev('A', 'X', { s1: 3 }), ev('B', 'X', { s1: 1 }), ev('C', 'Y', { s1: 4, s2: 1 })];
    const res = await legacyPut(stale);
    assert.equal(res.status, 200);
    const { jsonBody } = await getProject();
    assert.deepEqual(jsonBody.evaluations.find(e => e.evaluatorId === 'A').skills, { s1: 5 });
    assert.deepEqual(jsonBody.evaluations.find(e => e.evaluatorId === 'B').skills, { s1: 1 });
});

test('alter PUT, der ein einzeln gespeichertes Paar wirklich aendert, setzt sich durch', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 5 })] });
    const edited = [ev('A', 'X', { s1: 1 }), ev('B', 'X', { s1: 2 }), ev('C', 'Y', { s1: 4, s2: 1 })];
    await legacyPut(edited);
    const { jsonBody } = await getProject();
    assert.deepEqual(jsonBody.evaluations.find(e => e.evaluatorId === 'A').skills, { s1: 1 });
});

test('alter PUT mit veralteter Liste blendet neue Einzel-Bewertungen nicht aus', async () => {
    await saveEvals({ set: [ev('D', 'X', { s1: 2 })] });
    await legacyPut(LEGACY); // kennt D→X nicht
    const { jsonBody } = await getProject();
    assert.ok(jsonBody.evaluations.some(e => e.evaluatorId === 'D'));
});

// ── Eingaben und Zugriff ───────────────────────────────────────────────────
test('ohne gueltiges Token: 401', async () => {
    const r = req('PUT', PID, { body: { set: [] } });
    const bad = { ...r, headers: { get: () => null } };
    assert.equal((await evaluationsHandler(bad, ctx)).status, 401);
});

test('ungueltige Eingaben: 400', async () => {
    assert.equal((await saveEvals({ set: [{ evaluatorId: 'A', skills: {} }] })).status, 400);
    assert.equal((await saveEvals({ set: [ev('A', 'X', { s1: 'viel' })] })).status, 400);
    assert.equal((await saveEvals({ set: [ev('A', 'X', { s1: 1 })],
                                     remove: [{ evaluatorId: 'A', evaluatedUserId: 'X' }] })).status, 400);
});

test('geloeschtes oder unbekanntes Projekt: 404', async () => {
    const r = await evaluationsHandler(req('PUT', 'nope', { body: { set: [] } }), ctx);
    assert.equal(r.status, 404);
});
