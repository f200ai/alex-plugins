// A small client of a generic pager REST API, over ctx.http, and the rule that decides whether a page was acknowledged.
//   GET  /api/teams                -> { teams: [{ id, name, on_call }] }
//   POST /api/teams/<team>/pages   -> 201 { id, status, created_at, url }
//   GET  /api/pages/<id>           -> { id, team, status, created_at, acknowledged_at, acknowledged_by }, 404 when absent
import { ToolRefusal, type Http, type HttpResponse } from '@f200/alex-plugin';

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Team {
  id: string;
  name: string;
  /** Who is on call now, as the pager names them; null when nobody is. */
  on_call: string | null;
}

export interface NewPage {
  team: string;
  summary: string;
  severity: Severity;
  details: string | null;
  /** Set by the plugin only: the Alex approval, call and requester the page was sent for. */
  metadata: Record<string, string>;
}

export interface SentPage {
  id: string;
  status: string;
  created_at: string | null;
  url: string | null;
}

/** A page as the pager reports it, before the plugin decides what it means. */
export interface RawPage {
  id: string;
  team: string | null;
  status: string;
  created_at: string | null;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
}

export interface Pager {
  readonly host: string;
  listTeams(): Promise<Team[]>;
  sendPage(page: NewPage): Promise<SentPage>;
  getPage(id: string): Promise<RawPage | undefined>;
}

export type PageState = 'triggered' | 'acknowledged' | 'resolved' | 'unknown';

export interface Acknowledgement {
  state: PageState;
  acknowledged: boolean;
  acknowledged_by: string | null;
  acknowledged_at: string | null;
  seconds_to_acknowledge: number | null;
  /** Why the state is unknown; null when it is known. */
  unknown_reason: string | null;
}

const timeOf = (value: string | null) =>
  value !== null && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : Number.NaN;

/** Acknowledged only when the pager says so and gives a valid time. Anything else it cannot vouch for is unknown, not acknowledged. */
export function acknowledgement(page: RawPage): Acknowledgement {
  const unknown = (reason: string): Acknowledgement => ({
    state: 'unknown',
    acknowledged: false,
    acknowledged_by: null,
    acknowledged_at: null,
    seconds_to_acknowledge: null,
    unknown_reason: reason,
  });
  const ackAt = timeOf(page.acknowledged_at);
  const createdAt = timeOf(page.created_at);
  if (page.status === 'triggered') {
    return { ...unknown(''), state: 'triggered', unknown_reason: null };
  }
  if (page.status !== 'acknowledged' && page.status !== 'resolved') {
    return unknown(`the pager reports status ${JSON.stringify(page.status)}, which the plugin does not know`);
  }
  if (Number.isNaN(ackAt)) {
    if (page.status === 'resolved' && page.acknowledged_at === null) {
      return { ...unknown(''), state: 'resolved', unknown_reason: null };
    }
    return unknown(`the pager reports status ${page.status} without a valid acknowledged_at`);
  }
  if (!Number.isNaN(createdAt) && ackAt < createdAt) {
    return unknown(`acknowledged_at ${page.acknowledged_at} is before created_at ${page.created_at}`);
  }
  return {
    state: page.status,
    acknowledged: true,
    acknowledged_by: page.acknowledged_by,
    acknowledged_at: new Date(ackAt).toISOString(),
    seconds_to_acknowledge: Number.isNaN(createdAt) ? null : Math.round((ackAt - createdAt) / 1000),
    unknown_reason: null,
  };
}

export function sortTeams(teams: Team[]): Team[] {
  return [...teams].sort((a, b) => a.id.localeCompare(b.id, 'en'));
}

function str(value: unknown): string | null {
  if (typeof value === 'string' && value !== '') {
    return value;
  }
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
}

/** An answer the plugin cannot use: refused as an upstream fault, never guessed around. */
const malformed = (host: string, what: string) =>
  new ToolRefusal('upstream_status', `pager at ${host} returned ${what} that the plugin cannot read`);

function object(raw: unknown, host: string, what: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw malformed(host, what);
  }
  return raw as Record<string, unknown>;
}

/** The pager base URL, checked: a URL without credentials. Https and egress are ctx.http's to enforce. */
export function pagerUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', 'PAGER_URL is not a URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ToolRefusal('not_ready', 'PAGER_URL must not hold credentials: the token comes from PAGER_API_TOKEN');
  }
  return url;
}

export interface PagerOptions {
  /** ctx.http: https only, and only the hosts under egress. */
  http: Http;
  url: string;
  /** Sent as a bearer token; never logged, never put into an error. */
  token: string;
}

export function createPager(options: PagerOptions): Pager {
  const base = pagerUrl(options.url);
  const host = base.host;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
  const headers = { authorization: `Bearer ${options.token}`, accept: 'application/json' };

  async function request(method: 'GET' | 'POST', path: string, json?: unknown): Promise<HttpResponse> {
    const res = await options.http.request(`${root}${path}`, {
      method,
      headers,
      ...(json === undefined ? {} : { json }),
      timeoutMs: 15_000,
    });
    if (res.status === 401 || res.status === 403) {
      throw new ToolRefusal(
        'upstream_status',
        `pager at ${host} refused ${method} (HTTP ${res.status}): check PAGER_API_TOKEN and its scope`,
      );
    }
    return res;
  }

  function body(res: HttpResponse, what: string): Record<string, unknown> {
    if (!res.ok) {
      throw new ToolRefusal('upstream_status', `pager at ${host} answered HTTP ${res.status} for ${what}`);
    }
    let raw: unknown;
    try {
      raw = res.json();
    } catch {
      throw malformed(host, what);
    }
    return object(raw, host, what);
  }

  return {
    host,
    async listTeams() {
      const list = body(await request('GET', '/api/teams'), 'the team list');
      if (!Array.isArray(list['teams'])) {
        throw malformed(host, 'the team list');
      }
      return list['teams'].map((raw) => {
        const team = object(raw, host, 'a team');
        const id = str(team['id']);
        if (id === null) {
          throw malformed(host, 'a team without an id');
        }
        return { id, name: str(team['name']) ?? id, on_call: str(team['on_call']) };
      });
    },
    async sendPage(page) {
      const res = await request('POST', `/api/teams/${encodeURIComponent(page.team)}/pages`, {
        summary: page.summary,
        severity: page.severity,
        ...(page.details === null ? {} : { details: page.details }),
        metadata: page.metadata,
      });
      const sent = body(res, 'the new page');
      const id = str(sent['id']);
      if (id === null) {
        throw malformed(host, 'an accepted page without an id');
      }
      return {
        id,
        status: str(sent['status']) ?? 'unknown',
        created_at: str(sent['created_at']),
        url: str(sent['url']),
      };
    },
    async getPage(id) {
      const res = await request('GET', `/api/pages/${encodeURIComponent(id)}`);
      if (res.status === 404) {
        return undefined;
      }
      const page = body(res, `page ${id}`);
      return {
        id: str(page['id']) ?? id,
        team: str(page['team']),
        status: str(page['status']) ?? '',
        created_at: str(page['created_at']),
        acknowledged_at: str(page['acknowledged_at']),
        acknowledged_by: str(page['acknowledged_by']),
      };
    },
  };
}
