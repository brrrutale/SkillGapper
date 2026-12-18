// Tests fuer den Versionsverlauf: Eintraege anlegen, ansehen, wiederherstellen.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.SESSION_SIGNING_KEY = 'test-signing-key-0123456789abcdef0123456789abcdef';
process.env.AZURE_FUNCTIONS_ENVIRONMENT = 'test';

const { setContainerForTests } = await import('../src/lib/cosmos.js');
const { projectByIdHandler, evaluationsHandler, historyHandler } = await import('../src/index.js');
const { historyPartition } = await import('../src/lib/history.js');
const { evalPartition } = await import('../src/lib/evaluations.js');
const { fakeContainer, ctx, req, ev, sortEv } = await import('./helpers.mjs');

// ── Uhr steuern, damit Zeitpunkte eindeutig sind ──────────────────────────
const realNow = Date.now;
let clock;
const tick = (ms = 1000) => { clock += ms; return clock; };

let container;
const PID = 'p1';
const USERS = [{ id: 'A', name: 'Anna' }, { id: 'B', name: 'Ben' }, { id: 'C', name: 'Cem' },
               { id: 'X', name: 'Xenia' }, { id: 'Y', name: 'Yves' }];
const TEMPLATE = { skills: [{ id: 's1', name: 'Figma' }, { id: 's2', name: 'Research' }], targetValues: { s1: 3, s2: 4 } };
const LEGACY = [ev('A', 'X', { s1: 3 }), ev('B', 'X', { s1: 2 }), ev('C', 'Y', { s1: 4, s2: 1 })];

beforeEach(async () => {
    clock = 1_800_000_000_000;
    Date.now = () => clock;
    container = fakeContainer();
    setContainerForTests(container);
    await container.items.create({
        id: PID, TeamId: 'default', name: 'Workshop', password: null,
        template: TEMPLATE, users: USERS, evaluations: LEGACY, createdAt: 1, updatedAt: 1
    });
});
afterEach(() => { Date.now = realNow; });

const projectDoc = () => container.store.get(`default|${PID}`);
const historyDocs = () => [...container.store.values()].filter(d => d.TeamId === historyPartition(PID));
const getProject = async () => (await projectByIdHandler(req('GET', PID), ctx)).jsonBody;
const saveEvals = (body) => { tick(); return evaluationsHandler(req('PUT', PID, { body }), ctx); };
const history = (query = {}) => historyHandler(req('GET', PID, { query }), ctx);
const snapshot = (at) => historyHandler(req('GET', PID, { action: 'snapshot', query: at == null ? {} : { at: String(at) } }), ctx);
const restore = (body) => { tick(); return historyHandler(req('POST', PID, { action: 'restore', body }), ctx); };
const find = (list, a, b) => list.find(e => e.evaluatorId === a && e.evaluatedUserId === b);

async function legacyPut(body) {
    tick();
    const res = await projectByIdHandler(req('GET', PID), ctx);
    return projectByIdHandler(req('PUT', PID, { body, headers: { 'If-Match': res.headers.ETag } }), ctx);
}

// ── Eintraege anlegen ──────────────────────────────────────────────────────
test('Speichern legt pro geaendertem Paar einen Eintrag mit vorher/nachher an', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 5 }), ev('D', 'X', { s1: 1 })],
                      remove: [{ evaluatorId: 'C', evaluatedUserId: 'Y' }] });
    const { entries } = (await history()).jsonBody;
    assert.equal(entries.length, 3);
    assert.deepEqual(find(entries, 'A', 'X').before, { s1: 3 });
    assert.deepEqual(find(entries, 'A', 'X').after, { s1: 5 });
    assert.equal(find(entries, 'D', 'X').before, null);
    assert.deepEqual(find(entries, 'C', 'Y').before, { s1: 4, s2: 1 });
    assert.equal(find(entries, 'C', 'Y').after, null);
    assert.ok(entries.every(e => e.source === 'save' && e.kind === 'evaluation' && e.at === clock));
});

test('Speichern ohne echte Aenderung legt keinen Eintrag an', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 3 })] });
    assert.equal(historyDocs().length, 0);
});

test('Verlauf veraendert weder Projekt-Dokument noch Bewertungen', async () => {
    const before = JSON.stringify(projectDoc());
    await saveEvals({ set: [ev('A', 'X', { s1: 5 })] });
    assert.equal(JSON.stringify(projectDoc()), before);
    const evalDocs = [...container.store.values()].filter(d => d.TeamId === evalPartition(PID));
    assert.ok(evalDocs.every(d => d.docType === 'evaluation'));
    assert.ok(historyDocs().every(d => d.docType === 'history'));
    assert.equal((await getProject()).evaluations.length, LEGACY.length);
});

test('Eintraege sind unveraenderlich: ein spaeterer Save legt neue an, die alten bleiben', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 4 })] });
    const first = JSON.stringify(historyDocs());
    await saveEvals({ set: [ev('A', 'X', { s1: 5 })] });
    const docs = historyDocs();
    assert.equal(docs.length, 2);
    assert.ok(first.includes(JSON.stringify(docs.find(d => d.after.s1 === 4).id)));
    assert.deepEqual(docs.find(d => d.after.s1 === 5).before, { s1: 4 });
});

test('30 Personen speichern gleichzeitig: jede Aenderung genau einmal, richtig zugeordnet', async () => {
    const people = Array.from({ length: 30 }, (_, i) => `P${i}`);
    await Promise.all(people.map(p => evaluationsHandler(req('PUT', PID, {
        body: { set: [ev(p, 'X', { s1: 3 }), ev(p, 'Y', { s2: 4 })] }
    }), ctx)));
    const docs = historyDocs();
    assert.equal(docs.length, 60);
    for (const p of people) {
        assert.equal(docs.filter(d => d.evaluatorId === p).length, 2);
    }
});

test('alter PUT (ganze Liste) wird ebenfalls im Verlauf festgehalten', async () => {
    // Veralteter Browser schickt eine Liste ohne B→X — B→X geht verloren.
    await legacyPut({ evaluations: [ev('A', 'X', { s1: 3 }), ev('C', 'Y', { s1: 4, s2: 1 })] });
    const { entries } = (await history()).jsonBody;
    const lost = find(entries, 'B', 'X');
    assert.equal(lost.source, 'legacy');
    assert.deepEqual(lost.before, { s1: 2 });
    assert.equal(lost.after, null);
});

test('faellt das Schreiben eines Eintrags aus, scheitert das Speichern nicht und der Wert bleibt im Verlauf', async () => {
    container.failCreate = d => d.docType === 'history';
    const res = await saveEvals({ set: [ev('A', 'X', { s1: 5 })] });
    assert.equal(res.status, 200);
    assert.equal(historyDocs().length, 0);
    container.failCreate = null;
    await saveEvals({ set: [ev('A', 'X', { s1: 1 })] });
    // Der Wert 5 steht als "vorher" im naechsten Eintrag.
    assert.deepEqual(historyDocs()[0].before, { s1: 5 });
});

// ── Ansehen ────────────────────────────────────────────────────────────────
test('Verlauf kommt neueste zuerst und laesst sich blaettern', async () => {
    for (let i = 1; i <= 5; i++) await saveEvals({ set: [ev('A', 'X', { s1: i })] });
    const p1 = (await history({ limit: '2' })).jsonBody;
    assert.deepEqual(p1.entries.map(e => e.after.s1), [5, 4]);
    const p2 = (await history({ limit: '2', before: p1.nextCursor })).jsonBody;
    assert.deepEqual(p2.entries.map(e => e.after.s1), [3, 2]);
    const p3 = (await history({ limit: '2', before: p2.nextCursor })).jsonBody;
    assert.deepEqual(p3.entries.map(e => e.after.s1), [1]);
    assert.equal(p3.nextCursor, null);
});

test('Zeitpunkt-Ansicht zeigt den damaligen Stand und was seither anders ist', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 4 })] });
    const t = tick();
    await saveEvals({ set: [ev('A', 'X', { s1: 1 }), ev('D', 'Y', { s1: 2 })],
                      remove: [{ evaluatorId: 'B', evaluatedUserId: 'X' }] });
    const snap = (await snapshot(t)).jsonBody;
    assert.deepEqual(find(snap.evaluations, 'A', 'X').skills, { s1: 4 });
    assert.deepEqual(find(snap.evaluations, 'B', 'X').skills, { s1: 2 });
    assert.equal(find(snap.evaluations, 'D', 'Y'), undefined);
    assert.equal(snap.differences.length, 3);
    assert.deepEqual(find(snap.differences, 'B', 'X'), { evaluatorId: 'B', evaluatedUserId: 'X', then: { s1: 2 }, now: null });
});

// ── Wiederherstellen ───────────────────────────────────────────────────────
test('einen Eintrag wiederherstellen setzt nur dieses Paar zurueck', async () => {
    await saveEvals({ remove: [{ evaluatorId: 'B', evaluatedUserId: 'X' }] });
    await saveEvals({ set: [ev('A', 'X', { s1: 5 })] }); // spaeter, von jemand anderem
    const lost = find((await history()).jsonBody.entries, 'B', 'X');
    const res = await restore({ entryId: lost.id });
    assert.equal(res.status, 200);
    assert.equal(res.jsonBody.restored, 1);
    const now = (await getProject()).evaluations;
    assert.deepEqual(find(now, 'B', 'X').skills, { s1: 2 });
    assert.deepEqual(find(now, 'A', 'X').skills, { s1: 5 }, 'spaetere Aenderung wurde ueberschrieben');
    assert.deepEqual(projectDoc().evaluations, LEGACY, 'Projekt-Dokument wurde veraendert');
});

test('Wiederherstellen erscheint selbst im Verlauf und laesst sich rueckgaengig machen', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 5 })] });
    const change = (await history()).jsonBody.entries[0];
    await restore({ entryId: change.id });
    const entries = (await history()).jsonBody.entries;
    assert.equal(entries[0].source, 'restore');
    assert.equal(entries[0].restoredFrom, change.id);
    await restore({ entryId: entries[0].id });
    assert.deepEqual(find((await getProject()).evaluations, 'A', 'X').skills, { s1: 5 });
});

test('Wiederherstellen einer neu angelegten Bewertung entfernt sie wieder', async () => {
    await saveEvals({ set: [ev('D', 'X', { s1: 1 })] });
    const entry = (await history()).jsonBody.entries[0];
    await restore({ entryId: entry.id });
    assert.equal(find((await getProject()).evaluations, 'D', 'X'), undefined);
});

test('Zeitpunkt wiederherstellen: nur ausgewaehlte Paare, alles andere bleibt', async () => {
    const t = tick();
    await saveEvals({ remove: [{ evaluatorId: 'B', evaluatedUserId: 'X' }, { evaluatorId: 'C', evaluatedUserId: 'Y' }] });
    await saveEvals({ set: [ev('A', 'X', { s1: 5 })] });
    const res = await restore({ at: t, pairs: [
        { evaluatorId: 'B', evaluatedUserId: 'X' }, { evaluatorId: 'C', evaluatedUserId: 'Y' }
    ] });
    assert.equal(res.jsonBody.restored, 2);
    assert.deepEqual(sortEv((await getProject()).evaluations), sortEv([
        ev('A', 'X', { s1: 5 }), ev('B', 'X', { s1: 2 }), ev('C', 'Y', { s1: 4, s2: 1 })
    ]));
});

test('Vorfall nachgestellt: veralteter Browser loescht fremde Bewertungen, ein Klick holt sie zurueck', async () => {
    // Drei Personen speichern ueber den neuen Weg ...
    await saveEvals({ set: [ev('K', 'K', { s1: 4, s2: 3 })] });
    await saveEvals({ set: [ev('M', 'M', { s1: 2, s2: 5 })] });
    const beforeIncident = tick();
    // ... dann setzt jemand mit veralteter Ansicht beide zurueck.
    await saveEvals({ remove: [{ evaluatorId: 'K', evaluatedUserId: 'K' }, { evaluatorId: 'M', evaluatedUserId: 'M' }] });
    await saveEvals({ set: [ev('A', 'Y', { s1: 1 })] }); // danach normale Arbeit
    const snap = (await snapshot(beforeIncident)).jsonBody;
    const lost = snap.differences.filter(d => d.now === null);
    assert.equal(lost.length, 2);
    await restore({ at: beforeIncident, pairs: lost.map(({ evaluatorId, evaluatedUserId }) => ({ evaluatorId, evaluatedUserId })) });
    const now = (await getProject()).evaluations;
    assert.deepEqual(find(now, 'K', 'K').skills, { s1: 4, s2: 3 });
    assert.deepEqual(find(now, 'M', 'M').skills, { s1: 2, s2: 5 });
    assert.deepEqual(find(now, 'A', 'Y').skills, { s1: 1 }, 'normale Arbeit danach ging verloren');
});

test('nichts zu tun: Wiederherstellen eines Stands, der schon gilt, schreibt nichts', async () => {
    await saveEvals({ set: [ev('A', 'X', { s1: 5 })] });
    await saveEvals({ set: [ev('A', 'X', { s1: 3 })] });
    const first = (await history()).jsonBody.entries[1]; // 3 → 5
    const count = historyDocs().length;
    const res = await restore({ entryId: first.id });
    assert.equal(res.jsonBody.restored, 0);
    assert.equal(historyDocs().length, count);
});

// ── Projekt: Personen und Kompetenzen ─────────────────────────────────────
test('Person entfernt: Eintrag mit Zusammenfassung, Wiederherstellen holt sie samt Bewertungen zurueck', async () => {
    const withoutC = USERS.filter(u => u.id !== 'C');
    await legacyPut({ users: withoutC });
    // wie das Frontend beim Speichern: Bewertungen der Person entfernen
    await saveEvals({ remove: [{ evaluatorId: 'C', evaluatedUserId: 'Y' }] });
    // danach kommt eine neue Person dazu
    await legacyPut({ users: [...withoutC, { id: 'Z', name: 'Zoe' }] });

    const entries = (await history()).jsonBody.entries;
    const removal = entries.find(e => e.kind === 'project' && e.summary.usersRemoved?.length);
    assert.deepEqual(removal.summary.usersRemoved, [{ id: 'C', name: 'Cem' }]);
    assert.equal(removal.changes, undefined, 'Liste soll keine grossen Blobs liefern');

    const res = await restore({ entryId: removal.id });
    assert.equal(res.status, 200);
    const p = await getProject();
    assert.deepEqual(p.users.map(u => u.id), ['A', 'B', 'C', 'X', 'Y', 'Z']);
    assert.deepEqual(find(p.evaluations, 'C', 'Y').skills, { s1: 4, s2: 1 });
});

test('Kompetenz geloescht: Wiederherstellen holt sie samt Zielwert zurueck, spaetere Aenderungen bleiben', async () => {
    await legacyPut({ template: { skills: [TEMPLATE.skills[0]], targetValues: { s1: 3 } } });
    await legacyPut({ template: { skills: [TEMPLATE.skills[0], { id: 's3', name: 'Copy' }], targetValues: { s1: 3, s3: 2 } } });
    const entries = (await history()).jsonBody.entries;
    const removal = entries.find(e => e.kind === 'project' && e.summary.skillsRemoved?.length);
    assert.deepEqual(removal.summary.skillsRemoved, [{ id: 's2', name: 'Research' }]);
    await restore({ entryId: removal.id });
    const t = projectDoc().template;
    assert.deepEqual(t.skills.map(s => s.id), ['s1', 's2', 's3']);
    assert.deepEqual(t.targetValues, { s1: 3, s2: 4, s3: 2 });
});

test('Projektname: Wiederherstellen nur, wenn seither nicht erneut umbenannt', async () => {
    await legacyPut({ name: 'Workshop 2' });
    await legacyPut({ name: 'Workshop 3' });
    const entries = (await history()).jsonBody.entries.filter(e => e.kind === 'project');
    const first = entries.find(e => e.summary.name.after === 'Workshop 2');
    const res = await restore({ entryId: first.id });
    assert.equal(res.jsonBody.restored, 0);
    assert.equal(projectDoc().name, 'Workshop 3');
});

test('Passwort-Hash landet nie im Verlauf', async () => {
    await legacyPut({ password: 'geheim123' });
    const docs = historyDocs();
    assert.equal(docs.length, 1);
    assert.equal(docs[0].passwordChanged, true);
    assert.ok(!JSON.stringify(docs).includes('scrypt'));
    assert.ok(!JSON.stringify(docs).includes('geheim'));
});

test('Speichern ohne Aenderungen in den Einstellungen legt keinen Eintrag an', async () => {
    // Das Frontend schickt beim Speichern immer Template und Personen mit —
    // in anderer Schluessel-Reihenfolge.
    await legacyPut({ template: { targetValues: { s2: 4, s1: 3 }, skills: TEMPLATE.skills }, users: USERS });
    assert.equal(historyDocs().length, 0);
});

// ── Zugriff und Eingaben ───────────────────────────────────────────────────
test('ohne Token: 401, unbekannter Eintrag: 404, fehlende Angaben: 400', async () => {
    const r = req('GET', PID);
    assert.equal((await historyHandler({ ...r, headers: { get: () => null } }, ctx)).status, 401);
    assert.equal((await restore({ entryId: 'gibtsnicht' })).status, 404);
    assert.equal((await restore({})).status, 400);
    assert.equal((await snapshot(null)).status, 400);
    assert.equal((await restore({ at: 1, pairs: 'alle' })).status, 400);
});

test('geloeschtes Projekt: Loeschen steht im Verlauf, Zugriff liefert 404', async () => {
    tick();
    await projectByIdHandler(req('DELETE', PID), ctx);
    const docs = historyDocs();
    assert.equal(docs.length, 1);
    assert.equal(docs[0].deleted, true);
    assert.equal((await history()).status, 404);
});
