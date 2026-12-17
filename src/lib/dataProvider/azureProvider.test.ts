import { describe, it, expect, vi, afterEach } from 'vitest';
import { createAzureProvider, ServerUnavailableError } from './azureProvider';

const provider = () => createAzureProvider({ baseUrl: 'https://api.example' });

function respond(status: number, body: unknown) {
  return vi.fn().mockResolvedValue(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('validatePassword', () => {
  it('returns true and stores the token for a correct password', async () => {
    vi.stubGlobal('fetch', respond(200, { valid: true, token: 'tok' }));
    await expect(provider().validatePassword('p1', 'secret')).resolves.toBe(true);
    expect(sessionStorage.getItem('sg_token:p1')).toBe('tok');
  });

  it('returns false only when the server says the password is wrong', async () => {
    vi.stubGlobal('fetch', respond(200, { valid: false }));
    await expect(provider().validatePassword('p1', 'nope')).resolves.toBe(false);
  });

  // Regression: a blocked request (CORS, offline, server down) used to be
  // reported as "Falsches Passwort", which hid the real problem.
  it('throws ServerUnavailableError when the request cannot reach the server', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(provider().validatePassword('p1', 'secret')).rejects.toBeInstanceOf(ServerUnavailableError);
  });

  it('throws ServerUnavailableError on a server error', async () => {
    vi.stubGlobal('fetch', respond(500, { error: 'internal error' }));
    await expect(provider().validatePassword('p1', 'secret')).rejects.toBeInstanceOf(ServerUnavailableError);
  });

  it('reports rate limiting as its own status', async () => {
    vi.stubGlobal('fetch', respond(429, { error: 'too many attempts' }));
    await expect(provider().validatePassword('p1', 'secret')).rejects.toMatchObject({ status: 429 });
  });
});

describe('getProjects / createProject', () => {
  it('getProjects throws ServerUnavailableError when the server is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(provider().getProjects()).rejects.toBeInstanceOf(ServerUnavailableError);
  });

  it('createProject throws ServerUnavailableError when the server is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(provider().createProject('X', 'pw')).rejects.toBeInstanceOf(ServerUnavailableError);
  });
});

describe('updateEvaluations', () => {
  const a = { evaluatorId: 'A', evaluatedUserId: 'X', skills: { s1: 3 } };
  const b = { evaluatorId: 'B', evaluatedUserId: 'X', skills: { s1: 1 } };

  // Regression: zwei Personen bewerten gleichzeitig. Der 412-Retry hat einen
  // frischen ETag geholt, aber die veraltete Liste nochmals geschickt — und
  // damit die Bewertung der anderen Person geloescht.
  it('re-reads the server state after a 412 instead of resending a stale list', async () => {
    const puts: unknown[] = [];
    let serverEvals = [b];
    let etag = '"1"';
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        const ifMatch = (init.headers as Record<string, string>)['If-Match'];
        if (ifMatch !== etag) {
          return new Response(JSON.stringify({ error: 'etag mismatch' }), { status: 412 });
        }
        const body = JSON.parse(init.body as string);
        puts.push(body);
        serverEvals = body.evaluations;
        etag = `"${Number(etag.slice(1, -1)) + 1}"`;
        return new Response(JSON.stringify({}), { status: 200, headers: { ETag: etag } });
      }
      const res = new Response(JSON.stringify({ id: 'p1', evaluations: serverEvals }), {
        status: 200, headers: { ETag: etag },
      });
      return res;
    });
    vi.stubGlobal('fetch', fetchMock);

    const p = provider();
    // Jemand anders speichert zwischen unserem GET und unserem PUT.
    let first = true;
    const saved = await p.updateEvaluations('p1', current => {
      if (first) {
        first = false;
        serverEvals = [b, { evaluatorId: 'C', evaluatedUserId: 'X', skills: { s1: 2 } }];
        etag = '"9"';
      }
      return [...current.filter(e => e.evaluatorId !== 'A'), a];
    });

    expect(saved.map(e => e.evaluatorId).sort()).toEqual(['A', 'B', 'C']);
    expect(serverEvals.map(e => e.evaluatorId).sort()).toEqual(['A', 'B', 'C']);
    expect(puts).toHaveLength(1);
  });

  it('sends allowEmpty when the result is deliberately empty', async () => {
    let putBody: Record<string, unknown> | null = null;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putBody = JSON.parse(init.body as string);
        return new Response('{}', { status: 200, headers: { ETag: '"2"' } });
      }
      return new Response(JSON.stringify({ evaluations: [a] }), { status: 200, headers: { ETag: '"1"' } });
    }));
    await provider().updateEvaluations('p1', () => []);
    expect(putBody).toEqual({ evaluations: [], allowEmpty: true });
  });
});
