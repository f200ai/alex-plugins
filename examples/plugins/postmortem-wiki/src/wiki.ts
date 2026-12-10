// A small client of a generic wiki REST API, over ctx.http, and the rules that decide which page matches.
//   GET  /api/spaces/<space>/pages?title=&incident_id=&cursor=   -> { pages: [...], next_cursor }
//   GET  /api/spaces/<space>/pages/<id>                          -> a page, 404 when there is none
//   POST /api/spaces/<space>/pages                               -> 201 and the created page
import { ToolRefusal, type Http, type HttpResponse } from '@f200/alex-plugin';

export interface WikiPage {
  id: string;
  title: string;
  /** The incident the page is about, from the page property; null when the page has none. */
  incident_id: string | null;
  parent_id: string | null;
  url: string;
  updated_at: string | null;
}

export interface PageQuery {
  title?: string;
  incidentId?: string;
}

export interface NewPage {
  space: string;
  parentId: string;
  title: string;
  incidentId: string;
  bodyMarkdown: string;
  /** Page properties the plugin sets itself: the incident and the Alex approval the page was made for. */
  properties: Record<string, string>;
}

export interface Wiki {
  /** `live` for a real wiki, `fixture` for the built-in demo data. */
  readonly source: 'live' | 'fixture';
  /** Host of the wiki that is asked, with the port when it is not the default. */
  readonly host: string;
  /** Every page of the space the wiki returns for the query, before the plugin's own matching. */
  listPages(space: string, query: PageQuery): Promise<{ pages: WikiPage[]; truncated: boolean }>;
  getPage(space: string, id: string): Promise<WikiPage | undefined>;
  createPage(page: NewPage): Promise<WikiPage>;
}

/** At most this many list requests per query; past it the result says `truncated`. */
export const MAX_LIST_REQUESTS = 20;
const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

const normal = (text: string) => text.normalize('NFKC').toLowerCase();

/** True when the page is about the incident: its incident property, or the id as a word of its title. */
export function isAboutIncident(page: WikiPage, incidentId: string): boolean {
  const wanted = normal(incidentId);
  if (page.incident_id !== null && normal(page.incident_id) === wanted) {
    return true;
  }
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`).test(normal(page.title));
}

/** The plugin's own matching, so the verdict does not depend on how loosely a wiki searches. */
export function matchesQuery(page: WikiPage, query: PageQuery): boolean {
  if (query.title !== undefined && !normal(page.title).includes(normal(query.title))) {
    return false;
  }
  return query.incidentId === undefined || isAboutIncident(page, query.incidentId);
}

/** Sorted by title, then id, so the same pages always come back in the same order. */
export function sortPages(pages: WikiPage[]): WikiPage[] {
  return [...pages].sort((a, b) => a.title.localeCompare(b.title, 'en') || a.id.localeCompare(b.id, 'en'));
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') {
    return value;
  }
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

export function asPage(raw: unknown, host: string): WikiPage {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ToolRefusal('upstream_status', `wiki at ${host} returned a page that is not a JSON object`);
  }
  const page = raw as Record<string, unknown>;
  const id = text(page['id']);
  const title = typeof page['title'] === 'string' ? page['title'] : undefined;
  const url = text(page['url']);
  if (id === undefined || title === undefined || url === undefined) {
    throw new ToolRefusal('upstream_status', `wiki at ${host} returned a page without id, title or url`);
  }
  return {
    id,
    title,
    incident_id: text(page['incident_id']) ?? null,
    parent_id: text(page['parent_id']) ?? null,
    url,
    updated_at: text(page['updated_at']) ?? null,
  };
}

/**
 * The base URL of the wiki, checked before any request: a URL, without credentials in it. https and the
 * egress host are enforced by ctx.http.
 */
export function wikiBase(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', 'WIKI_URL is not a URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ToolRefusal('not_ready', 'WIKI_URL must not hold credentials: the token is WIKI_API_TOKEN');
  }
  return url;
}

export interface WikiOptions {
  http: Http;
  /** Base URL of the wiki, from wikiBase. */
  base: URL;
  /** Sent as a bearer token; never logged, never put into a refusal. */
  token: string;
}

export function createWiki(options: WikiOptions): Wiki {
  const { http, base } = options;
  const host = base.host;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  const authorization = `Bearer ${options.token}`;
  const spacePath = (space: string) => `/api/spaces/${encodeURIComponent(space)}/pages`;

  async function request(
    method: 'GET' | 'POST',
    path: string,
    query?: Record<string, string | undefined>,
    body?: unknown,
  ): Promise<HttpResponse> {
    const res = await http.request(`${root}${path}`, {
      method,
      headers: { authorization, accept: 'application/json' },
      ...(query === undefined ? {} : { query }),
      ...(body === undefined ? {} : { json: body }),
      timeoutMs: TIMEOUT_MS,
      maxResponseBytes: MAX_RESPONSE_BYTES,
    });
    if (res.status === 401 || res.status === 403) {
      throw new ToolRefusal(
        'upstream_status',
        `wiki at ${host} refused ${method} (HTTP ${res.status}): check WIKI_API_TOKEN and its scope`,
      );
    }
    return res;
  }

  function json(res: HttpResponse, what: string): unknown {
    try {
      return res.json();
    } catch {
      throw new ToolRefusal('upstream_status', `wiki at ${host} returned ${what} that is not JSON`);
    }
  }

  return {
    source: 'live',
    host,
    async listPages(space, query) {
      const pages: WikiPage[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < MAX_LIST_REQUESTS; i++) {
        const res = await request('GET', spacePath(space), {
          title: query.title,
          incident_id: query.incidentId,
          cursor,
        });
        if (res.status === 404) {
          throw new ToolRefusal('not_found', `wiki at ${host} has no space ${space}`);
        }
        if (!res.ok) {
          throw new ToolRefusal(
            'upstream_status',
            `wiki at ${host} answered HTTP ${res.status} for the pages of space ${space}`,
          );
        }
        const body = json(res, 'a page list') as { pages?: unknown; next_cursor?: unknown } | null;
        if (body === null || !Array.isArray(body.pages)) {
          throw new ToolRefusal('upstream_status', `wiki at ${host} returned a page list without pages`);
        }
        pages.push(...body.pages.map((raw) => asPage(raw, host)));
        cursor = text(body.next_cursor);
        if (cursor === undefined) {
          return { pages, truncated: false };
        }
      }
      return { pages, truncated: true };
    },
    async getPage(space, id) {
      const res = await request('GET', `${spacePath(space)}/${encodeURIComponent(id)}`);
      if (res.status === 404) {
        return undefined;
      }
      if (!res.ok) {
        throw new ToolRefusal(
          'upstream_status',
          `wiki at ${host} answered HTTP ${res.status} for page ${id} of space ${space}`,
        );
      }
      return asPage(json(res, 'a page'), host);
    },
    async createPage(page) {
      const res = await request('POST', spacePath(page.space), undefined, {
        title: page.title,
        parent_id: page.parentId,
        incident_id: page.incidentId,
        body_markdown: page.bodyMarkdown,
        properties: page.properties,
      });
      if (res.status !== 200 && res.status !== 201) {
        throw new ToolRefusal(
          'upstream_status',
          `wiki at ${host} answered HTTP ${res.status} to the new page in space ${page.space}`,
        );
      }
      return asPage(json(res, 'the created page'), host);
    },
  };
}
