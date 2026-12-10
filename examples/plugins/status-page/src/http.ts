// JSON over ctx.http to one upstream with a bearer token. ctx.http allows https only and only the hosts under
// egress. Refusals name the host, the method, the path and the HTTP status, never the token, the query
// string or a response body.
import { ToolRefusal, type Http, type HttpRequest } from '@f200/alex-plugin';
import type { z } from 'zod';

type Query = NonNullable<HttpRequest['query']>;

export interface JsonClient {
  /** Host of the upstream, with the port when it is not the default. */
  readonly host: string;
  request<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    schema: z.ZodType<T>,
    options?: { query?: Query; body?: unknown },
  ): Promise<T>;
}

export interface JsonClientOptions {
  http: Http;
  /** Name of the config entry that held `url`, so that a refusal can name it. */
  urlConfig: string;
  url: string;
  /** Name of the secret that held `token`, so that a refusal can name it without its value. */
  tokenSecret: string;
  token: string;
  timeoutMs?: number;
}

/** The base URL of an upstream: no credentials and no query string in it. ctx.http checks https and egress. */
function baseUrl(name: string, raw: string): URL {
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', `${name} is not a URL`);
  }
  if (base.username !== '' || base.password !== '' || base.search !== '') {
    throw new ToolRefusal('not_ready', `${name} must hold no credentials and no query string`);
  }
  return base;
}

export function createJsonClient(options: JsonClientOptions): JsonClient {
  const base = baseUrl(options.urlConfig, options.url);
  const host = base.host;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;

  return {
    host,
    async request(method, path, schema, request = {}) {
      const res = await options.http.request(`${root}${path}`, {
        method,
        headers: { authorization: `Bearer ${options.token}` },
        timeoutMs: options.timeoutMs ?? 15_000,
        ...(request.query === undefined ? {} : { query: request.query }),
        ...(request.body === undefined ? {} : { json: request.body }),
      });
      if (res.status === 404) {
        throw new ToolRefusal('not_found', `${host} answered HTTP 404 to ${method} ${path}`);
      }
      if (!res.ok) {
        const hint = res.status === 401 || res.status === 403 ? `: check ${options.tokenSecret} and its scope` : '';
        throw new ToolRefusal('upstream_status', `${host} answered HTTP ${res.status} to ${method} ${path}${hint}`);
      }
      let json: unknown;
      try {
        json = res.json();
      } catch {
        throw new ToolRefusal('upstream_status', `${host} answered ${method} ${path} with a body that is not JSON`);
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) {
        const paths = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'))].sort();
        throw new ToolRefusal(
          'upstream_status',
          `${host} answered ${method} ${path} in an unexpected shape at ${paths.join(', ')}`,
        );
      }
      return parsed.data;
    },
  };
}
