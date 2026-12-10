// Fixture mode: what the handshakes would see on a realistic estate, relative to the time of the call, so
// days_left and every state are the same on every run. No socket is opened.
import { DAY_MS, endpointKey, type Endpoint, type Probe } from './tls_probe.ts';

interface FixtureEndpoint {
  host: string;
  port: number;
  /** Whole days to the end of validity; the certificate ends half a day after that. Absent: unreachable. */
  days?: number;
  issuer?: string;
  names?: string[];
  trustError?: string;
  reason?: string;
}

const ENDPOINTS: readonly FixtureEndpoint[] = [
  {
    host: 'www.example.com',
    port: 443,
    days: 74,
    issuer: "CN=R11, O=Let's Encrypt, C=US",
    names: ['example.com', 'www.example.com'],
  },
  {
    host: 'api.example.com',
    port: 443,
    days: 9,
    issuer: 'CN=Sectigo RSA Domain Validation Secure Server CA, O=Sectigo Limited, C=GB',
    names: ['api.example.com'],
  },
  {
    host: 'pay.example.com',
    port: 8443,
    days: -2,
    issuer: 'CN=DigiCert Global G2 TLS RSA SHA256 2020 CA1, O=DigiCert Inc, C=US',
    names: ['pay.example.com'],
  },
  {
    host: 'id.example.com',
    port: 443,
    days: 211,
    issuer: 'CN=Amazon RSA 2048 M02, O=Amazon, C=US',
    names: ['id.example.com'],
  },
  {
    host: 'cdn.example.com',
    port: 443,
    days: 23,
    issuer: "CN=R10, O=Let's Encrypt, C=US",
    names: ['*.cdn.example.com', 'cdn.example.com'],
  },
  { host: 'legacy-sftp.example.com', port: 443, reason: 'connection refused (ECONNREFUSED)' },
  {
    host: 'intranet.example.com',
    port: 443,
    days: 140,
    issuer: 'CN=intranet.example.com, O=Example IT',
    names: ['intranet.example.com'],
    trustError: 'DEPTH_ZERO_SELF_SIGNED_CERT',
  },
];

/** CERT_HOSTS in fixture mode. */
export const FIXTURE_HOSTS = ENDPOINTS.map((e) => (e.port === 443 ? e.host : `${e.host}:${e.port}`)).join(',');

/** The egress list the plugin declares: every fixture host, sorted. Replace with your own hosts. */
export const FIXTURE_EGRESS = [...new Set(ENDPOINTS.map((e) => e.host))].sort();

const byKey = new Map(ENDPOINTS.map((e) => [endpointKey(e), e]));

export function fixtureProbe(endpoint: Endpoint, now: Date): Probe {
  const seen = byKey.get(endpointKey(endpoint));
  if (seen === undefined) {
    return { reached: false, reason: 'not in the fixture data' };
  }
  if (seen.days === undefined) {
    return { reached: false, reason: seen.reason ?? 'unreachable' };
  }
  return {
    reached: true,
    issuer: seen.issuer ?? '(no name)',
    subject_names: [...(seen.names ?? [])].sort(),
    not_after: new Date(now.getTime() + seen.days * DAY_MS + DAY_MS / 2),
    trusted: seen.trustError === undefined,
    ...(seen.trustError === undefined ? {} : { trust_error: seen.trustError }),
  };
}
