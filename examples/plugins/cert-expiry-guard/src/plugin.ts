import {
  definePlugin,
  defineTool,
  ToolRefusal,
  type Plugin,
  type PluginDefinition,
  type ToolContext,
} from '@f200/alex-plugin';
import { z } from 'zod';

import { FIXTURE_EGRESS, FIXTURE_HOSTS, fixtureProbe } from './fixture_data.ts';
import {
  classify,
  egressAllows,
  endpointKey,
  MAX_ENDPOINTS,
  parseEndpoint,
  parseEndpointList,
  probe,
  sortResults,
  STATES,
  verdict,
  type Endpoint,
  type EndpointResult,
  type Probe,
} from './tls_probe.ts';

export const CONFIG_HOSTS = 'CERT_HOSTS';

/** Handshakes in flight at once. */
const PARALLEL = 20;

export interface CertExpiryGuardOptions {
  /** How the caller token is verified. Defaults to ALEX_ISSUER and ALEX_PLUGIN_AUDIENCE from the environment. */
  caller?: PluginDefinition['caller'];
  /** Hosts the plugin may connect to. Defaults to the fixture hosts; replace them with yours in this file. */
  egress?: readonly string[];
  /** Extra trust anchors, PEM, for tests and private CAs. */
  trustedCa?: readonly string[];
  /** Longest wait for one handshake. Defaults to 5 s. */
  handshakeTimeoutMs?: number;
  /** The clock. Defaults to the system clock. */
  now?: () => Date;
}

const input = z.object({
  hosts: z
    .array(z.string().min(1).max(260))
    .max(MAX_ENDPOINTS)
    .optional()
    .describe(
      `Check only these, host or host:port, each one of ${CONFIG_HOSTS}. Defaults to every configured endpoint.`,
    ),
  within_days: z
    .number()
    .int()
    .min(1)
    .max(365)
    .default(30)
    .describe('A certificate that ends within this many days is expiring.'),
});

const endpointOut = z.object({
  endpoint: z.string().describe('host:port, the subject of this entry.'),
  host: z.string(),
  port: z.number().int(),
  state: z.enum(STATES).describe('unreachable is an unknown: it is never ok.'),
  reason: z.string().optional().describe('Why the endpoint is unreachable.'),
  issuer: z.string().optional().describe('Issuer of the leaf certificate, as the certificate states it (data).'),
  subject_names: z.array(z.string()).optional().describe('DNS names and IPs of the certificate, sorted.'),
  not_after: z.string().optional().describe('End of validity, RFC 3339.'),
  days_left: z.number().int().optional().describe('Whole days from checked_at to not_after; negative once expired.'),
  trusted: z.boolean().optional().describe('Whether the chain and the host name verified.'),
  trust_error: z.string().optional(),
});

async function inBatches<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  }
  return out;
}

/** The entries of CERT_HOSTS that `requested` names: `host` picks every port of that host, `host:port` one. */
function selectEndpoints(configured: readonly Endpoint[], requested: readonly string[]): Endpoint[] {
  const picked = new Map<string, Endpoint>();
  const unknown: string[] = [];
  for (const raw of requested) {
    let wanted: Endpoint;
    try {
      wanted = parseEndpoint(raw);
    } catch (err) {
      throw new ToolRefusal('invalid_request', (err as Error).message);
    }
    const explicitPort = /:\d+\s*$/.test(raw);
    const matches = configured.filter((e) => e.host === wanted.host && (!explicitPort || e.port === wanted.port));
    if (matches.length === 0) {
      unknown.push(explicitPort ? endpointKey(wanted) : wanted.host);
    }
    for (const match of matches) {
      picked.set(endpointKey(match), match);
    }
  }
  if (unknown.length > 0) {
    throw new ToolRefusal(
      'invalid_request',
      `${[...new Set(unknown)].sort().join(', ')} not in ${CONFIG_HOSTS}; only configured endpoints are checked`,
    );
  }
  return [...picked.values()];
}

/** CERT_HOSTS, parsed; a value that is not a list of endpoints leaves the plugin not ready for this call. */
function configuredEndpoints(ctx: ToolContext): Endpoint[] {
  try {
    return parseEndpointList(ctx.config.string(CONFIG_HOSTS), CONFIG_HOSTS);
  } catch (err) {
    throw new ToolRefusal('not_ready', (err as Error).message);
  }
}

/** The plugin: one read tool over the endpoints of CERT_HOSTS. `options` exist for tests and local runs. */
export function certExpiryGuard(options: CertExpiryGuardOptions = {}): Plugin {
  const egress = [...(options.egress ?? FIXTURE_EGRESS)];
  const timeoutMs = options.handshakeTimeoutMs ?? 5000;
  const clock = options.now ?? (() => new Date());

  async function checkCertificates(
    configured: readonly Endpoint[],
    look: (endpoint: Endpoint, now: Date) => Promise<Probe>,
    args: z.output<typeof input>,
    ctx: ToolContext,
  ) {
    const { hosts, within_days } = args;
    const selected = hosts === undefined ? [...configured] : selectEndpoints(configured, hosts);
    const now = clock();
    const seen = await inBatches(selected, PARALLEL, async (endpoint) =>
      classify(endpoint, await look(endpoint, now), now, within_days),
    );
    const endpoints: EndpointResult[] = sortResults(seen);
    const result = verdict(endpoints);
    const source = ctx.fixtures ? ('fixture' as const) : ('live' as const);
    ctx.log.info('certificates checked', { source, ...result.counts });
    return {
      source,
      checked_at: now.toISOString(),
      within_days,
      scope: {
        configured: configured.length,
        checked: selected.length,
        selection: hosts === undefined ? ('all configured' as const) : ('hosts argument' as const),
      },
      ...result,
      endpoints,
    };
  }

  const check = defineTool({
    name: 'cert_expiry_check',
    title: 'Check TLS certificate expiry',
    description:
      'Opens a TLS handshake to each configured endpoint and reports its certificate: issuer, names, end of ' +
      'validity, days left and state (healthy, expiring, expired or unreachable), most urgent first. Returns ' +
      'one verdict: ok is true only when every endpoint is healthy and trusted.',
    tier: 'read',
    idempotent: true,
    input,
    output: z.object({
      source: z.enum(['live', 'fixture']).describe('fixture: data from the plugin fixtures, no handshake was made.'),
      checked_at: z.string().describe('When the handshakes were made, RFC 3339.'),
      within_days: z.number().int(),
      scope: z.object({
        configured: z.number().int().describe(`Endpoints in ${CONFIG_HOSTS}.`),
        checked: z.number().int(),
        selection: z.enum(['all configured', 'hosts argument']),
      }),
      ok: z.boolean().describe('True only when every checked endpoint is healthy and trusted.'),
      counts: z
        .object({
          total: z.number().int(),
          healthy: z.number().int(),
          expiring: z.number().int(),
          expired: z.number().int(),
          unreachable: z.number().int(),
          untrusted: z.number().int(),
        })
        .describe('healthy + expiring + expired + unreachable = total. untrusted counts across those states.'),
      not_ok: z.array(z.string()).describe('Endpoints that make ok false, most urgent first.'),
      endpoints: z.array(endpointOut).describe('Most urgent first: expired, unreachable, expiring, healthy.'),
    }),
    examples: [
      { arguments: {}, description: 'Every configured certificate, expiring within 30 days.' },
      { arguments: { hosts: ['www.example.com'], within_days: 14 }, description: 'One host, a two-week window.' },
    ],
    handler: (args, ctx) =>
      checkCertificates(
        configuredEndpoints(ctx),
        async (endpoint) => {
          if (!egressAllows(egress, endpoint.host)) {
            return { reached: false, reason: "not in the plugin's egress list; no connection was made" };
          }
          return probe(endpoint, {
            timeoutMs,
            signal: ctx.signal,
            ...(options.trustedCa === undefined ? {} : { ca: options.trustedCa }),
          });
        },
        args,
        ctx,
      ),
  });

  return definePlugin({
    name: 'cert-expiry-guard',
    version: '0.2.0',
    description: 'Checks the TLS certificates of the configured endpoints and returns one verdict.',
    tools: [check],
    config: [
      {
        name: CONFIG_HOSTS,
        description:
          'Endpoints to check, comma separated host or host:port (443 by default). Every host must be under egress.',
        type: 'string',
        required: true,
      },
    ],
    // Replace with the hosts of CERT_HOSTS and regenerate plugin.yaml: other hosts are never contacted.
    egress,
    // ALEX_PLUGIN_FIXTURES=1: the same check over src/fixture_data.ts; no socket is opened.
    fixtures: {
      cert_expiry_check: (args, ctx) =>
        checkCertificates(
          parseEndpointList(FIXTURE_HOSTS, 'the fixture data'),
          async (endpoint, now) => fixtureProbe(endpoint, now),
          input.parse(args),
          ctx,
        ),
    },
    ...(options.caller === undefined ? {} : { caller: options.caller }),
  });
}
