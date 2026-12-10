import { describe, expect, it } from 'vitest';

import { SecretError } from '../src/index.ts';
import { createSecrets, missingSecrets } from '../src/secrets.ts';

const declared = [
  { name: 'ERP_TOKEN', description: 'ERP service token.' },
  { name: 'CMDB_KEY', description: 'Key of the CMDB.' },
];

describe('createSecrets', () => {
  it('returns the value of a declared secret from the environment', () => {
    expect(createSecrets(declared, { ERP_TOKEN: 'tok' }).get('ERP_TOKEN')).toBe('tok');
  });

  it('reads the environment at call time, so a rotated value is seen', () => {
    const env: Record<string, string> = { ERP_TOKEN: 'old' };
    const secrets = createSecrets(declared, env);
    env['ERP_TOKEN'] = 'new';

    expect(secrets.get('ERP_TOKEN')).toBe('new');
  });

  it('refuses a name that was not declared, even when the variable exists', () => {
    const secrets = createSecrets(declared, { AWS_SECRET_ACCESS_KEY: 'x' });

    expect(() => secrets.get('AWS_SECRET_ACCESS_KEY')).toThrow(SecretError);
    expect(() => secrets.get('AWS_SECRET_ACCESS_KEY')).toThrow('is not declared');
  });

  it('refuses a declared secret that is unset or empty', () => {
    expect(() => createSecrets(declared, {}).get('ERP_TOKEN')).toThrow('environment variable is not set');
    expect(() => createSecrets(declared, { ERP_TOKEN: '' }).get('ERP_TOKEN')).toThrow(SecretError);
  });

  it('lists the declared names sorted', () => {
    expect(createSecrets(declared, {}).names()).toEqual(['CMDB_KEY', 'ERP_TOKEN']);
  });
});

describe('missingSecrets', () => {
  it('names the declared secrets with no value, sorted', () => {
    expect(missingSecrets(declared, {})).toEqual(['CMDB_KEY', 'ERP_TOKEN']);
    expect(missingSecrets(declared, { ERP_TOKEN: 'tok', CMDB_KEY: '' })).toEqual(['CMDB_KEY']);
    expect(missingSecrets(declared, { ERP_TOKEN: 'tok', CMDB_KEY: 'key' })).toEqual([]);
  });

  it('skips optional secrets, which default to required', () => {
    const mixed = [declared[0]!, { ...declared[1]!, optional: true }];

    expect(missingSecrets(mixed, {})).toEqual(['ERP_TOKEN']);
    expect(missingSecrets([{ ...declared[0]!, optional: false }], {})).toEqual(['ERP_TOKEN']);
  });
});

describe('Secrets.has', () => {
  it('is true only for a declared secret with a value, and get still throws for an unset optional one', () => {
    const optional = [{ name: 'CMDB_KEY', description: 'Key of the CMDB.', optional: true }];
    const secrets = createSecrets(optional, { CMDB_KEY: '', OTHER: 'x' });

    expect(secrets.has('CMDB_KEY')).toBe(false);
    expect(secrets.has('OTHER')).toBe(false);
    expect(() => secrets.get('CMDB_KEY')).toThrow(SecretError);
    expect(createSecrets(optional, { CMDB_KEY: 'k' }).has('CMDB_KEY')).toBe(true);
  });
});
