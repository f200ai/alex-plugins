// The manifests index: a JSON document listing the objects a cluster or a repository renders, and the
// Helm releases it runs. Fetched over https from a host listed under egress. Everything in it is data.
import { egressAllows, ToolRefusal, type Http } from '@f200/alex-plugin';

export interface ManifestRef {
  apiVersion: string;
  kind: string;
  name: string;
  namespace?: string;
}

export interface ChartRef {
  chart: string;
  version: string;
  release?: string;
  namespace?: string;
}

export interface ManifestIndex {
  /** Host the index came from, or `fixture`. */
  host: string;
  source: 'live' | 'fixture';
  cluster?: string;
  generated_at?: string;
  manifests: ManifestRef[];
  charts: ChartRef[];
  /** Entries of the index the plugin could not read: counted, never guessed at. */
  skipped: number;
}

export interface IndexSource {
  fetch(url: URL): Promise<ManifestIndex>;
}

export const MAX_ENTRIES = 5000;
const MAX_BYTES = 5 * 1024 * 1024;

const text = (value: unknown, max = 253): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : undefined;

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export function toManifest(raw: unknown): ManifestRef | undefined {
  const o = asObject(raw);
  const apiVersion = text(o?.['apiVersion'], 128);
  const kind = text(o?.['kind'], 128);
  const name = text(o?.['name']);
  if (apiVersion === undefined || kind === undefined || name === undefined) {
    return undefined;
  }
  const namespace = text(o?.['namespace'], 63);
  return { apiVersion, kind, name, ...(namespace === undefined ? {} : { namespace }) };
}

export function toChart(raw: unknown): ChartRef | undefined {
  const o = asObject(raw);
  const chart = text(o?.['chart'], 128);
  const version = text(o?.['version'], 64);
  if (chart === undefined || version === undefined) {
    return undefined;
  }
  const release = text(o?.['release'], 128);
  const namespace = text(o?.['namespace'], 63);
  return {
    chart,
    version,
    ...(release === undefined ? {} : { release }),
    ...(namespace === undefined ? {} : { namespace }),
  };
}

/** Reads an index body. Refuses when it is not an index at all; skips and counts entries it cannot read. */
export function parseIndex(body: unknown, host: string, source: 'live' | 'fixture'): ManifestIndex {
  const o = asObject(body);
  if (o === undefined || (!Array.isArray(o['manifests']) && !Array.isArray(o['charts']))) {
    throw new ToolRefusal('upstream_status', `the index at ${host} has neither a manifests nor a charts list`);
  }
  const rawManifests = Array.isArray(o['manifests']) ? (o['manifests'] as unknown[]) : [];
  const rawCharts = Array.isArray(o['charts']) ? (o['charts'] as unknown[]) : [];
  if (rawManifests.length + rawCharts.length > MAX_ENTRIES) {
    throw new ToolRefusal(
      'response_too_large',
      `the index at ${host} lists more than ${MAX_ENTRIES} entries; split it`,
    );
  }
  const manifests = rawManifests.map(toManifest).filter((m) => m !== undefined);
  const charts = rawCharts.map(toChart).filter((c) => c !== undefined);
  const cluster = text(o['cluster'], 128);
  const generated = text(o['generated_at'], 64);
  const generatedAt = generated !== undefined && !Number.isNaN(Date.parse(generated)) ? generated : undefined;
  return {
    host,
    source,
    ...(cluster === undefined ? {} : { cluster }),
    ...(generatedAt === undefined ? {} : { generated_at: new Date(generatedAt).toISOString() }),
    manifests,
    charts,
    skipped: rawManifests.length - manifests.length + rawCharts.length - charts.length,
  };
}

/**
 * Checks an index URL before anything is fetched, in fixture mode too: https, no credentials in it, and a
 * host under egress. Messages name the host only: a query string may hold a signed token.
 */
export function checkIndexUrl(raw: string, egress: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolRefusal('invalid_request', 'manifests_index_url is not a URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ToolRefusal('invalid_request', 'manifests_index_url must not hold credentials');
  }
  if (url.protocol !== 'https:') {
    throw new ToolRefusal('egress_denied', `manifests_index_url must be https (host ${url.host})`);
  }
  if (!egressAllows(egress, url.hostname)) {
    throw new ToolRefusal(
      'egress_denied',
      `host ${url.host} is not in this plugin's egress list (${[...egress].sort().join(', ')})`,
    );
  }
  return url;
}

/** Fetches the index through ctx.http, which holds the egress list, the timeout and the size cap. */
export function createHttpIndexSource(http: Http): IndexSource {
  return {
    async fetch(url) {
      const host = url.host;
      const res = await http.request(url, { headers: { accept: 'application/json' }, maxResponseBytes: MAX_BYTES });
      if (res.status === 404) {
        throw new ToolRefusal('not_found', `the index at ${host} answered HTTP 404`);
      }
      if (!res.ok) {
        throw new ToolRefusal('upstream_status', `the index at ${host} answered HTTP ${res.status}`);
      }
      let parsed: unknown;
      try {
        parsed = res.json();
      } catch {
        throw new ToolRefusal('upstream_status', `the index at ${host} is not JSON`);
      }
      return parseIndex(parsed, host, 'live');
    },
  };
}
