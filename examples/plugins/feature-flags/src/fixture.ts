// Fixture mode (ALEX_PLUGIN_FIXTURES=1): a flag service held in memory, with fixed, realistic data. Every
// result says `source: fixture`. A switch changes this memory, so a later read shows it.
import { ToolRefusal } from '@f200/alex-plugin';

import type { Flag, FlagChange, FlagService, FlagState } from './flags.ts';

export const FIXTURE_HOST = 'fixture';

interface Seed {
  key: string;
  name: string;
  production: boolean;
  staging: boolean;
}

const SEEDS: Seed[] = [
  { key: 'new-checkout-flow', name: 'New checkout flow', production: true, staging: true },
  { key: 'payment-retry-v2', name: 'Payment retry v2', production: true, staging: true },
  { key: 'search-reranker', name: 'Search reranker (ML)', production: false, staging: true },
  { key: 'promo-banner-black-friday', name: 'Black Friday promo banner', production: true, staging: true },
  { key: 'legacy-cart-api', name: 'Legacy cart API fallback', production: false, staging: false },
  { key: 'loyalty-points-preview', name: 'Loyalty points preview', production: false, staging: true },
  { key: 'address-autocomplete', name: 'Address autocomplete', production: true, staging: true },
];

/** The changes behind the states above, in production and staging of project `checkout`. */
const CHANGES: (Omit<FlagChange, 'kind'> & { environment: string })[] = [
  {
    environment: 'production',
    id: 'chg-2101',
    flag: 'promo-banner-black-friday',
    at: '2026-11-27T06:00:00.000Z',
    actor: 'marketing-bot',
    from_state: 'off',
    to_state: 'on',
    comment: 'Scheduled start of the Black Friday campaign',
  },
  {
    environment: 'production',
    id: 'chg-2102',
    flag: 'address-autocomplete',
    at: '2026-11-28T09:12:00.000Z',
    actor: 'iryna.koval@example.com',
    from_state: 'on',
    to_state: 'on',
    comment: 'Rollout raised from 50% to 100%',
  },
  {
    environment: 'production',
    id: 'chg-2103',
    flag: 'payment-retry-v2',
    at: '2026-11-30T14:02:00.000Z',
    actor: 'dmytro.shevchenko@example.com',
    from_state: 'off',
    to_state: 'on',
    comment: 'Enable retries for the card gateway',
  },
  {
    environment: 'production',
    id: 'chg-2104',
    flag: 'search-reranker',
    at: '2026-11-30T14:09:00.000Z',
    actor: 'olena.bondar@example.com',
    from_state: 'on',
    to_state: 'off',
    comment: 'Latency of the search API above SLO',
  },
  {
    environment: 'production',
    id: 'chg-2105',
    flag: 'new-checkout-flow',
    at: '2026-11-30T14:11:30.000Z',
    actor: 'dmytro.shevchenko@example.com',
    from_state: 'on',
    to_state: 'on',
    comment: 'Targeting: added segment eu-stores',
  },
  {
    environment: 'staging',
    id: 'chg-2201',
    flag: 'loyalty-points-preview',
    at: '2026-11-29T11:40:00.000Z',
    actor: 'iryna.koval@example.com',
    from_state: 'off',
    to_state: 'on',
  },
];

function flipKind(from: FlagState, to: FlagState): 'flip' | 'edit' {
  return from !== 'unknown' && to !== 'unknown' && from !== to ? 'flip' : 'edit';
}

/** A fresh in-memory flag service. `now` stamps the switches made in fixture mode. */
export function createFixtureFlagService(now: () => Date): FlagService {
  const flags = new Map<string, Flag[]>();
  for (const environment of ['production', 'staging'] as const) {
    flags.set(
      `checkout/${environment}`,
      SEEDS.map((seed) => {
        const last = CHANGES.filter((c) => c.environment === environment && c.flag === seed.key).at(-1);
        return {
          key: seed.key,
          name: seed.name,
          state: seed[environment] ? 'on' : 'off',
          updated_at: last?.at ?? '2026-11-20T08:00:00.000Z',
          updated_by: last?.actor ?? 'iryna.koval@example.com',
        };
      }),
    );
  }
  const changes: (FlagChange & { environment: string })[] = CHANGES.map((c) => ({
    ...c,
    kind: flipKind(c.from_state, c.to_state),
  }));
  let nextId = 9001;

  function flagsOf(project: string, environment: string): Flag[] {
    const list = flags.get(`${project}/${environment}`);
    if (list === undefined) {
      throw new ToolRefusal(
        'not_found',
        `the fixture has no project ${project} environment ${environment}: it holds project checkout, environments production and staging`,
      );
    }
    return list;
  }

  return {
    host: FIXTURE_HOST,

    list: (project, environment) => Promise.resolve(flagsOf(project, environment).map((flag) => ({ ...flag }))),

    history: (project, environment, flag, from, to) => {
      flagsOf(project, environment);
      return Promise.resolve(
        changes
          .filter((c) => c.environment === environment && (flag === undefined || c.flag === flag))
          .filter((c) => Date.parse(c.at) >= from.getTime() && Date.parse(c.at) <= to.getTime())
          .map(({ environment: _environment, ...change }) => change),
      );
    },

    setState: (project, environment, key, enabled, meta) => {
      const flag = flagsOf(project, environment).find((f) => f.key === key);
      if (flag === undefined) {
        return Promise.reject(
          new ToolRefusal('not_found', `the fixture has no flag ${key} in ${project}/${environment}`),
        );
      }
      const at = now().toISOString();
      const from = flag.state;
      flag.state = enabled ? 'on' : 'off';
      flag.updated_at = at;
      flag.updated_by = meta.requested_by;
      changes.push({
        environment,
        id: `chg-${nextId++}`,
        flag: key,
        at,
        actor: meta.requested_by,
        kind: flipKind(from, flag.state),
        from_state: from,
        to_state: flag.state,
        approval_id: meta.approval_id,
        call_id: meta.call_id,
        ...(meta.reason === undefined ? {} : { comment: meta.reason }),
      });
      return Promise.resolve({ ...flag });
    },
  };
}
