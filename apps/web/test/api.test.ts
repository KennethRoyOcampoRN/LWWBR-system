import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiRequestError } from '../src/lib/api.js';

function jsonResponse(status: number, body: unknown) {
  return Promise.resolve({
    status,
    ok: status >= 200 && status < 300,
    json: () => Promise.resolve(body),
  } as Response);
}

describe('api client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('transparently refreshes and retries once on a 401, then returns the retried result', async () => {
    let usersCallCount = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/users')) {
        usersCallCount += 1;
        if (usersCallCount === 1) {
          return jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } });
        }
        return jsonResponse(200, { users: [{ id: 'u1' }] });
      }
      if (url.endsWith('/auth/refresh')) {
        return jsonResponse(200, { ok: true });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await api.get<{ users: unknown[] }>('/users');

    expect(result.users).toHaveLength(1);
    expect(usersCallCount).toBe(2);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/auth/refresh'), expect.anything());
  });

  it('surfaces the original 401 when the refresh attempt itself fails', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/users')) {
        return jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } });
      }
      if (url.endsWith('/auth/refresh')) {
        return jsonResponse(401, { error: { code: 'SESSION_EXPIRED', message: 'no valid refresh token' } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.get('/users')).rejects.toMatchObject(
      new ApiRequestError(401, 'UNAUTHENTICATED', 'expired'),
    );
    // Exactly one refresh attempt, one retry of the original request —
    // never a second refresh call chasing the retry's own 401.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not attempt a refresh loop when /auth/refresh itself 401s directly', async () => {
    const fetchMock = vi.fn(() =>
      jsonResponse(401, { error: { code: 'SESSION_EXPIRED', message: 'expired' } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.post('/auth/refresh')).rejects.toBeInstanceOf(ApiRequestError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('upload() sends a FormData body with no explicit Content-Type — the browser must set its own multipart boundary', async () => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body;
      expect(body).toBeInstanceOf(FormData);
      expect((body as FormData).get('file')).toBeInstanceOf(File);
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.['Content-Type']).toBeUndefined();
      return jsonResponse(201, { file: { id: 'file_1' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const file = new File([new Uint8Array([1, 2, 3])], 'issue.jpg', { type: 'image/jpeg' });
    const result = await api.upload<{ file: { id: string } }>('/files', file);

    expect(result.file.id).toBe('file_1');
  });
});

describe('a failure that is not one of the API\'s own answers', () => {
  const failure = (answer: () => Promise<Response>) => {
    vi.stubGlobal('fetch', vi.fn(answer));
    return api.post('/bookings', {}).catch((error: unknown) => error as Error);
  };

  it('says the computer could not be reached, not that fetch failed', async () => {
    const error = await failure(() => Promise.reject(new TypeError('Failed to fetch')));
    expect(error).toMatchObject({ name: 'ApiRequestError', code: 'UNREACHABLE', message: expect.stringContaining("Check this device's wifi") });
  });

  it('says what to do when the answer cannot be read', async () => {
    const error = await failure(() => Promise.resolve(new Response('<html>', { status: 502 })));
    expect(error).toMatchObject({ status: 502, message: expect.stringContaining('reload the page and check') });
  });
});
