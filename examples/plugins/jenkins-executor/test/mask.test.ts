import { describe, expect, it } from 'vitest';

import { MASK, maskSecrets } from '../src/mask.ts';

describe('maskSecrets', () => {
  it('masks the API token by value, and leaves short literals alone', () => {
    const token = 'jenkins-test-token-91fe';

    expect(maskSecrets(`curl -u alex-bot:${token} x; again ${token}`, [token, 'short'])).toEqual({
      text: `curl -u alex-bot:${MASK} x; again ${MASK}`,
      masked: 2,
    });
    expect(maskSecrets('a short word', ['short'])).toEqual({ text: 'a short word', masked: 0 });
  });

  it('masks a longer literal before one it contains', () => {
    expect(maskSecrets('x abcdefgh-ijkl y', ['abcdefgh', 'abcdefgh-ijkl'])).toEqual({ text: `x ${MASK} y`, masked: 1 });
  });

  it('masks cloud access key ids', () => {
    expect(maskSecrets('key AKIAIOSFODNN7EXAMPLE used')).toEqual({ text: `key ${MASK} used`, masked: 1 });
  });

  it('masks the value of password, token, secret and key assignments, keeping the name and quotes', () => {
    const log = [
      'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY',
      'TF_VAR_db_password = hunter2-longer',
      '"api_token": "abc123"',
      "secret: 'shh'",
      'password=',
    ].join('\n');

    expect(maskSecrets(log)).toEqual({
      text: [
        `AWS_SECRET_ACCESS_KEY=${MASK}`,
        `TF_VAR_db_password = ${MASK}`,
        `"api_token": "${MASK}"`,
        `secret: '${MASK}'`,
        'password=',
      ].join('\n'),
      masked: 4,
    });
  });

  it('masks bearer and basic credentials and authorization headers, not the prose about them', () => {
    expect(maskSecrets('Authorization: Bearer abc.def.ghi')).toEqual({
      text: `Authorization: Bearer ${MASK}`,
      masked: 1,
    });
    expect(maskSecrets('sent bearer eyJhbGciOiJIUzI1NiJ9.payload')).toEqual({
      text: `sent bearer ${MASK}`,
      masked: 1,
    });
    expect(maskSecrets('header basic YWxleC1ib3Q6dG9rZW4=')).toEqual({ text: `header basic ${MASK}`, masked: 1 });
    expect(maskSecrets('uses basic authentication')).toEqual({ text: 'uses basic authentication', masked: 0 });
  });

  it('masks private key blocks, also one cut by the start or the end of the text', () => {
    const block = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nAAAA\n-----END RSA PRIVATE KEY-----';

    expect(maskSecrets(`before\n${block}\nafter`)).toEqual({
      text: `before\n-----BEGIN RSA PRIVATE KEY----- ${MASK} -----END RSA PRIVATE KEY-----\nafter`,
      masked: 1,
    });
    expect(maskSecrets('MIIEow\nAAAA\n-----END PRIVATE KEY-----\nafter')).toEqual({
      text: `${MASK} -----END PRIVATE KEY-----\nafter`,
      masked: 1,
    });
    expect(maskSecrets('before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3Blbn')).toEqual({
      text: `before\n-----BEGIN OPENSSH PRIVATE KEY----- ${MASK}`,
      masked: 1,
    });
  });

  it('returns ordinary text unchanged with nothing masked', () => {
    expect(maskSecrets('Apply complete! Resources: 1 added, 0 changed, 0 destroyed.')).toEqual({
      text: 'Apply complete! Resources: 1 added, 0 changed, 0 destroyed.',
      masked: 0,
    });
  });
});
