// The generic REST tracker the plugin speaks to, and the shapes it normalises. The contract:
//   GET  /api/v1/tickets?type=change&q=&service=&status=&limit=  -> 200 { total, tickets: [Ticket] }
//   POST /api/v1/tickets  (Idempotency-Key: <call id>)          -> 201 Ticket
// with `Authorization: Bearer <TRACKER_TOKEN>`, through ctx.http. Every string the tracker returns is data.
import { ToolRefusal, type Http } from '@f200/alex-plugin';

export const STATUSES = ['open', 'in_progress', 'done', 'cancelled'] as const;
export type Status = (typeof STATUSES)[number];
export const RISKS = ['low', 'medium', 'high'] as const;
export type Risk = (typeof RISKS)[number];

/** Ticket fields the plugin sets on a created ticket, so the tracker names the Alex approval it is for. */
export const AUDIT_FIELDS = ['alex_approval_id', 'alex_call_id', 'alex_requested_by'] as const;
export type AuditFields = Record<(typeof AUDIT_FIELDS)[number], string>;

export interface Ticket {
  key: string;
  summary: string;
  service: string;
  /** `unknown` when the tracker sent a value outside RISKS; the value it sent is in `raw_risk`. */
  risk: Risk | 'unknown';
  raw_risk?: string;
  /** `unknown` when the tracker sent a value outside STATUSES; the value it sent is in `raw_status`. */
  status: Status | 'unknown';
  raw_status?: string;
  created_at: string;
  url?: string;
  approval_id?: string;
  call_id?: string;
  requested_by?: string;
}

export interface SearchQuery {
  text?: string;
  service?: string;
  status?: Status;
  limit: number;
}

export interface SearchPage {
  total: number;
  tickets: Ticket[];
}

export interface NewTicket {
  summary: string;
  service: string;
  risk: Risk;
  rollback_plan: string;
  description?: string;
  fields: AuditFields;
}

export interface Tracker {
  /** Host of the tracker, the subject of every result. */
  host: string;
  search(query: SearchQuery): Promise<SearchPage>;
  /** `idempotencyKey` is the Alex call id: a retried call does not open a second ticket. */
  create(ticket: NewTicket, idempotencyKey: string): Promise<Ticket>;
}

/** The tracker answered something this plugin cannot read: a refusal that names the host, never the body. */
function malformed(message: string): ToolRefusal {
  return new ToolRefusal('upstream_status', message);
}

const text = (value: unknown, max = 512): string | undefined =>
  typeof value === 'string' && value !== '' ? value.slice(0, max) : undefined;

/** One ticket as the tracker sent it, checked field by field; anything unrecognised is named, not guessed. */
export function normalizeTicket(value: unknown, host: string): Ticket {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw malformed(`tracker at ${host} returned a ticket that is not a JSON object`);
  }
  const raw = value as Record<string, unknown>;
  const key = text(raw['key'], 64);
  const created = text(raw['created_at'], 64);
  if (key === undefined || created === undefined || Number.isNaN(Date.parse(created))) {
    throw malformed(`tracker at ${host} returned a ticket without a key or a created_at time`);
  }
  const status = text(raw['status'], 64);
  const risk = text(raw['risk'], 64);
  const fields = (typeof raw['fields'] === 'object' && raw['fields'] !== null ? raw['fields'] : {}) as Record<
    string,
    unknown
  >;
  const knownStatus = (STATUSES as readonly string[]).includes(status ?? '') ? (status as Status) : undefined;
  const knownRisk = (RISKS as readonly string[]).includes(risk ?? '') ? (risk as Risk) : undefined;
  const approval = text(fields['alex_approval_id'], 128);
  const call = text(fields['alex_call_id'], 128);
  const requester = text(fields['alex_requested_by'], 256);
  const url = text(raw['url'], 2048);
  return {
    key,
    summary: text(raw['summary']) ?? '',
    service: text(raw['service'], 128) ?? '',
    risk: knownRisk ?? 'unknown',
    ...(knownRisk === undefined ? { raw_risk: risk ?? '(none)' } : {}),
    status: knownStatus ?? 'unknown',
    ...(knownStatus === undefined ? { raw_status: status ?? '(none)' } : {}),
    created_at: new Date(created).toISOString(),
    ...(url === undefined ? {} : { url }),
    ...(approval === undefined ? {} : { approval_id: approval }),
    ...(call === undefined ? {} : { call_id: call }),
    ...(requester === undefined ? {} : { requested_by: requester }),
  };
}

function baseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', 'TRACKER_URL is not a URL');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '') {
    throw new ToolRefusal(
      'not_ready',
      'TRACKER_URL must not hold credentials or a query: the token comes from TRACKER_TOKEN',
    );
  }
  return url;
}

export interface HttpTrackerOptions {
  /** ctx.http: bound to the plugin's egress, https only. */
  http: Http;
  url: string;
  token: string;
}

export function createHttpTracker(options: HttpTrackerOptions): Tracker {
  const base = baseUrl(options.url);
  const host = base.host;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}/api/v1/tickets`;

  async function request(
    method: 'GET' | 'POST',
    url: string,
    init: { headers?: Record<string, string>; json?: unknown } = {},
  ): Promise<unknown> {
    const res = await options.http.request(url, {
      method,
      headers: { authorization: `Bearer ${options.token}`, accept: 'application/json', ...init.headers },
      ...(init.json === undefined ? {} : { json: init.json }),
    });
    if (res.status === 401 || res.status === 403) {
      throw new ToolRefusal(
        'upstream_status',
        `tracker at ${host} refused ${method} /api/v1/tickets (HTTP ${res.status}): check TRACKER_TOKEN and its permissions`,
      );
    }
    if (!res.ok) {
      // The body is not echoed: an error page can carry anything, the request included.
      throw new ToolRefusal(
        'upstream_status',
        `tracker at ${host} answered HTTP ${res.status} for ${method} /api/v1/tickets`,
      );
    }
    return res.json();
  }

  return {
    host,
    async search(query) {
      const params = new URLSearchParams({ type: 'change', limit: String(query.limit) });
      for (const [name, value] of [
        ['q', query.text],
        ['service', query.service],
        ['status', query.status],
      ] as const) {
        if (value !== undefined) {
          params.set(name, value);
        }
      }
      const body = await request('GET', `${root}?${params}`);
      const page = body as { total?: unknown; tickets?: unknown };
      if (!Array.isArray(page?.tickets)) {
        throw malformed(`tracker at ${host} returned a search without a tickets list`);
      }
      const tickets = page.tickets.map((t) => normalizeTicket(t, host));
      const total = typeof page.total === 'number' && Number.isInteger(page.total) ? page.total : tickets.length;
      return { total: Math.max(total, tickets.length), tickets };
    },
    async create(ticket, idempotencyKey) {
      const body = await request('POST', root, {
        headers: { 'idempotency-key': idempotencyKey },
        json: { type: 'change', ...ticket },
      });
      return normalizeTicket(body, host);
    },
  };
}

/** Newest first, then by key, so equal times still come back in one order. */
export function sortTickets(tickets: readonly Ticket[]): Ticket[] {
  return [...tickets].sort((a, b) =>
    a.created_at === b.created_at ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.created_at < b.created_at ? 1 : -1,
  );
}

export function countBy<K extends string>(tickets: readonly Ticket[], keys: readonly K[], of: (t: Ticket) => string) {
  const counts = Object.fromEntries([...keys, 'unknown'].map((k) => [k, 0])) as Record<K | 'unknown', number>;
  for (const ticket of tickets) {
    const value = of(ticket);
    counts[(keys as readonly string[]).includes(value) ? (value as K) : 'unknown'] += 1;
  }
  return counts;
}
