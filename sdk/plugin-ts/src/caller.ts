import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

import { CallerTokenError } from './errors.ts';
import type { Env } from './secrets.ts';

/** Key of the per-call caller token in the `_meta` of a tools/call request. */
export const CALLER_META_KEY = 'ai.f200.alex/caller';

/**
 * Path of the JWKS under the issuer URL of an Alex install: the Ed25519 keys caller tokens are signed
 * with. /v1/oauth/jwks serves the same document.
 */
export const JWKS_PATH = '/.well-known/jwks.json';

export const ENV_ISSUER = 'ALEX_ISSUER';
export const ENV_AUDIENCE = 'ALEX_PLUGIN_AUDIENCE';
export const ENV_JWKS_URL = 'ALEX_JWKS_URL';

/** The person on whose behalf Alex makes a tool call, taken from a verified caller token. */
export interface Caller {
  /** Stable id of the principal of the turn. */
  sub: string;
  email?: string;
  groups: string[];
  /** Id of this tool call in Alex's call log. */
  callId: string;
  /** Set when the call ran through an approval. */
  approvalId?: string;
  issuer: string;
  audience: string;
  expiresAt: Date;
  /** False only in insecure dev mode, where no token is checked. */
  verified: boolean;
}

export interface CallerVerification {
  /** The `iss` Alex signs with: the base URL of the install. */
  issuer: string;
  /** The `aud` of tokens for this plugin: `plugin:<connection id>`. A token for another plugin fails. */
  audience: string;
  /** Defaults to `<issuer>/.well-known/jwks.json`. */
  jwksUrl?: string;
  /** Allowed clock difference in seconds. Defaults to 5. */
  clockToleranceSeconds?: number;
  /** How long fetched keys are reused, in seconds. Defaults to 600. An unknown `kid` refetches at most every 30 s. */
  jwksCacheSeconds?: number;
}

export type CallerVerifier = (token: unknown) => Promise<Caller>;

const ALGORITHMS = ['EdDSA'];

/** Verification settings from ALEX_ISSUER, ALEX_PLUGIN_AUDIENCE and the optional ALEX_JWKS_URL. */
export function callerVerificationFromEnv(env: Env): CallerVerification {
  const issuer = env[ENV_ISSUER];
  const audience = env[ENV_AUDIENCE];
  const missing = [
    [ENV_ISSUER, issuer],
    [ENV_AUDIENCE, audience],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (!issuer || !audience) {
    throw new Error(
      `caller verification is not configured: set ${missing.join(' and ')}, or pass definePlugin({ caller }). ` +
        `For local development only, pass caller: 'insecure-dev'.`,
    );
  }
  const jwksUrl = env[ENV_JWKS_URL];
  return jwksUrl ? { issuer, audience, jwksUrl } : { issuer, audience };
}

export function jwksUrlFor(config: CallerVerification): URL {
  if (config.jwksUrl) {
    return new URL(config.jwksUrl);
  }
  return new URL(config.issuer.replace(/\/+$/, '') + JWKS_PATH);
}

function stringArray(value: unknown): string[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value;
  }
  return undefined;
}

function optionalString(value: unknown): string | undefined | null {
  if (value === undefined || value === '') {
    return undefined;
  }
  return typeof value === 'string' ? value : null;
}

function callerFromPayload(payload: JWTPayload, audience: string): Caller {
  const groups = stringArray(payload['groups']);
  const email = optionalString(payload['email']);
  const approvalId = optionalString(payload['approval_id']);
  const callId = payload['call_id'];
  if (!payload.sub || !payload.iss || payload.exp === undefined) {
    throw new CallerTokenError('claims', 'sub, iss and exp are required');
  }
  if (typeof callId !== 'string' || callId === '') {
    throw new CallerTokenError('claims', 'call_id must be a non-empty string');
  }
  if (groups === undefined || email === null || approvalId === null) {
    throw new CallerTokenError('claims', 'email, groups or approval_id has the wrong type');
  }
  return {
    sub: payload.sub,
    groups,
    callId,
    issuer: payload.iss,
    audience,
    expiresAt: new Date(payload.exp * 1000),
    verified: true,
    ...(email === undefined ? {} : { email }),
    ...(approvalId === undefined ? {} : { approvalId }),
  };
}

function rejection(err: unknown): CallerTokenError {
  if (err instanceof CallerTokenError) {
    return err;
  }
  if (err instanceof errors.JWTExpired) {
    return new CallerTokenError('expired', 'the token is past its exp');
  }
  if (err instanceof errors.JWTClaimValidationFailed) {
    if (err.claim === 'aud') {
      return new CallerTokenError('audience', 'the token was issued for another audience');
    }
    if (err.claim === 'iss') {
      return new CallerTokenError('issuer', 'the token was issued by another issuer');
    }
    return new CallerTokenError('claims', `claim ${err.claim} is missing or invalid`);
  }
  if (
    err instanceof errors.JWSSignatureVerificationFailed ||
    err instanceof errors.JWKSNoMatchingKey ||
    err instanceof errors.JWKSMultipleMatchingKeys ||
    err instanceof errors.JOSEAlgNotAllowed
  ) {
    return new CallerTokenError('signature', 'the signature does not verify against the install JWKS');
  }
  if (err instanceof errors.JWSInvalid || err instanceof errors.JWTInvalid) {
    return new CallerTokenError('malformed', 'not a compact JWT');
  }
  return new CallerTokenError('jwks_unavailable', 'the install JWKS could not be read');
}

/**
 * A verifier of caller tokens for one plugin. The key set is fetched on first use and cached, so a
 * verifier must be created once per process, not per call.
 */
export function createCallerVerifier(config: CallerVerification, keys?: JWTVerifyGetKey): CallerVerifier {
  const getKey =
    keys ??
    createRemoteJWKSet(jwksUrlFor(config), {
      cacheMaxAge: (config.jwksCacheSeconds ?? 600) * 1000,
      cooldownDuration: 30_000,
      timeoutDuration: 5_000,
    });
  return async (token) => {
    if (token === undefined || token === null || token === '') {
      throw new CallerTokenError('missing', `the request has no _meta["${CALLER_META_KEY}"]`);
    }
    if (typeof token !== 'string') {
      throw new CallerTokenError('malformed', 'the token is not a string');
    }
    try {
      const { payload } = await jwtVerify(token, getKey, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms: ALGORITHMS,
        clockTolerance: config.clockToleranceSeconds ?? 5,
        requiredClaims: ['sub', 'iss', 'aud', 'exp'],
      });
      return callerFromPayload(payload, config.audience);
    } catch (err) {
      throw rejection(err);
    }
  };
}
