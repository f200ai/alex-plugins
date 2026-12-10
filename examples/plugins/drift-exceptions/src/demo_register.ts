// The demo register of fixture mode (ALEX_PLUGIN_FIXTURES=1). It lives in src/ because the image leaves
// fixtures/ out; fixtures/*.json are the calls `alex plugin test` replays against it.

import { parseRegister, type Register } from './register.ts';

/** The host of DRIFT_REGISTER_URL's default; fixture mode names it as the register it judged against. */
export const REGISTER_HOST = 'exceptions.example.com';

/** Fixture mode judges as of this instant unless the call gives as_of, so its verdicts never drift with the clock. */
export const FIXTURE_AS_OF = '2026-12-01T09:00:00Z';

const BODY = {
  updated_at: '2026-11-28T16:42:00Z',
  entries: [
    {
      id: 'EXC-101',
      resource_pattern: 'arn:aws:ec2:eu-central-1:111122223333:security-group/sg-0a1b2c3d4e5f60718',
      owner: 'platform-team@example.com',
      reason: 'Temporary 443 ingress for the vendor VPN cutover, CHG-8812',
      expires: '2026-12-15T00:00:00Z',
    },
    {
      id: 'EXC-102',
      resource_pattern: 'arn:aws:rds:eu-central-1:111122223333:db:orders-*',
      account: '111122223333',
      owner: 'payments-team@example.com',
      reason: 'Manual parameter group change during the Postgres 17 upgrade',
      expires: '2026-11-20T00:00:00Z',
    },
    {
      id: 'EXC-103',
      resource_pattern: 'arn:aws:s3:::analytics-scratch-*',
      owner: 'data-team@example.com',
      reason: 'Scratch buckets created by notebooks, cleaned weekly',
      expires: '2027-03-31T00:00:00Z',
    },
    {
      id: 'EXC-104',
      resource_pattern: 'arn:aws:lambda:eu-central-1:444455556666:function:legacy-*',
      owner: 'integrations-team@example.com',
      reason: 'Legacy functions until the queue migration',
      expires: 'end of Q1',
    },
  ],
};

export function demoRegister(): Register {
  return parseRegister(structuredClone(BODY), REGISTER_HOST, 'fixture');
}
