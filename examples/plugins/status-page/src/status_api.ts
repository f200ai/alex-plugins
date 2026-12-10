// The status page REST API, live or as an in-memory page for fixture mode.
import { ToolRefusal } from '@f200/alex-plugin';
import { z } from 'zod';

import { createJsonClient, type JsonClientOptions } from './http.ts';

/** Component statuses, worst first. `unknown` stands for anything the page reports that is not listed here. */
export const STATUSES = [
  'major_outage',
  'partial_outage',
  'unknown',
  'degraded_performance',
  'under_maintenance',
  'operational',
] as const;
export type Status = (typeof STATUSES)[number];
export const IMPACTS = ['minor', 'major', 'critical'] as const;
export const INCIDENT_STATUSES = ['degraded_performance', 'partial_outage', 'major_outage'] as const;

export const component = z.object({
  id: z.string().max(128),
  name: z.string().max(200),
  status: z.string().max(64),
  group: z.string().max(200).nullable().optional(),
  updated_at: z.string().max(64).optional(),
});
export type Component = z.infer<typeof component>;

const approvalMeta = z.object({
  approval_id: z.string().max(128).optional(),
  call_id: z.string().max(128).optional(),
  requested_by: z.string().max(320).optional(),
});

export const incident = z.object({
  id: z.string().max(128),
  title: z.string().max(300),
  status: z.string().max(64),
  impact: z.string().max(64),
  component_ids: z.array(z.string().max(128)).max(500),
  created_at: z.string().max(64),
  resolved_at: z.string().max(64).nullable().optional(),
  metadata: approvalMeta.nullable().optional(),
});
export type Incident = z.infer<typeof incident>;

export interface Metadata {
  approval_id: string;
  call_id: string;
  requested_by: string;
}

export interface NewIncident {
  title: string;
  message: string;
  impact: (typeof IMPACTS)[number];
  status: 'investigating';
  component_ids: string[];
  component_status: (typeof INCIDENT_STATUSES)[number];
  metadata: Metadata;
}

export interface Resolution {
  status: 'resolved';
  message: string;
  component_status: 'operational';
  metadata: Metadata;
}

export interface StatusPage {
  readonly host: string;
  components(): Promise<Component[]>;
  openIncidents(): Promise<Incident[]>;
  incident(id: string): Promise<Incident | undefined>;
  create(body: NewIncident): Promise<Incident>;
  resolve(id: string, body: Resolution): Promise<Incident>;
}

export function statusOf(reported: string): Status {
  return (STATUSES as readonly string[]).includes(reported) ? (reported as Status) : 'unknown';
}

const componentsResponse = z.object({ components: z.array(component).max(2000) });
const incidentsResponse = z.object({ incidents: z.array(incident).max(500) });

export function createStatusPage(options: JsonClientOptions): StatusPage {
  const client = createJsonClient(options);
  const path = (id: string) => `/v1/incidents/${encodeURIComponent(id)}`;
  return {
    host: client.host,
    components: async () => (await client.request('GET', '/v1/components', componentsResponse)).components,
    openIncidents: async () =>
      (await client.request('GET', '/v1/incidents', incidentsResponse, { query: { status: 'open' } })).incidents,
    async incident(id) {
      try {
        return await client.request('GET', path(id), incident);
      } catch (err) {
        if (err instanceof ToolRefusal && err.reason === 'not_found') {
          return undefined;
        }
        throw err;
      }
    },
    create: (body) => client.request('POST', '/v1/incidents', incident, { body }),
    resolve: (id, body) => client.request('PATCH', path(id), incident, { body }),
  };
}

// Fixture mode: a realistic page of an online shop, one component degraded by an incident a person opened by
// hand, and one whose monitor reports a status the API does not define.

const FIXTURE_COMPONENTS: Component[] = [
  { id: 'api-gateway', name: 'API gateway', group: 'Core', status: 'operational' },
  { id: 'payments', name: 'Card payments', group: 'Shop', status: 'operational' },
  { id: 'checkout', name: 'Checkout', group: 'Shop', status: 'operational' },
  { id: 'loyalty', name: 'Loyalty points', group: 'Shop', status: 'operational' },
  { id: 'search', name: 'Product search', group: 'Shop', status: 'degraded_performance' },
  { id: 'mobile-app', name: 'Mobile app', group: 'Apps', status: 'operational' },
  { id: 'warehouse-sync', name: 'Warehouse stock sync', group: 'Core', status: 'no_data' },
];

const FIXTURE_INCIDENTS: Incident[] = [
  {
    id: 'inc-fx-0007',
    title: 'Product search is slow',
    status: 'monitoring',
    impact: 'minor',
    component_ids: ['search'],
    created_at: '2026-12-01T07:40:00Z',
    resolved_at: null,
    metadata: null,
  },
];

export function createFixtureStatusPage(now: () => Date): StatusPage {
  const components = FIXTURE_COMPONENTS.map((c) => ({ ...c }));
  const incidents = FIXTURE_INCIDENTS.map((i) => ({ ...i, component_ids: [...i.component_ids] }));
  const setStatus = (ids: readonly string[], status: string) => {
    for (const c of components) {
      if (ids.includes(c.id)) {
        c.status = status;
      }
    }
  };
  return {
    host: 'fixture',
    components: () => Promise.resolve(components.map((c) => ({ ...c }))),
    openIncidents: () => Promise.resolve(incidents.filter((i) => i.status !== 'resolved').map((i) => ({ ...i }))),
    incident: (id) => Promise.resolve(incidents.find((i) => i.id === id)),
    create(body) {
      const created: Incident = {
        id: `inc-fx-${String(incidents.length + 7).padStart(4, '0')}`,
        title: body.title,
        status: body.status,
        impact: body.impact,
        component_ids: [...body.component_ids],
        created_at: now().toISOString(),
        resolved_at: null,
        metadata: body.metadata,
      };
      incidents.push(created);
      setStatus(body.component_ids, body.component_status);
      return Promise.resolve({ ...created });
    },
    resolve(id, body) {
      const found = incidents.find((i) => i.id === id);
      if (found === undefined) {
        return Promise.reject(new ToolRefusal('not_found', `fixture answered HTTP 404 to PATCH /v1/incidents/${id}`));
      }
      found.status = body.status;
      found.resolved_at = now().toISOString();
      setStatus(found.component_ids, body.component_status);
      return Promise.resolve({ ...found });
    },
  };
}
