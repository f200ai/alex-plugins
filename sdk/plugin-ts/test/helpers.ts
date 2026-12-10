import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

export const AUDIENCE = 'plugin:conn-erp';
export const OTHER_AUDIENCE = 'plugin:conn-other';

export interface Signer {
  kid: string;
  jwk: JWK;
  /** A caller token as Alex mints it: EdDSA, 60 s, kid in the header. `claims` override the defaults. */
  mint(issuer: string, claims?: Record<string, unknown>, expiresInSeconds?: number): Promise<string>;
}

export async function newSigner(kid: string): Promise<Signer> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'EdDSA', use: 'sig' };
  return {
    kid,
    jwk,
    mint: (issuer, claims = {}, expiresInSeconds = 60) => {
      const now = Math.floor(Date.now() / 1000);
      const payload: Record<string, unknown> = {
        sub: 'user-42',
        email: 'olena@example.com',
        groups: ['sre', 'erp-readers'],
        call_id: 'call-0001',
        aud: AUDIENCE,
        iss: issuer,
        iat: now,
        exp: now + expiresInSeconds,
        ...claims,
      };
      for (const key of Object.keys(payload)) {
        if (payload[key] === undefined) {
          delete payload[key];
        }
      }
      return new SignJWT(payload).setProtectedHeader({ alg: 'EdDSA', kid, typ: 'JWT' }).sign(privateKey);
    },
  };
}

export interface Install {
  /** The issuer: base URL of the fake Alex install. Its JWKS is at /.well-known/jwks.json. */
  issuer: string;
  /** Number of JWKS requests served. */
  jwksRequests(): number;
  setKeys(keys: JWK[]): void;
  close(): Promise<void>;
}

export async function startInstall(keys: JWK[]): Promise<Install> {
  let served = keys;
  let requests = 0;
  const server = createServer((req, res) => {
    if (req.url !== '/.well-known/jwks.json') {
      res.writeHead(404).end();
      return;
    }
    requests += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys: served }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    issuer: `http://127.0.0.1:${port}`,
    jwksRequests: () => requests,
    setKeys: (next) => {
      served = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export function captureLogs(): { sink: (line: string) => void; lines: string[]; records(): Record<string, unknown>[] } {
  const lines: string[] = [];
  return {
    sink: (line) => lines.push(line),
    lines,
    records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}
