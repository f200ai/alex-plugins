// Where a plan summary comes from when the caller gives a reference instead of the plan: the cost service
//   GET /v1/plans/<ref>  -> 200 PlanSummary, or 404 when it has no such plan
// with `Authorization: Bearer <COST_SERVICE_TOKEN>`, through ctx.http; in fixture mode a fixed set of plans
// held in memory. Errors name the host and the HTTP status, never the token or a response body.
import { ToolRefusal, type Http } from '@f200/alex-plugin';
import { z } from 'zod';

import { planResource } from './rate_card.ts';

/** The cost service of COST_SERVICE_URL's default, and the host fixture mode names. */
export const FIXTURE_HOST = 'cost.example.com';

export const planSummary = z.object({
  repo: z.string().min(1).max(256),
  pull_request: z.number().int().positive(),
  generated_at: z.string().max(64).optional(),
  resources: z.array(planResource).max(5000),
});
export type PlanSummary = z.infer<typeof planSummary>;

export interface CostService {
  /** Host of the cost service, the subject of a fetched plan. */
  readonly host: string;
  /** The plan summary for `ref`, or undefined when the service has none. */
  plan(ref: string): Promise<PlanSummary | undefined>;
}

function baseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', 'COST_SERVICE_URL is not a URL');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '') {
    throw new ToolRefusal(
      'not_ready',
      'COST_SERVICE_URL must not hold credentials or a query: the token comes from COST_SERVICE_TOKEN',
    );
  }
  return url;
}

export interface HttpCostServiceOptions {
  /** ctx.http: bound to the plugin's egress, https only. */
  http: Http;
  url: string;
  token: string;
}

export function createCostService(options: HttpCostServiceOptions): CostService {
  const base = baseUrl(options.url);
  const host = base.host;
  const root = `${base.origin}${base.pathname.replace(/\/+$/, '')}/v1/plans`;
  const shown = 'GET /v1/plans/{ref}';
  return {
    host,
    async plan(ref) {
      const res = await options.http.request(`${root}/${encodeURIComponent(ref)}`, {
        headers: { authorization: `Bearer ${options.token}`, accept: 'application/json' },
      });
      if (res.status === 404) {
        return undefined;
      }
      if (res.status === 401 || res.status === 403) {
        throw new ToolRefusal(
          'upstream_status',
          `cost service at ${host} refused ${shown} (HTTP ${res.status}): check COST_SERVICE_TOKEN and its scope`,
        );
      }
      if (!res.ok) {
        // The body is not echoed: an error page can carry anything, the request included.
        throw new ToolRefusal('upstream_status', `cost service at ${host} answered HTTP ${res.status} for ${shown}`);
      }
      const parsed = planSummary.safeParse(res.json());
      if (!parsed.success) {
        const paths = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'))].sort();
        throw new ToolRefusal(
          'upstream_status',
          `cost service at ${host} answered ${shown} in an unexpected shape at ${paths.join(', ')}`,
        );
      }
      return parsed.data;
    },
  };
}

/** Deterministic plans for fixture mode: one under the default threshold, one over it, one with unpriced resources. */
export const FIXTURE_PLANS: Readonly<Record<string, PlanSummary>> = {
  'example-org/infra-live#412': {
    repo: 'example-org/infra-live',
    pull_request: 412,
    generated_at: '2026-11-30T09:12:00Z',
    resources: [
      {
        address: 'module.checkout.aws_eks_node_group.workers',
        type: 'aws_eks_node_group',
        action: 'change',
        size: { instance_type: 'm6i.xlarge', desired_size: 4 },
        previous_size: { instance_type: 'm6i.xlarge', desired_size: 3 },
      },
      {
        address: 'module.checkout.aws_ebs_volume.cache',
        type: 'aws_ebs_volume',
        action: 'add',
        size: { type: 'gp3', size: 200 },
      },
      {
        address: 'aws_instance.legacy_bastion',
        type: 'aws_instance',
        action: 'destroy',
        size: { instance_type: 't3.medium' },
      },
      { address: 'module.checkout.aws_security_group.cache', type: 'aws_security_group', action: 'add', size: {} },
    ],
  },
  'example-org/infra-live#418': {
    repo: 'example-org/infra-live',
    pull_request: 418,
    generated_at: '2026-11-30T14:40:00Z',
    resources: [
      {
        address: 'module.loyalty.aws_db_instance.main',
        type: 'aws_db_instance',
        action: 'add',
        size: { instance_class: 'db.r6g.large', storage_type: 'gp3', allocated_storage: 500, multi_az: true },
      },
      {
        address: 'module.loyalty.aws_elasticache_cluster.sessions',
        type: 'aws_elasticache_cluster',
        action: 'add',
        size: { node_type: 'cache.m6g.large', num_cache_nodes: 2 },
      },
      { address: 'module.loyalty.aws_nat_gateway.b', type: 'aws_nat_gateway', action: 'add', size: {} },
    ],
  },
  'example-org/infra-live#421': {
    repo: 'example-org/infra-live',
    pull_request: 421,
    generated_at: '2026-12-01T08:05:00Z',
    resources: [
      {
        address: 'aws_instance.reports',
        type: 'aws_instance',
        action: 'change',
        size: { instance_type: 'm6i.large' },
        previous_size: { instance_type: 't3.large' },
      },
      { address: 'aws_s3_bucket.exports', type: 'aws_s3_bucket', action: 'add', size: {} },
      {
        address: 'aws_instance.gpu_batch',
        type: 'aws_instance',
        action: 'add',
        size: { instance_type: 'g5.xlarge' },
      },
    ],
  },
};

export function createFixtureCostService(): CostService {
  return {
    host: FIXTURE_HOST,
    plan: (ref) => Promise.resolve(structuredClone(FIXTURE_PLANS[ref])),
  };
}
