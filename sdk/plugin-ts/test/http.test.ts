import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHttp, HTTP_DEFAULTS, ToolRefusal, type Fetch, type Http } from '../src/index.ts';

const HOST = 'api.example.com';
const BASE = `https://${HOST}/v1/items`;

interface Upstream {
  fetch: Fetch;
  calls: { method: string; url: string }[];
}

/** A fake upstream: `respond` answers each request; every request is recorded in order. */
function upstream(respond: (url: URL, attempt: number) => Response): Upstream {
  const calls: { method: string; url: string }[] = [];
  const fetch: Fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push({ method: init?.method ?? 'GET', url: url.toString() });
    return Promise.resolve(respond(url, calls.length));
  };
  return { fetch, calls };
}

function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...headers } });
}

function status(code: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: code }), { status: code, headers });
}

function http(fake: Upstream, signal = new AbortController().signal): Http {
  return createHttp({ egress: [HOST], signal, fetch: fake.fetch, backoffMs: 0 });
}

/** Item ids 1..total, served `size` per page. */
function catalog(total: number, size: number) {
  const ids = Array.from({ length: total }, (_, index) => index + 1);
  return (offset: number) => ids.slice(offset, offset + size).map((id) => ({ id }));
}

const itemsOf = (body: unknown) => (body as { items: { id: number }[] }).items;

describe('ctx.http paginate', () => {
  it('follows a cursor across pages and concatenates them, complete when the upstream runs out', async () => {
    const page = catalog(7, 3);
    const fake = upstream((url) => {
      const offset = Number(url.searchParams.get('cursor') ?? '0');
      const next = offset + 3 < 7 ? String(offset + 3) : null;
      return json({ items: page(offset), next });
    });

    const result = await http(fake).paginate(BASE, {
      items: itemsOf,
      next: { kind: 'cursor', param: 'cursor', cursor: (body) => (body as { next: string | null }).next },
    });

    expect(result).toEqual({ items: page(0).concat(page(3), page(6)), pages: 3, complete: true });
    expect(fake.calls.map((call) => call.url)).toEqual([BASE, `${BASE}?cursor=3`, `${BASE}?cursor=6`]);
  });

  it('follows the Link header with rel="next"', async () => {
    const page = catalog(4, 2);
    const fake = upstream((url) => {
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const headers: Record<string, string> =
        offset === 0 ? { link: `<${BASE}?offset=2>; rel="next", <${BASE}?offset=0>; rel="first"` } : {};
      return json({ items: page(offset) }, headers);
    });

    const result = await http(fake).paginate(BASE, { items: itemsOf, next: { kind: 'link' } });

    expect(result).toEqual({ items: page(0).concat(page(2)), pages: 2, complete: true });
  });

  it('counts page numbers from start until a page has no items', async () => {
    const page = catalog(5, 2);
    const fake = upstream((url) => json({ items: page((Number(url.searchParams.get('page')) - 1) * 2) }));

    const result = await http(fake).paginate(BASE, { items: itemsOf, next: { kind: 'page', param: 'page' } });

    expect(result).toEqual({ items: page(0).concat(page(2), page(4)), pages: 4, complete: true });
    expect(fake.calls.map((call) => new URL(call.url).searchParams.get('page'))).toEqual(['1', '2', '3', '4']);
  });

  it('stops at maxPages and says the list is not complete', async () => {
    const page = catalog(10, 2);
    const fake = upstream((url) => json({ items: page((Number(url.searchParams.get('page')) - 1) * 2) }));

    const result = await http(fake).paginate(BASE, {
      items: itemsOf,
      next: { kind: 'page', param: 'page' },
      maxPages: 2,
    });

    expect(result).toEqual({ items: page(0).concat(page(2)), pages: 2, complete: false });
    expect(fake.calls).toHaveLength(2);
  });

  it('stops at maxItems, cuts the list to it and says it is not complete', async () => {
    const page = catalog(10, 3);
    const fake = upstream((url) => json({ items: page((Number(url.searchParams.get('page')) - 1) * 3) }));

    const result = await http(fake).paginate(BASE, {
      items: itemsOf,
      next: { kind: 'page', param: 'page' },
      maxItems: 4,
    });

    expect(result).toEqual({ items: page(0).concat(page(3)).slice(0, 4), pages: 2, complete: false });
    expect(fake.calls).toHaveLength(2);
  });

  it('refuses a page that is not 2xx with upstream_status', async () => {
    const fake = upstream((_url, attempt) => (attempt === 1 ? json({ items: [{ id: 1 }], next: 'b' }) : status(500)));

    const walk = http(fake).paginate(BASE, {
      items: itemsOf,
      next: { kind: 'cursor', param: 'cursor', cursor: (body) => (body as { next: string }).next },
    });

    await expect(walk).rejects.toMatchObject({ reason: 'upstream_status' });
  });

  it('refuses a host outside egress before any request', async () => {
    const fake = upstream(() => json({ items: [] }));

    const walk = http(fake).paginate('https://other.example.org/items', { items: itemsOf, next: { kind: 'link' } });

    await expect(walk).rejects.toMatchObject({ reason: 'egress_denied' });
    expect(fake.calls).toEqual([]);
  });
});

/** Lets the request reach its retry wait: the one fake timer, armed at fake time zero. */
async function untilWaiting(): Promise<void> {
  while (vi.getTimerCount() === 0) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('ctx.http retries', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const code of [429, 502, 503, 504]) {
    it(`retries an idempotent GET after ${code}`, async () => {
      const fake = upstream((_url, attempt) => (attempt === 1 ? status(code) : json({ ok: true })));

      const response = await http(fake).request(BASE);

      expect(response.status).toBe(200);
      expect(fake.calls).toHaveLength(2);
    });
  }

  it('does not retry a status outside 429/502/503/504', async () => {
    const fake = upstream(() => status(500));

    const response = await http(fake).request(BASE);

    expect(response.status).toBe(500);
    expect(fake.calls).toHaveLength(1);
  });

  it('never retries a POST, even when asked to', async () => {
    const fake = upstream(() => status(503));

    const response = await http(fake).request(BASE, { method: 'POST', json: { name: 'a' }, retries: 5 });

    expect(response.status).toBe(503);
    expect(fake.calls.map((call) => call.method)).toEqual(['POST']);
  });

  it('returns the last answer once the retries are spent, and getJson refuses it with upstream_status', async () => {
    const fake = upstream(() => status(503));

    const response = await http(fake).request(BASE);

    expect(response.status).toBe(503);
    expect(response.ok).toBe(false);
    expect(fake.calls).toHaveLength(1 + HTTP_DEFAULTS.retries);

    const refused = await http(upstream(() => status(503)))
      .getJson(BASE)
      .catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ToolRefusal);
    expect(refused).toMatchObject({ reason: 'upstream_status', message: `${HOST} answered 503` });
  });

  it('takes the retry count of the request', async () => {
    const fake = upstream(() => status(502));

    await http(fake).request(BASE, { retries: 1 });

    expect(fake.calls).toHaveLength(2);
  });

  it('waits as long as Retry-After says before the next attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = upstream((_url, attempt) => (attempt === 1 ? status(429, { 'retry-after': '2' }) : json({})));

    const pending = http(fake).request(BASE);
    await untilWaiting();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fake.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);

    expect((await pending).status).toBe(200);
    expect(fake.calls).toHaveLength(2);
  });

  it('cuts a longer Retry-After to maxRetryAfterMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = upstream((_url, attempt) => (attempt === 1 ? status(503, { 'retry-after': '3600' }) : json({})));

    const pending = http(fake).request(BASE);
    await untilWaiting();
    await vi.advanceTimersByTimeAsync(HTTP_DEFAULTS.maxRetryAfterMs - 1);
    expect(fake.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);

    expect((await pending).status).toBe(200);
    expect(fake.calls).toHaveLength(2);
  });

  it('stops waiting when the call is cancelled, and makes no further attempt', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const controller = new AbortController();
    const fake = upstream(() => status(429, { 'retry-after': '10' }));

    const pending = http(fake, controller.signal).request(BASE);
    const settled = expect(pending).rejects.toThrow('cancelled by Alex');
    await untilWaiting();
    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort(new Error('cancelled by Alex'));

    await settled;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake.calls).toHaveLength(1);
  });
});
