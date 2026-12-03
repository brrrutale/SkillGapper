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
