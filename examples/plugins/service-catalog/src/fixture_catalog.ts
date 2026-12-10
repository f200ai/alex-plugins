// The catalog of fixture mode: nine services of a retailer, held in memory, the same on every run. Only
// depends_on is seeded; dependents are derived from it, so the two directions always agree. `notifications`
// is an edge whose criticality the catalog does not record, and `ledger` has no on-call: both are the
// unknowns a real catalog has.
import { normalizeService, type Catalog, type ServiceRecord } from './catalog.ts';

export const FIXTURE_HOST = 'catalog.example.com';

interface Seed {
  name: string;
  team: string;
  tier: string;
  oncall?: { name: string; contact: string };
  runbook?: string;
  depends_on: { service: string; critical?: boolean }[];
}

const SEED: Seed[] = [
  {
    name: 'checkout',
    team: 'storefront',
    tier: 'tier-1',
    oncall: { name: 'Olena Kovalenko', contact: '#storefront-oncall' },
    runbook: 'checkout',
    depends_on: [
      { service: 'payments', critical: true },
      { service: 'pricing', critical: true },
      { service: 'inventory', critical: true },
      { service: 'loyalty', critical: false },
      { service: 'search', critical: false },
      { service: 'notifications' },
    ],
  },
  {
    name: 'payments',
    team: 'payments',
    tier: 'tier-1',
    oncall: { name: 'Taras Melnyk', contact: '#payments-oncall' },
    runbook: 'payments',
    depends_on: [
      { service: 'auth', critical: true },
      { service: 'ledger', critical: true },
      { service: 'notifications', critical: false },
    ],
  },
  {
    name: 'loyalty',
    team: 'crm',
    tier: 'tier-2',
    oncall: { name: 'Iryna Bondar', contact: '#crm-oncall' },
    runbook: 'loyalty',
    depends_on: [{ service: 'auth', critical: true }],
  },
  {
    name: 'inventory',
    team: 'supply',
    tier: 'tier-1',
    oncall: { name: 'Andrii Shevchuk', contact: '#supply-oncall' },
    runbook: 'inventory',
    depends_on: [],
  },
  {
    name: 'pricing',
    team: 'supply',
    tier: 'tier-2',
    oncall: { name: 'Andrii Shevchuk', contact: '#supply-oncall' },
    runbook: 'pricing',
    depends_on: [{ service: 'inventory', critical: false }],
  },
  {
    name: 'search',
    team: 'storefront',
    tier: 'tier-2',
    oncall: { name: 'Olena Kovalenko', contact: '#storefront-oncall' },
    runbook: 'search',
    depends_on: [{ service: 'inventory', critical: false }],
  },
  {
    name: 'notifications',
    team: 'platform',
    tier: 'tier-3',
    oncall: { name: 'Marko Hnatiuk', contact: '#platform-oncall' },
    runbook: 'notifications',
    depends_on: [],
  },
  {
    name: 'auth',
    team: 'identity',
    tier: 'tier-1',
    oncall: { name: 'Sofiia Lysenko', contact: '#identity-oncall' },
    runbook: 'auth',
    depends_on: [],
  },
  {
    name: 'ledger',
    team: 'finance-platform',
    tier: 'tier-1',
    runbook: 'ledger',
    depends_on: [{ service: 'auth', critical: true }],
  },
];

export function createFixtureCatalog(): Catalog {
  const records = new Map<string, ServiceRecord>();
  for (const seed of SEED) {
    const dependents = SEED.flatMap((other) =>
      other.depends_on
        .filter((edge) => edge.service === seed.name)
        .map((edge) => ({ service: other.name, ...(edge.critical === undefined ? {} : { critical: edge.critical }) })),
    );
    const record = normalizeService(
      {
        name: seed.name,
        team: seed.team,
        tier: seed.tier,
        ...(seed.oncall === undefined ? {} : { oncall: seed.oncall }),
        ...(seed.runbook === undefined ? {} : { runbook_url: `https://wiki.example.com/runbooks/${seed.runbook}` }),
        updated_at: '2026-11-20T09:00:00Z',
        depends_on: seed.depends_on,
        dependents,
      },
      FIXTURE_HOST,
    );
    records.set(seed.name, record);
  }
  const names = [...records.keys()].sort();
  return {
    host: FIXTURE_HOST,
    get: async (name) => records.get(name),
    names: async () => names,
  };
}
