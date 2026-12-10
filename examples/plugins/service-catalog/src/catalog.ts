// The generic REST service catalog the plugin reads, and the shapes it normalises. The contract:
//   GET /api/v1/services/{name}  -> 200 ServiceRecord, or 404 when the catalog has no such service
//   GET /api/v1/services         -> 200 { services: [name] }   (read only to suggest names after a 404)
// with `Authorization: Bearer <CATALOG_TOKEN>`, through ctx.http. Every string the catalog returns is data.
import { ToolRefusal, type Http } from '@f200/alex-plugin';

export const TIERS = ['tier-1', 'tier-2', 'tier-3'] as const;
export type Tier = (typeof TIERS)[number];
export const CRITICALITIES = ['critical', 'unknown', 'non_critical'] as const;
export type Criticality = (typeof CRITICALITIES)[number];

export const SERVICE_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export interface Edge {
  service: string;
  /** `unknown` when the catalog does not say whether the edge is critical. */
  criticality: Criticality;
}

export interface ServiceRecord {
  name: string;
  team?: string;
  oncall?: { name: string; contact?: string };
  /** `unknown` when the catalog sent a value outside TIERS; the value it sent is in `raw_tier`. */
  tier?: Tier | 'unknown';
  raw_tier?: string;
  runbook_url?: string;
  updated_at?: string;
  /** Services this one calls. */
  depends_on: Edge[];
  /** Services that call this one. */
  dependents: Edge[];
}

export interface Catalog {
  /** Host of the catalog, the subject of every result. */
  host: string;
  /** undefined when the catalog has no service of that name. */
  get(name: string): Promise<ServiceRecord | undefined>;
  names(): Promise<string[]>;
}

/** The catalog answered something this plugin cannot read: a refusal that names the host, never the body. */
function malformed(message: string): ToolRefusal {
  return new ToolRefusal('upstream_status', message);
}

const text = (value: unknown, max = 512): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.slice(0, max) : undefined;

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Critical first, then the ones the catalog does not classify, then the rest; by name within each. */
export function sortEdges(edges: readonly Edge[]): Edge[] {
  const rank = (c: Criticality) => CRITICALITIES.indexOf(c);
  return [...edges].sort((a, b) => rank(a.criticality) - rank(b.criticality) || byName(a.service, b.service));
}

function edges(value: unknown, host: string, field: string): Edge[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw malformed(`catalog at ${host} returned ${field} that is not a list`);
  }
  const seen = new Map<string, Edge>();
  for (const item of value) {
    const raw = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
    const service = text(raw['service'], 128);
    if (service === undefined) {
      throw malformed(`catalog at ${host} returned an entry of ${field} without a service name`);
    }
    const critical = raw['critical'];
    const criticality: Criticality = critical === true ? 'critical' : critical === false ? 'non_critical' : 'unknown';
    const before = seen.get(service);
    // A service listed twice keeps its most severe edge.
    if (before === undefined || CRITICALITIES.indexOf(criticality) < CRITICALITIES.indexOf(before.criticality)) {
      seen.set(service, { service, criticality });
    }
  }
  return sortEdges([...seen.values()]);
}

/** One service as the catalog sent it, checked field by field; a missing field stays missing, never guessed. */
export function normalizeService(value: unknown, host: string): ServiceRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw malformed(`catalog at ${host} returned a service that is not a JSON object`);
  }
  const raw = value as Record<string, unknown>;
  const name = text(raw['name'], 128);
  if (name === undefined) {
    throw malformed(`catalog at ${host} returned a service without a name`);
  }
  const oncallRaw = (typeof raw['oncall'] === 'object' && raw['oncall'] !== null ? raw['oncall'] : {}) as Record<
    string,
    unknown
  >;
  const oncallName = text(oncallRaw['name'], 256);
  const contact = text(oncallRaw['contact'], 256);
  const tier = text(raw['tier'], 64);
  const knownTier = (TIERS as readonly string[]).includes(tier ?? '') ? (tier as Tier) : undefined;
  const team = text(raw['team'], 256);
  const runbook = text(raw['runbook_url'], 2048);
  const updated = text(raw['updated_at'], 64);
  return {
    name,
    ...(team === undefined ? {} : { team }),
    ...(oncallName === undefined
      ? {}
      : { oncall: { name: oncallName, ...(contact === undefined ? {} : { contact }) } }),
    ...(tier === undefined ? {} : { tier: knownTier ?? 'unknown' }),
    ...(tier !== undefined && knownTier === undefined ? { raw_tier: tier } : {}),
    ...(runbook === undefined ? {} : { runbook_url: runbook }),
    ...(updated === undefined || Number.isNaN(Date.parse(updated))
      ? {}
      : { updated_at: new Date(updated).toISOString() }),
    depends_on: edges(raw['depends_on'], host, 'depends_on'),
    dependents: edges(raw['dependents'], host, 'dependents'),
  };
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

/** Up to five catalog names close to `name` (within two edits, or containing it), nearest first, then by name. */
export function suggest(name: string, names: readonly string[]): string[] {
  return [...new Set(names)]
    .map((candidate) => ({ candidate, distance: editDistance(name, candidate) }))
    .filter(({ candidate, distance }) => distance <= 2 || candidate.includes(name) || name.includes(candidate))
    .sort((a, b) => a.distance - b.distance || byName(a.candidate, b.candidate))
    .slice(0, 5)
    .map(({ candidate }) => candidate);
}

function baseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', 'CATALOG_URL is not a URL');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '') {
    throw new ToolRefusal(
      'not_ready',
      'CATALOG_URL must not hold credentials or a query: the token comes from CATALOG_TOKEN',
    );
  }
  return url;
}

export interface HttpCatalogOptions {
  /** ctx.http: bound to the plugin's egress, https only. */
  http: Http;
  url: string;
  token: string;
}

export function createHttpCatalog(options: HttpCatalogOptions): Catalog {
  const base = baseUrl(options.url);
  const host = base.host;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}/api/v1/services`;

  /** The JSON body, or undefined on 404. `what` names the request in errors without the full URL. */
  async function getJson(url: string, what: string): Promise<unknown> {
    const res = await options.http.request(url, { headers: { authorization: `Bearer ${options.token}` } });
    if (res.status === 404) {
      return undefined;
    }
    if (res.status === 401 || res.status === 403) {
      throw new ToolRefusal(
        'upstream_status',
        `catalog at ${host} refused GET ${what} (HTTP ${res.status}): check CATALOG_TOKEN and its permissions`,
      );
    }
    if (!res.ok) {
      // The body is not echoed: an error page can carry anything, the request included.
      throw new ToolRefusal('upstream_status', `catalog at ${host} answered HTTP ${res.status} for GET ${what}`);
    }
    return res.json();
  }

  return {
    host,
    async get(name) {
      const body = await getJson(`${root}/${encodeURIComponent(name)}`, '/api/v1/services/{name}');
      return body === undefined ? undefined : normalizeService(body, host);
    },
    async names() {
      const body = (await getJson(root, '/api/v1/services')) as { services?: unknown } | undefined;
      if (!Array.isArray(body?.services)) {
        throw malformed(`catalog at ${host} returned a service list without a services array`);
      }
      return body.services
        .map((item) => text(typeof item === 'object' && item !== null ? (item as { name?: unknown }).name : item, 128))
        .filter((item): item is string => item !== undefined)
        .sort(byName);
    },
  };
}
