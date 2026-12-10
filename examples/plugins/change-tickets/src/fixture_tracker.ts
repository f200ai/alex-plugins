// Fixture mode: an in-memory tracker with seven change tickets as the REST tracker would send them, one of
// them in a workflow state the plugin does not know. A create returns a new ticket (keys from CHG-1048, the
// same ticket again for the same call id) but does not add it to the searched set, so every fixture search
// answers the same whatever ran before it.
import { normalizeTicket, type Status, type Ticket, type Tracker } from './tracker.ts';

export const FIXTURE_HOST = 'tracker.example.com';

const SEED = [
  {
    key: 'CHG-1041',
    summary: 'Raise checkout-api HPA max replicas from 12 to 20 for Black Friday',
    service: 'checkout',
    risk: 'medium',
    status: 'done',
    created_at: '2026-11-20T09:12:00Z',
  },
  {
    key: 'CHG-1042',
    summary: 'Rotate the payments database TLS certificate',
    service: 'payments',
    risk: 'high',
    status: 'in_progress',
    created_at: '2026-11-24T14:05:00Z',
  },
  {
    key: 'CHG-1043',
    summary: 'Upgrade loyalty-worker from Node.js 20 to 22',
    service: 'loyalty',
    risk: 'low',
    status: 'open',
    created_at: '2026-11-26T08:40:00Z',
  },
  {
    key: 'CHG-1044',
    summary: 'Roll back checkout-api 4.18.0 after the p99 latency regression',
    service: 'checkout',
    risk: 'high',
    status: 'done',
    created_at: '2026-11-27T19:55:00Z',
    fields: { alex_approval_id: 'appr-0310', alex_call_id: 'call-8812', alex_requested_by: 'olena@example.com' },
  },
  {
    key: 'CHG-1045',
    summary: 'Grow inventory RDS storage from 500 to 800 GiB',
    service: 'inventory',
    risk: 'medium',
    status: 'open',
    created_at: '2026-11-28T10:30:00Z',
  },
  {
    key: 'CHG-1046',
    summary: 'Reindex the product catalogue with the new analyzer',
    service: 'search',
    risk: 'medium',
    status: 'cancelled',
    created_at: '2026-11-29T16:00:00Z',
  },
  {
    key: 'CHG-1047',
    summary: 'Enable the 3DS2 fallback for card payments',
    service: 'payments',
    risk: 'high',
    status: 'awaiting_cab',
    created_at: '2026-11-30T11:20:00Z',
  },
];

export function createFixtureTracker(now: () => Date): Tracker {
  const seeded = SEED.map((t) =>
    normalizeTicket({ ...t, url: `https://${FIXTURE_HOST}/browse/${t.key}` }, FIXTURE_HOST),
  );
  const byCall = new Map<string, Ticket>();
  let next = 1048;
  return {
    host: FIXTURE_HOST,
    search(query) {
      const needle = query.text?.toLowerCase();
      const matching = seeded.filter(
        (t) =>
          (needle === undefined || `${t.key} ${t.summary}`.toLowerCase().includes(needle)) &&
          (query.service === undefined || t.service === query.service) &&
          (query.status === undefined || t.status === (query.status as Status)),
      );
      // Newest first, as the REST contract asks of the tracker.
      matching.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      return Promise.resolve({ total: matching.length, tickets: matching.slice(0, query.limit) });
    },
    create(ticket, idempotencyKey) {
      const earlier = byCall.get(idempotencyKey);
      if (earlier !== undefined) {
        return Promise.resolve(earlier);
      }
      const key = `CHG-${next++}`;
      const created = {
        key,
        summary: ticket.summary,
        service: ticket.service,
        risk: ticket.risk,
        status: 'open',
        created_at: now().toISOString(),
        url: `https://${FIXTURE_HOST}/browse/${key}`,
        fields: { ...ticket.fields },
      };
      const result = normalizeTicket(created, FIXTURE_HOST);
      byCall.set(idempotencyKey, result);
      return Promise.resolve(result);
    },
  };
}
