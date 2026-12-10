import { ToolRefusal } from './refusal.ts';

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Defaults of ctx.http. Every one can be lowered or raised per request. */
export const HTTP_DEFAULTS = {
  timeoutMs: 30_000,
  /** Retries after the first attempt, for idempotent methods only. */
  retries: 3,
  backoffMs: 250,
  /** The longest Retry-After honoured; a longer one is cut to this. */
  maxRetryAfterMs: 30_000,
  maxResponseBytes: 10 * 1024 * 1024,
} as const;

const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const RETRY_STATUS = new Set([429, 502, 503, 504]);

export type Query = Record<string, string | number | boolean | undefined>;

export interface HttpRequest {
  method?: string;
  headers?: Record<string, string>;
  /** Added to the URL's query string; undefined values are skipped. */
  query?: Query;
  /** Sent as JSON with content-type application/json. */
  json?: unknown;
  /** A raw body, when the upstream does not take JSON. */
  body?: string;
  timeoutMs?: number;
  /** Retries after the first attempt. Only idempotent methods retry, whatever this says. */
  retries?: number;
  maxResponseBytes?: number;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  url: string;
  headers: Headers;
  text: string;
  /** The body parsed as JSON. Throws when it is not JSON. */
  json<T = unknown>(): T;
}

/** How the next page is found. */
export type NextPage =
  /** A cursor from the body goes into the query parameter `param` of the first URL. */
  | { kind: 'cursor'; param: string; cursor: (body: unknown) => string | null | undefined }
  /** The `Link: <url>; rel="next"` header, or a URL the body names. */
  | { kind: 'link'; link?: (body: unknown) => string | null | undefined }
  /** A page number in the query parameter `param`, from `start` (default 1), until a page has no items. */
  | { kind: 'page'; param: string; start?: number };

export interface Paginate<T> {
  /** The items of one page body. */
  items: (body: unknown) => readonly T[];
  next: NextPage;
  /** Default 20. */
  maxPages?: number;
  /** Default 1000. */
  maxItems?: number;
  request?: HttpRequest;
}

export interface Paged<T> {
  items: T[];
  pages: number;
  /** False when a page or item cap stopped the walk before the upstream ran out of pages. */
  complete: boolean;
}

/**
 * HTTP for a handler, bound to the plugin's `egress`: a host outside it, or plain http, is refused
 * before any I/O, naming the host. Timeouts, retries of idempotent methods on 429/502/503/504 (with
 * Retry-After), cancellation by Alex and a response size cap are built in.
 */
export interface Http {
  request(url: string | URL, init?: HttpRequest): Promise<HttpResponse>;
  /** GET, then the body as JSON. A status that is not 2xx is a refusal: `not_found` for 404, else `upstream_status`. */
  getJson<T = unknown>(url: string | URL, init?: HttpRequest): Promise<T>;
  /** Sends `json` with `method`, then the body as JSON (undefined for an empty body). Statuses as getJson. */
  sendJson<T = unknown>(method: string, url: string | URL, json: unknown, init?: HttpRequest): Promise<T>;
  /** Walks pages with caps; `complete` says whether the walk reached the end. */
  paginate<T>(url: string | URL, options: Paginate<T>): Promise<Paged<T>>;
}

export interface HttpOptions {
  egress: readonly string[];
  /** Aborted when Alex cancels the call. */
  signal: AbortSignal;
  fetch?: Fetch;
  backoffMs?: number;
}

/** Whether `host` is listed in `egress`: exactly, or under a `*.` entry (a subdomain, never the bare domain). */
export function egressAllows(egress: readonly string[], host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  return egress.some((entry) => (entry.startsWith('*.') ? name.endsWith(entry.slice(1)) : entry === name));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function retryAfterMs(header: string | null, now: number): number | undefined {
  if (header === null) {
    return undefined;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

async function readCapped(response: Response, limit: number, host: string): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    throw new ToolRefusal('response_too_large', `${host} answered ${declared} bytes, more than the cap of ${limit}`);
  }
  if (response.body === null) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new ToolRefusal('response_too_large', `${host} answered more than the cap of ${limit} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function target(url: string | URL, query: Query | undefined, egress: readonly string[]): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') {
    throw new ToolRefusal('egress_denied', `${parsed.host}: only https is allowed, not ${parsed.protocol}`);
  }
  if (!egressAllows(egress, parsed.hostname)) {
    throw new ToolRefusal('egress_denied', `${parsed.hostname} is not in the plugin's egress list`);
  }
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) {
      parsed.searchParams.set(key, String(value));
    }
  }
  return parsed;
}

function statusRefusal(response: HttpResponse, host: string): ToolRefusal {
  const reason = response.status === 404 ? 'not_found' : 'upstream_status';
  return new ToolRefusal(reason, `${host} answered ${response.status}`);
}

function parseJson<T>(text: string, host: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ToolRefusal('upstream_status', `${host} answered a body that is not JSON`);
  }
}

function nextLinkHeader(header: string | null): string | undefined {
  for (const part of (header ?? '').split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return undefined;
}

export function createHttp(options: HttpOptions): Http {
  const doFetch = options.fetch ?? globalThis.fetch;
  const backoff = options.backoffMs ?? HTTP_DEFAULTS.backoffMs;

  const request = async (url: string | URL, init: HttpRequest = {}): Promise<HttpResponse> => {
    const method = (init.method ?? 'GET').toUpperCase();
    const to = target(url, init.query, options.egress);
    const host = to.hostname;
    const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
    let body = init.body;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers['content-type'] = 'application/json';
    }
    const retries = IDEMPOTENT.has(method) ? Math.max(0, init.retries ?? HTTP_DEFAULTS.retries) : 0;
    const timeout = AbortSignal.timeout(init.timeoutMs ?? HTTP_DEFAULTS.timeoutMs);
    const signal = AbortSignal.any([options.signal, timeout]);

    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await doFetch(to, { method, headers, body, signal, redirect: 'manual' });
      } catch (err) {
        if (options.signal.aborted) {
          throw err;
        }
        if (timeout.aborted) {
          throw new ToolRefusal('timeout', `${host} did not answer in ${init.timeoutMs ?? HTTP_DEFAULTS.timeoutMs} ms`);
        }
        if (attempt < retries) {
          await sleep(backoff * 2 ** attempt, signal);
          continue;
        }
        throw new ToolRefusal('upstream_unreachable', `${host} could not be reached`);
      }
      if (RETRY_STATUS.has(response.status) && attempt < retries) {
        const wait = retryAfterMs(response.headers.get('retry-after'), Date.now()) ?? backoff * 2 ** attempt;
        await response.body?.cancel();
        await sleep(Math.min(wait, HTTP_DEFAULTS.maxRetryAfterMs), signal);
        continue;
      }
      const text = await readCapped(response, init.maxResponseBytes ?? HTTP_DEFAULTS.maxResponseBytes, host);
      return {
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        url: to.toString(),
        headers: response.headers,
        text,
        json: <T>() => parseJson<T>(text, host),
      };
    }
  };

  const sendJson = async <T>(method: string, url: string | URL, json: unknown, init: HttpRequest = {}): Promise<T> => {
    const response = await request(url, { ...init, method, ...(json === undefined ? {} : { json }) });
    if (!response.ok) {
      throw statusRefusal(response, new URL(response.url).hostname);
    }
    return (response.text === '' ? undefined : response.json<T>()) as T;
  };

  const paginate = async <T>(url: string | URL, opts: Paginate<T>): Promise<Paged<T>> => {
    const maxPages = opts.maxPages ?? 20;
    const maxItems = opts.maxItems ?? 1000;
    const items: T[] = [];
    const first = new URL(url);
    let pageNumber = opts.next.kind === 'page' ? (opts.next.start ?? 1) : 0;
    let next: URL | undefined = first;
    let pages = 0;
    while (next !== undefined) {
      if (pages >= maxPages || items.length >= maxItems) {
        return { items: items.slice(0, maxItems), pages, complete: false };
      }
      const query: Query = opts.next.kind === 'page' ? { [opts.next.param]: pageNumber } : {};
      const response = await request(next, { ...opts.request, query: { ...opts.request?.query, ...query } });
      if (!response.ok) {
        throw statusRefusal(response, next.hostname);
      }
      const body = response.json();
      const pageItems = opts.items(body);
      pages += 1;
      items.push(...pageItems);
      next = undefined;
      if (opts.next.kind === 'cursor') {
        const cursor = opts.next.cursor(body);
        if (cursor) {
          next = new URL(first);
          next.searchParams.set(opts.next.param, cursor);
        }
      } else if (opts.next.kind === 'link') {
        const link = opts.next.link?.(body) ?? nextLinkHeader(response.headers.get('link'));
        next = link ? new URL(link, response.url) : undefined;
      } else if (pageItems.length > 0) {
        pageNumber += 1;
        next = first;
      }
    }
    const complete = items.length <= maxItems;
    return { items: items.slice(0, maxItems), pages, complete };
  };

  return {
    request,
    getJson: (url, init) => sendJson('GET', url, undefined, init),
    sendJson,
    paginate,
  };
}
