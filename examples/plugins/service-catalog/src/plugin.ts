import { definePlugin, defineTool, type Plugin, type PluginDefinition, type ToolContext } from '@f200/alex-plugin';
import { z } from 'zod';

import {
  createHttpCatalog,
  CRITICALITIES,
  SERVICE_NAME,
  suggest,
  TIERS,
  type Catalog,
  type Edge,
  type ServiceRecord,
} from './catalog.ts';
import { createFixtureCatalog, FIXTURE_HOST } from './fixture_catalog.ts';

export const CONFIG_URL = 'CATALOG_URL';
export const SECRET_TOKEN = 'CATALOG_TOKEN';
/** The catalog of CATALOG_URL's default. Replace it, and egress, with your catalog's host. */
export const DEFAULT_CATALOG_URL = `https://${FIXTURE_HOST}`;

const OWNER_FIELDS = ['service', 'team', 'oncall', 'tier', 'runbook_url'] as const;

export interface ServiceCatalogOptions {
  caller?: PluginDefinition['caller'];
  /** The clock of `asked_at`. */
  now?: () => Date;
}

const input = z.object({
  service: z.string().regex(SERVICE_NAME).describe('Service name as the catalog knows it, for example checkout.'),
});

const lookupOut = {
  source: z.enum(['live', 'fixture']).describe('fixture: the in-memory catalog of the plugin, not a real one.'),
  catalog_host: z.string().describe('Host of the catalog that was asked.'),
  asked_at: z.string().describe('When the catalog was asked, RFC 3339.'),
  service: z.string(),
  found: z.boolean().describe('False when the catalog has no service of this name; that is an answer, not an error.'),
  looked_in: z.object({
    catalog_host: z.string(),
    path: z.string(),
    catalog_services: z
      .number()
      .int()
      .nullable()
      .describe('How many services the catalog lists; read only when the service was not found.'),
  }),
  suggestions: z.array(z.string()).describe('Close catalog names when not found, nearest first; else empty.'),
  record_updated_at: z.string().nullable().describe('When the catalog last changed this record, if it says.'),
};

const edgeSide = z
  .object({
    count: z.number().int(),
    critical_count: z.number().int(),
    critical: z.array(z.string()).describe('Names of the critical ones, sorted.'),
    unknown_criticality: z.array(z.string()).describe('Names the catalog does not classify; they make ok false.'),
    edges: z
      .array(z.object({ service: z.string(), criticality: z.enum(CRITICALITIES) }))
      .describe('Critical first, then unknown, then non-critical; by name within each.'),
  })
  .nullable()
  .describe('null when the service was not found.');

interface Lookup {
  record: ServiceRecord | undefined;
  base: {
    source: 'live' | 'fixture';
    catalog_host: string;
    asked_at: string;
    service: string;
    found: boolean;
    looked_in: { catalog_host: string; path: string; catalog_services: number | null };
    suggestions: string[];
    record_updated_at: string | null;
  };
}

function side(edges: readonly Edge[]) {
  const named = (criticality: Edge['criticality']) =>
    edges
      .filter((edge) => edge.criticality === criticality)
      .map((edge) => edge.service)
      .sort();
  const critical = named('critical');
  return {
    count: edges.length,
    critical_count: critical.length,
    critical,
    unknown_criticality: named('unknown'),
    edges: [...edges],
  };
}

/** The plugin: who owns a service, and what it depends on, from the catalog of CATALOG_URL. */
export function serviceCatalog(options: ServiceCatalogOptions = {}): Plugin {
  const clock = options.now ?? (() => new Date());
  const fixtureCatalog = createFixtureCatalog();

  const liveCatalog = (ctx: ToolContext): Catalog =>
    createHttpCatalog({ http: ctx.http, url: ctx.config.string(CONFIG_URL), token: ctx.secrets.get(SECRET_TOKEN) });

  async function lookup(catalog: Catalog, service: string, ctx: ToolContext): Promise<Lookup> {
    const askedAt = clock().toISOString();
    const record = await catalog.get(service);
    const names = record === undefined ? await catalog.names() : undefined;
    return {
      record,
      base: {
        source: ctx.fixtures ? 'fixture' : 'live',
        catalog_host: catalog.host,
        asked_at: askedAt,
        service,
        found: record !== undefined,
        looked_in: {
          catalog_host: catalog.host,
          path: `/api/v1/services/${service}`,
          catalog_services: names?.length ?? null,
        },
        suggestions: names === undefined ? [] : suggest(service, names),
        record_updated_at: record?.updated_at ?? null,
      },
    };
  }

  async function ownerOf(catalog: Catalog, service: string, ctx: ToolContext) {
    const { record, base } = await lookup(catalog, service, ctx);
    const unknown = OWNER_FIELDS.filter((field) => {
      switch (field) {
        case 'service':
          return record === undefined;
        case 'tier':
          return record !== undefined && (record.tier === undefined || record.tier === 'unknown');
        default:
          return record !== undefined && record[field] === undefined;
      }
    });
    ctx.log.info('service owner read', { source: base.source, catalog_host: base.catalog_host, found: base.found });
    return {
      ...base,
      ok: unknown.length === 0,
      unknown: [...unknown],
      team: record?.team ?? null,
      oncall:
        record?.oncall === undefined ? null : { name: record.oncall.name, contact: record.oncall.contact ?? null },
      tier: record?.tier ?? null,
      ...(record?.raw_tier === undefined ? {} : { raw_tier: record.raw_tier }),
      runbook_url: record?.runbook_url ?? null,
    };
  }

  async function dependenciesOf(catalog: Catalog, service: string, ctx: ToolContext) {
    const { record, base } = await lookup(catalog, service, ctx);
    const upstream = record === undefined ? null : side(record.depends_on);
    const downstream = record === undefined ? null : side(record.dependents);
    const ok =
      upstream !== null &&
      downstream !== null &&
      upstream.unknown_criticality.length === 0 &&
      downstream.unknown_criticality.length === 0;
    ctx.log.info('service dependencies read', {
      source: base.source,
      catalog_host: base.catalog_host,
      found: base.found,
      upstream: upstream?.count ?? 0,
      downstream: downstream?.count ?? 0,
    });
    return { ...base, ok, upstream, downstream };
  }

  const owner = defineTool({
    name: 'service_owner',
    title: 'Who owns a service',
    description:
      'Who owns a service: team, on-call, tier and runbook, from the service catalog. ok is true only when the ' +
      'service is in the catalog and all four are known; what is missing is named in unknown. A service the ' +
      'catalog does not have is a result with found false, the place looked in and close names.',
    tier: 'read',
    idempotent: true,
    input,
    output: z.object({
      ...lookupOut,
      ok: z.boolean(),
      unknown: z
        .array(z.enum(OWNER_FIELDS))
        .describe('What the catalog does not say; service when it has no such service. Empty when ok.'),
      team: z.string().nullable(),
      oncall: z.object({ name: z.string(), contact: z.string().nullable() }).nullable(),
      tier: z.enum([...TIERS, 'unknown']).nullable(),
      raw_tier: z.string().optional().describe('The value the catalog sent when tier is unknown.'),
      runbook_url: z.string().nullable(),
    }),
    examples: [{ arguments: { service: 'checkout' }, description: 'Who owns checkout, and who is on call for it.' }],
    handler: ({ service }, ctx) => ownerOf(liveCatalog(ctx), service, ctx),
  });

  const dependencies = defineTool({
    name: 'service_dependencies',
    title: 'What a service depends on',
    description:
      'What a service depends on (upstream) and what depends on it (downstream), from the service catalog, ' +
      'each with a count and the critical ones named. ok is true only when the service is in the catalog and ' +
      'every edge says whether it is critical; unclassified edges are named. A service the catalog does not ' +
      'have is a result with found false, the place looked in and close names.',
    tier: 'read',
    idempotent: true,
    input,
    output: z.object({
      ...lookupOut,
      ok: z.boolean(),
      upstream: edgeSide,
      downstream: edgeSide,
    }),
    examples: [{ arguments: { service: 'payments' }, description: 'The critical dependencies of payments.' }],
    handler: ({ service }, ctx) => dependenciesOf(liveCatalog(ctx), service, ctx),
  });

  return definePlugin({
    name: 'service-catalog',
    version: '0.2.0',
    description: 'Who owns a service and what it depends on, from a REST service catalog.',
    tools: [owner, dependencies],
    secrets: [{ name: SECRET_TOKEN, description: 'Bearer token with read access to the catalog.' }],
    config: [
      {
        name: CONFIG_URL,
        description: 'Base URL of the catalog, https. Its host must be listed under egress.',
        type: 'string',
        default: DEFAULT_CATALOG_URL,
      },
    ],
    // Replace with the host of your catalog and regenerate plugin.yaml: ctx.http refuses other hosts.
    egress: [FIXTURE_HOST],
    // ALEX_PLUGIN_FIXTURES=1: the same tools over an in-memory catalog; no request leaves the process.
    fixtures: {
      service_owner: (args, ctx) => ownerOf(fixtureCatalog, input.parse(args).service, ctx),
      service_dependencies: (args, ctx) => dependenciesOf(fixtureCatalog, input.parse(args).service, ctx),
    },
    ...(options.caller === undefined ? {} : { caller: options.caller }),
  });
}
