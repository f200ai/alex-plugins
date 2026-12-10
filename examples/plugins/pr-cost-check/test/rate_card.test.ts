import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadRateCard, monthlyCost, monthlyDelta, round2 } from '../src/rate_card.ts';

const { card } = loadRateCard();

describe('rate card', () => {
  it('loads the default card', () => {
    expect(loadRateCard().source).toBe('default');
    expect(card.currency).toBe('USD');
    expect(card.hours_per_month).toBe(730);
  });

  it('prices an hourly instance per month', () => {
    expect(monthlyCost(card, 'aws_instance', { instance_type: 'm6i.large' })).toEqual({ monthly: 0.096 * 730 });
  });

  it('multiplies by quantity and factors: a Multi-AZ database doubles instance and storage', () => {
    const single = monthlyCost(card, 'aws_db_instance', {
      instance_class: 'db.r6g.large',
      storage_type: 'gp3',
      allocated_storage: 500,
      multi_az: false,
    });
    const multi = monthlyCost(card, 'aws_db_instance', {
      instance_class: 'db.r6g.large',
      storage_type: 'gp3',
      allocated_storage: '500',
      multi_az: true,
    });

    expect(single).toEqual({ monthly: 164.25 + 57.5 });
    expect('monthly' in multi && round2(multi.monthly)).toBe(443.5);
  });

  it('names why a resource has no price', () => {
    expect(monthlyCost(card, 'aws_s3_bucket', {})).toEqual({
      reason: `no rate for aws_s3_bucket in rate card ${card.version}`,
    });
    expect(monthlyCost(card, 'aws_instance', {})).toEqual({
      reason: 'aws_instance compute: attribute instance_type is not given',
    });
    expect(monthlyCost(card, 'aws_ebs_volume', { type: 'gp3', size: -5 })).toEqual({
      reason: 'aws_ebs_volume storage: attribute size is not a non-negative number',
    });
    expect(monthlyCost(card, 'aws_db_instance', { instance_class: 'db.t3.micro', multi_az: 'maybe' })).toEqual({
      reason: 'aws_db_instance instance: no factor for multi_az=maybe',
    });
  });

  it('prices a change as after minus before, and a destroy as a saving', () => {
    const change = monthlyDelta(card, {
      address: 'a',
      type: 'aws_ebs_volume',
      action: 'change',
      size: { type: 'gp3', size: 300 },
      previous_size: { type: 'gp3', size: 100 },
    });
    const destroy = monthlyDelta(card, { address: 'b', type: 'aws_nat_gateway', action: 'destroy', size: {} });

    expect('monthly' in change && round2(change.monthly)).toBe(16);
    expect('monthly' in destroy && round2(destroy.monthly)).toBe(-32.85);
  });

  it('cannot price a change without the size before it', () => {
    expect(
      monthlyDelta(card, { address: 'a', type: 'aws_instance', action: 'change', size: { instance_type: 't3.small' } }),
    ).toEqual({ reason: 'action change without previous_size' });
  });

  it('refuses an invalid card file, naming the problem', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rate-card-'));
    const file = join(dir, 'broken.json');
    await writeFile(file, JSON.stringify({ version: 'x', currency: 'usd', hours_per_month: 730, resources: {} }));

    expect(() => loadRateCard(file)).toThrow('rate card file:broken.json is invalid: currency');
  });
});
