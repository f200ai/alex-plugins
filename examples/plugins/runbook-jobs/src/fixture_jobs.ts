// The data of fixture mode (ALEX_PLUGIN_FIXTURES=1): a fixed runbook catalogue and execution history held
// in memory. A run is recorded here, starts as running, and reads as succeeded from the next status call
// on, so a demo can follow it.
import { ToolRefusal } from '@f200/alex-plugin';

import type { Execution, Job, JobService } from './jobs.ts';

/** Used when RUNBOOK_JOBS_ALLOW is unset in fixture mode. reindex-search is left out on purpose. */
export const FIXTURE_ALLOW = [
  'flush-cdn-cache',
  'renew-certs',
  'restart-checkout-pods',
  'rotate-app-logs',
  'scale-workers',
];

const JOBS: Job[] = [
  {
    id: 'restart-checkout-pods',
    name: 'Restart checkout pods',
    description: 'Rolling restart of the checkout-api deployment in namespace payments.',
    tags: ['kubernetes', 'payments', 'restart'],
    dangerous: false,
  },
  {
    id: 'flush-cdn-cache',
    name: 'Flush CDN cache',
    description: 'Invalidates /static/* on the storefront CDN distribution.',
    tags: ['cdn', 'storefront'],
    dangerous: false,
  },
  {
    id: 'rotate-app-logs',
    name: 'Rotate application logs',
    description: 'Compresses and ships application logs older than 24 hours from the app hosts.',
    tags: ['logs', 'maintenance'],
    dangerous: false,
  },
  {
    id: 'scale-workers',
    name: 'Scale order workers',
    description: 'Scales the order-worker deployment to the replicas parameter (1 to 20).',
    tags: ['kubernetes', 'orders', 'scaling'],
    dangerous: false,
  },
  {
    id: 'reindex-search',
    name: 'Reindex product search',
    description: 'Rebuilds the product search index from the catalogue database. Takes about 40 minutes.',
    tags: ['search'],
    dangerous: false,
  },
  {
    id: 'renew-certs',
    name: 'Renew TLS certificates',
    description: 'Renews TLS certificates that expire within 14 days.',
    tags: ['tls'],
    dangerous: false,
  },
  {
    id: 'db-failover',
    name: 'Fail over orders-db',
    description: 'Promotes the standby of orders-db to primary.',
    tags: ['database', 'failover'],
    dangerous: true,
  },
  {
    id: 'purge-redis-sessions',
    name: 'Purge Redis sessions',
    description: 'Deletes every key in the sessions Redis: all customers are signed out.',
    tags: ['redis', 'sessions'],
    dangerous: true,
  },
];

const EXECUTIONS: Execution[] = [
  {
    id: 'exec-9001',
    job_id: 'restart-checkout-pods',
    state: 'succeeded',
    started_at: '2026-11-30T14:12:00.000Z',
    finished_at: '2026-11-30T14:14:31.000Z',
    approval_id: 'apr-7781',
    call_id: 'call-5512',
    requested_by: 'oncall@example.com',
  },
  {
    id: 'exec-9002',
    job_id: 'reindex-search',
    state: 'failed',
    started_at: '2026-11-30T02:00:00.000Z',
    finished_at: '2026-11-30T02:07:45.000Z',
  },
  {
    id: 'exec-9003',
    job_id: 'rotate-app-logs',
    state: 'unknown',
    raw_state: '"PAUSED_BY_OPERATOR"',
    started_at: '2026-12-01T03:00:00.000Z',
  },
  { id: 'exec-9004', job_id: 'scale-workers', state: 'running', started_at: '2026-12-01T09:58:00.000Z' },
];

export function createFixtureJobService(now: () => Date): JobService {
  const executions = new Map(EXECUTIONS.map((e) => [e.id, structuredClone(e)]));
  const started = new Set<string>();
  const fresh = new Set<string>();
  let next = 9101;

  return {
    host: 'fixture',
    source: 'fixture',

    listJobs: async () => structuredClone(JOBS),

    async run(jobId, _parameters, meta) {
      if (!JOBS.some((job) => job.id === jobId)) {
        throw new ToolRefusal('not_found', `runner at fixture does not know a run of job ${jobId}`);
      }
      const execution: Execution = {
        id: `exec-${next++}`,
        job_id: jobId,
        state: 'running',
        started_at: now().toISOString(),
        approval_id: meta.approval_id,
        call_id: meta.call_id,
        requested_by: meta.requested_by,
      };
      executions.set(execution.id, execution);
      started.add(execution.id);
      fresh.add(execution.id);
      return structuredClone(execution);
    },

    async execution(id) {
      const execution = executions.get(id);
      if (execution === undefined) {
        throw new ToolRefusal('not_found', `runner at fixture does not know execution ${id}`);
      }
      // A run started here reads as running once, then as succeeded.
      if (started.has(id) && !fresh.delete(id) && execution.state === 'running') {
        execution.state = 'succeeded';
        execution.finished_at = now().toISOString();
      }
      return structuredClone(execution);
    },
  };
}
