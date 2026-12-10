// End to end with the SDK's test kit: it plays Alex (a signed caller token per call) and answers ctx.http
// with a mock of the cost service at the default COST_SERVICE_URL, serving the plans of FIXTURE_PLANS.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { startTestPlugin, type HttpMock, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { FIXTURE_PLANS } from '../src/cost_service.ts';
import { prCostCheck } from '../src/plugin.ts';

const HOST = 'cost.example.com';
const TOKEN = 'cost-test-token-4f1a';
const REPO = 'example-org/infra-live';
const PREFIX = '/v1/plans/';

interface ServiceState {
  /** Answer every request with this status when set. */
  failWith?: number;
  /** Answer with this body instead of the plan. */
  body?: unknown;
}

function costMocks(state: ServiceState): HttpMock[] {
  return [
    {
      method: 'GET',
      host: HOST,
      path: new RegExp(`^${PREFIX}`),
      respond: (request) => {
        if (state.failWith !== undefined) {
          return { status: state.failWith, body: { error: `token ${TOKEN}` } };
        }
        if (request.headers.get('authorization') !== `Bearer ${TOKEN}`) {
          return { status: 401, body: {} };
        }
        if (state.body !== undefined) {
          return { body: state.body };
        }
        const ref = decodeURIComponent(new URL(request.url).pathname.slice(PREFIX.length));
        const plan = FIXTURE_PLANS[ref];
        return plan === undefined ? { status: 404, body: { error: 'no such plan' } } : { body: plan };
      },
    },
  ];
}

describe('pr-cost-check against a cost service', () => {
  let kit: TestPlugin;
  let logLines: string[];

  async function start(options: { token?: string; env?: Record<string, string>; service?: ServiceState } = {}) {
    logLines = [];
    kit = await startTestPlugin(prCostCheck({ now: () => new Date('2026-12-01T08:00:00Z') }), {
      env: { COST_SERVICE_TOKEN: options.token ?? TOKEN, ...options.env },
      http: costMocks(options.service ?? {}),
      logSink: (line) => logLines.push(line),
    });
  }

  const requested = () => kit.requests.map((request) => `${request.method} ${new URL(request.url).pathname}`);

  afterEach(async () => {
    await kit.close();
  });

  describe('verdicts', () => {
    it('passes a plan under the threshold and names its subject and source', async () => {
      await start();

      const result = await kit.call('pull_request_cost', {
        repo: REPO,
        pull_request: 412,
        plan_ref: `${REPO}#412`,
      });

      expect(result.isError).toBe(false);
      expect(result.structured).toMatchObject({
        source: 'live',
        repo: REPO,
        pull_request: 412,
        plan_source: 'cost_service',
        plan_ref: `${REPO}#412`,
        plan_generated_at: '2026-11-30T09:12:00Z',
        cost_service_host: HOST,
        checked_at: '2026-12-01T08:00:00.000Z',
        rate_card_source: 'default',
        currency: 'USD',
        monthly_delta: 125.79,
        monthly_increase: 156.16,
        monthly_decrease: 30.37,
        threshold_monthly: 200,
        threshold_source: 'default',
        verdict: 'pass',
        ok: true,
        resource_count: 4,
        priced_count: 4,
        unpriced_count: 0,
        by_action: { add: 2, change: 1, destroy: 1 },
        unpriced: [],
      });
      expect(result.structured?.['top_resources']).toEqual([
        {
          address: 'module.checkout.aws_eks_node_group.workers',
          type: 'aws_eks_node_group',
          action: 'change',
          monthly_delta: 140.16,
        },
        { address: 'aws_instance.legacy_bastion', type: 'aws_instance', action: 'destroy', monthly_delta: -30.37 },
        { address: 'module.checkout.aws_ebs_volume.cache', type: 'aws_ebs_volume', action: 'add', monthly_delta: 16 },
        {
          address: 'module.checkout.aws_security_group.cache',
          type: 'aws_security_group',
          action: 'add',
          monthly_delta: 0,
        },
      ]);
      expect(requested()).toEqual(['GET /v1/plans/example-org%2Finfra-live%23412']);
    });

    it('fails a plan over the threshold, costliest resource first', async () => {
      await start();

      const result = await kit.call('pull_request_cost', {
        repo: REPO,
        pull_request: 418,
        plan_ref: `${REPO}#418`,
        top: 1,
      });

      expect(result.structured).toMatchObject({
        monthly_delta: 693.89,
        verdict: 'fail',
        ok: false,
        verdict_reason: `${REPO}#418 adds 693.89 USD/month, over the threshold of 200.00 USD/month`,
        top_resources: [
          {
            address: 'module.loyalty.aws_db_instance.main',
            type: 'aws_db_instance',
            action: 'add',
            monthly_delta: 443.5,
          },
        ],
      });
    });

    it('answers unknown, not pass, while resources cannot be priced, and names them', async () => {
      await start();

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 421, plan_ref: `${REPO}#421` });

      expect(result.structured).toMatchObject({
        monthly_delta: 9.34,
        verdict: 'unknown',
        ok: false,
        verdict_reason: `2 of 3 resources of ${REPO}#421 cannot be priced; the priced part is 9.34 USD/month`,
        priced_count: 1,
        unpriced_count: 2,
      });
      expect((result.structured?.['unpriced'] as { address: string }[]).map((r) => r.address)).toEqual([
        'aws_instance.gpu_batch',
        'aws_s3_bucket.exports',
      ]);
    });

    it('fails even with unpriced additions when the priced part is already over the threshold', async () => {
      await start();

      const result = await kit.call('pull_request_cost', {
        repo: REPO,
        pull_request: 7,
        plan: {
          resources: [
            { address: 'aws_nat_gateway.a', type: 'aws_nat_gateway', action: 'add' },
            { address: 'aws_s3_bucket.b', type: 'aws_s3_bucket', action: 'add' },
          ],
        },
        threshold_monthly: 10,
      });

      expect(result.structured).toMatchObject({
        plan_source: 'inline',
        verdict: 'fail',
        threshold_source: 'argument',
        unpriced_count: 1,
      });
      expect(result.structured).not.toHaveProperty('cost_service_host');
      expect(kit.requests).toEqual([]);
    });

    it('stays unknown when an unpriced destroy could bring the cost under the threshold', async () => {
      await start();

      const result = await kit.call('pull_request_cost', {
        repo: REPO,
        pull_request: 8,
        plan: {
          resources: [
            { address: 'aws_nat_gateway.a', type: 'aws_nat_gateway', action: 'add' },
            { address: 'aws_s3_bucket.old', type: 'aws_s3_bucket', action: 'destroy' },
          ],
        },
        threshold_monthly: 10,
      });

      expect(result.structured).toMatchObject({ verdict: 'unknown', ok: false });
    });

    it('states the scope of an empty plan', async () => {
      await start();

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 9, plan: { resources: [] } });

      expect(result.structured).toMatchObject({
        verdict: 'pass',
        resource_count: 0,
        verdict_reason: `the plan of ${REPO}#9 lists no resources: no cost change`,
      });
    });
  });

  describe('configuration', () => {
    it('takes the threshold from PR_COST_THRESHOLD_MONTHLY', async () => {
      await start({ env: { PR_COST_THRESHOLD_MONTHLY: '100' } });

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 412, plan_ref: `${REPO}#412` });

      expect(result.structured).toMatchObject({ threshold_monthly: 100, threshold_source: 'config', verdict: 'fail' });
    });

    it('refuses a negative threshold setting with not_ready', async () => {
      await start({ env: { PR_COST_THRESHOLD_MONTHLY: '-5' } });

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 9, plan: { resources: [] } });

      expect(result.refusal).toBe('not_ready');
      expect(result.text).toContain('PR_COST_THRESHOLD_MONTHLY must be a non-negative number');
    });

    it('prices with the rate card of PR_COST_RATE_CARD_FILE', async () => {
      const file = join(tmpdir(), `pr-cost-card-${process.pid}.json`);
      await writeFile(
        file,
        JSON.stringify({
          version: 'test-card',
          currency: 'EUR',
          hours_per_month: 730,
          resources: { aws_nat_gateway: { components: [{ name: 'hours', unit: 'hour', price: 1 }] } },
        }),
        'utf8',
      );
      await start({ env: { PR_COST_RATE_CARD_FILE: file } });

      const result = await kit.call('pull_request_cost', {
        repo: REPO,
        pull_request: 9,
        plan: { resources: [{ address: 'aws_nat_gateway.a', type: 'aws_nat_gateway', action: 'add' }] },
      });

      expect(result.structured).toMatchObject({
        rate_card_version: 'test-card',
        rate_card_source: `file:pr-cost-card-${process.pid}.json`,
        currency: 'EUR',
      });
    });

    it('refuses an unreadable rate card with not_ready', async () => {
      await start({ env: { PR_COST_RATE_CARD_FILE: join(tmpdir(), 'pr-cost-card-missing.json') } });

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 9, plan: { resources: [] } });

      expect(result.refusal).toBe('not_ready');
      expect(result.text).toContain('rate card file:pr-cost-card-missing.json cannot be read');
    });
  });

  describe('refusals', () => {
    it('refuses a plan that belongs to another pull request with invalid_request', async () => {
      await start();

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 999, plan_ref: `${REPO}#412` });

      expect(result.refusal).toBe('invalid_request');
      expect(result.text).toContain(`belongs to ${REPO}#412, not ${REPO}#999`);
    });

    it('refuses a plan the cost service does not have with not_found', async () => {
      await start();

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 1, plan_ref: 'nope' });

      expect(result.refusal).toBe('not_found');
      expect(result.text).toContain(`the cost service at ${HOST} has no plan nope`);
    });

    it('asks for exactly one of plan and plan_ref, without calling the service', async () => {
      await start();

      const result = await kit.call('pull_request_cost', {
        repo: REPO,
        pull_request: 1,
        plan: { resources: [] },
        plan_ref: 'x',
      });

      expect(result.refusal).toBe('invalid_request');
      expect(result.text).toContain('give exactly one of plan and plan_ref');
      expect(kit.requests).toEqual([]);
    });

    it('refuses with upstream_status naming COST_SERVICE_TOKEN on a 401, never its value', async () => {
      await start({ token: 'wrong-token-0000' });

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 412, plan_ref: `${REPO}#412` });

      expect(result.refusal).toBe('upstream_status');
      expect(result.text).toContain('(HTTP 401): check COST_SERVICE_TOKEN');
      expect(JSON.stringify(result)).not.toContain('wrong-token-0000');
      expect(logLines.join('\n')).not.toContain('wrong-token-0000');
    });

    it('does not echo an upstream error body, which may hold the request', async () => {
      await start({ service: { failWith: 500 } });

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 412, plan_ref: `${REPO}#412` });

      expect(result.refusal).toBe('upstream_status');
      expect(result.text).toContain('answered HTTP 500');
      expect(result.text).not.toContain(TOKEN);
    });

    it('names the fields of a plan in an unexpected shape, not their values', async () => {
      await start({ service: { body: { repo: REPO, pull_request: 'four-twelve', resources: 'secret-text' } } });

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 412, plan_ref: `${REPO}#412` });

      expect(result.refusal).toBe('upstream_status');
      expect(result.text).toContain('unexpected shape at pull_request, resources');
      expect(result.text).not.toContain('secret-text');
    });

    it('refuses a cost service outside egress without calling it', async () => {
      await start({ env: { COST_SERVICE_URL: 'https://cost.elsewhere.example.org' } });

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 412, plan_ref: `${REPO}#412` });

      expect(result.refusal).toBe('egress_denied');
      expect(kit.requests).toEqual([]);
    });

    it('refuses a COST_SERVICE_URL that holds credentials with not_ready', async () => {
      await start({ env: { COST_SERVICE_URL: `https://user:pass@${HOST}` } });

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 412, plan_ref: `${REPO}#412` });

      expect(result.refusal).toBe('not_ready');
      expect(result.text).toContain('must not hold credentials');
      expect(kit.requests).toEqual([]);
    });

    it('keeps the token out of results and logs', async () => {
      await start();

      const result = await kit.call('pull_request_cost', { repo: REPO, pull_request: 412, plan_ref: `${REPO}#412` });

      expect([JSON.stringify(result), ...logLines].join('\n')).not.toContain(TOKEN);
      expect(logLines.join('\n')).toContain('pull request priced');
    });

    it('is not ready without the token, and names it', async () => {
      kit = await startTestPlugin(prCostCheck(), { http: costMocks({}) });

      expect(await kit.readiness()).toMatchObject({ ready: false, reasons: ['secret_unset:COST_SERVICE_TOKEN'] });
      expect(
        (await kit.call('pull_request_cost', { repo: REPO, pull_request: 9, plan: { resources: [] } })).refusal,
      ).toBe('not_ready');
    });
  });
});
