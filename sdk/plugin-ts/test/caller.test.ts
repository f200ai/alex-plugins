import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  callerVerificationFromEnv,
  CallerTokenError,
  createCallerVerifier,
  type CallerRejection,
} from '../src/index.ts';
import { jwksUrlFor } from '../src/caller.ts';
import { AUDIENCE, newSigner, OTHER_AUDIENCE, startInstall, type Install, type Signer } from './helpers.ts';

async function rejectionOf(run: Promise<unknown>): Promise<CallerRejection> {
  const err = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(err).toBeInstanceOf(CallerTokenError);
  return (err as CallerTokenError).reason;
}

describe('createCallerVerifier', () => {
  let signer: Signer;
  let stranger: Signer;
  let install: Install;

  beforeAll(async () => {
    signer = await newSigner('key-1');
    stranger = await newSigner('key-1');
    install = await startInstall([signer.jwk]);
  });

  afterAll(async () => {
    await install.close();
  });

  const verifier = () => createCallerVerifier({ issuer: install.issuer, audience: AUDIENCE });

  it('accepts a token of the install and returns the caller', async () => {
    const token = await signer.mint(install.issuer, { approval_id: 'appr-7' });

    const caller = await verifier()(token);

    expect(caller).toMatchObject({
      sub: 'user-42',
      email: 'olena@example.com',
      groups: ['sre', 'erp-readers'],
      callId: 'call-0001',
      approvalId: 'appr-7',
      issuer: install.issuer,
      audience: AUDIENCE,
      verified: true,
    });
    expect(caller.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('leaves email and approvalId absent and groups empty when the token has none', async () => {
    const token = await signer.mint(install.issuer, { email: undefined, groups: undefined });

    const caller = await verifier()(token);

    expect(caller.groups).toEqual([]);
    expect('email' in caller).toBe(false);
    expect('approvalId' in caller).toBe(false);
  });

  it('rejects a token minted for another plugin', async () => {
    const token = await signer.mint(install.issuer, { aud: OTHER_AUDIENCE });

    expect(await rejectionOf(verifier()(token))).toBe('audience');
  });

  it('rejects a token whose audience list does not name this plugin', async () => {
    const token = await signer.mint(install.issuer, { aud: [OTHER_AUDIENCE, 'plugin:conn-third'] });

    expect(await rejectionOf(verifier()(token))).toBe('audience');
  });

  it('rejects an expired token', async () => {
    const token = await signer.mint(install.issuer, {}, -30);

    expect(await rejectionOf(verifier()(token))).toBe('expired');
  });

  it('rejects a token without exp', async () => {
    const token = await signer.mint(install.issuer, { exp: undefined });

    expect(await rejectionOf(verifier()(token))).toBe('claims');
  });

  it('rejects a token of another issuer', async () => {
    const token = await signer.mint('https://evil.example');

    expect(await rejectionOf(verifier()(token))).toBe('issuer');
  });

  it('rejects a token signed by a key the install does not publish', async () => {
    const token = await stranger.mint(install.issuer);

    expect(await rejectionOf(verifier()(token))).toBe('signature');
  });

  it('rejects a token without call_id', async () => {
    const token = await signer.mint(install.issuer, { call_id: undefined });

    expect(await rejectionOf(verifier()(token))).toBe('claims');
  });

  it('rejects groups that are not a list of strings', async () => {
    const token = await signer.mint(install.issuer, { groups: 'sre' });

    expect(await rejectionOf(verifier()(token))).toBe('claims');
  });

  it('rejects a missing token', async () => {
    expect(await rejectionOf(verifier()(undefined))).toBe('missing');
  });

  it('rejects a token that is not a JWT', async () => {
    expect(await rejectionOf(verifier()('not-a-jwt'))).toBe('malformed');
    expect(await rejectionOf(verifier()(42))).toBe('malformed');
  });

  it('rejects an unsigned token', async () => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const body = { sub: 'user-42', call_id: 'c', aud: AUDIENCE, iss: install.issuer, exp: now + 60 };
    const token = `${encode({ alg: 'none' })}.${encode(body)}.`;

    expect(['malformed', 'signature']).toContain(await rejectionOf(verifier()(token)));
  });

  it('never puts the token into the error', async () => {
    const token = await signer.mint(install.issuer, { aud: OTHER_AUDIENCE });

    const err = await verifier()(token).catch((caught: unknown) => caught);

    expect(String((err as Error).message)).not.toContain(token);
    expect(JSON.stringify(err)).not.toContain(token);
  });

  it('fetches the JWKS once and reuses it for later calls', async () => {
    const verify = verifier();
    const before = install.jwksRequests();

    await verify(await signer.mint(install.issuer));
    await verify(await signer.mint(install.issuer, { call_id: 'call-0002' }));
    await verify(await signer.mint(install.issuer, { call_id: 'call-0003' }));

    expect(install.jwksRequests() - before).toBe(1);
  });

  it('reports an unreachable JWKS as unavailable, not as a bad token', async () => {
    const verify = createCallerVerifier({
      issuer: install.issuer,
      audience: AUDIENCE,
      jwksUrl: `${install.issuer}/nowhere`,
    });

    expect(await rejectionOf(verify(await signer.mint(install.issuer)))).toBe('jwks_unavailable');
  });
});

describe('callerVerificationFromEnv', () => {
  it('reads issuer, audience and the optional JWKS URL', () => {
    expect(callerVerificationFromEnv({ ALEX_ISSUER: 'https://alex.example', ALEX_PLUGIN_AUDIENCE: AUDIENCE })).toEqual({
      issuer: 'https://alex.example',
      audience: AUDIENCE,
    });
    expect(
      callerVerificationFromEnv({
        ALEX_ISSUER: 'https://alex.example',
        ALEX_PLUGIN_AUDIENCE: AUDIENCE,
        ALEX_JWKS_URL: 'https://keys.example/jwks',
      }).jwksUrl,
    ).toBe('https://keys.example/jwks');
  });

  it('names every missing variable', () => {
    expect(() => callerVerificationFromEnv({})).toThrow('set ALEX_ISSUER and ALEX_PLUGIN_AUDIENCE');
    expect(() => callerVerificationFromEnv({ ALEX_ISSUER: 'https://alex.example' })).toThrow(
      'set ALEX_PLUGIN_AUDIENCE,',
    );
  });

  it('derives the JWKS URL from the issuer', () => {
    expect(jwksUrlFor({ issuer: 'https://alex.example/', audience: AUDIENCE }).href).toBe(
      'https://alex.example/.well-known/jwks.json',
    );
  });
});
