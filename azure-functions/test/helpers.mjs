// Gemeinsame Test-Helfer: In-Memory-Cosmos und Request-Attrappen.
// Bildet die Teile der Cosmos-API nach, die die Functions benutzen.

import { issueToken } from '../src/lib/auth.js';

// ── In-Memory-Cosmos ───────────────────────────────────────────────────────
export function fakeContainer() {
    const store = new Map(); // `${pk}|${id}` → doc
    let etagCounter = 0;
    const key = (pk, id) => `${pk}|${id}`;
    const clone = d => JSON.parse(JSON.stringify(d));
    const write = (doc) => {
        const stored = { ...clone(doc), _etag: `"e${++etagCounter}"` };
        store.set(key(doc.TeamId, doc.id), stored);
        return { resource: clone(stored) };
    };
    const api = {
        store,
        /** Optional: (doc) => true laesst `create` fuer dieses Dokument scheitern. */
        failCreate: null,
        item(id, pk) {
            return {
                async read() {
                    const d = store.get(key(pk, id));
                    return { resource: d ? clone(d) : undefined };
                }
            };
        },
        items: {
            async create(doc) {
                if (api.failCreate && api.failCreate(doc)) {
                    const e = new Error('service unavailable'); e.code = 503; throw e;
                }
                if (store.has(key(doc.TeamId, doc.id))) {
                    const e = new Error('conflict'); e.code = 409; throw e;
                }
                return write(doc);
            },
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
    return api;
}

// ── Helfer ─────────────────────────────────────────────────────────────────
export const ctx = { log() {}, error() {}, warn() {}, info() {} };

export function req(method, id, { body, headers = {}, action, query = {} } = {}) {
    const h = new Map(Object.entries({
        authorization: `Bearer ${issueToken(id)}`,
        ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
    }));
    return {
        method,
        params: action ? { id, action } : { id },
        query: new URLSearchParams(query),
        headers: { get: k => h.get(k.toLowerCase()) ?? null },
        text: async () => (body === undefined ? '' : JSON.stringify(body))
    };
}

export const ev = (evaluatorId, evaluatedUserId, skills) => ({ evaluatorId, evaluatedUserId, skills });
export const sortEv = list => [...list].sort((a, b) =>
    (a.evaluatorId + a.evaluatedUserId).localeCompare(b.evaluatorId + b.evaluatedUserId));

