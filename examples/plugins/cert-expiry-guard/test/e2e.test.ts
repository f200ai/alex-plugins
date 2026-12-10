// End to end with the SDK's test kit (it plays Alex with a signed caller token per call), while the plugin
// makes real TLS handshakes to servers on 127.0.0.1 with certificates made for this run.
import { createServer, type AddressInfo, type Server } from 'node:net';

import { startTestPlugin, type TestPlugin } from '@f200/alex-plugin/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { certExpiryGuard, type CertExpiryGuardOptions } from '../src/plugin.ts';
import { closedPort, makeCertificate, startTlsServer, type TestTlsServer } from './tls_server.ts';

interface Endpoint {
  endpoint: string;
  state: string;
  reason?: string;
  issuer?: string;
  subject_names?: string[];
  days_left?: number;
  trusted?: boolean;
  trust_error?: string;
}

interface Result {
  source: string;
  ok: boolean;
  counts: Record<string, number>;
  not_ok: string[];
  scope: Record<string, unknown>;
  endpoints: Endpoint[];
}

describe('cert-expiry-guard against TLS servers', () => {
  let healthy: TestTlsServer;
  let expiring: TestTlsServer;
  let expired: TestTlsServer;
  let untrusted: TestTlsServer;
  let silent: Server;
  let silentEndpoint: string;
  let refusedEndpoint: string;
  let trustedCa: string[];
  let kit: TestPlugin | undefined;
  let logLines: string[];

  beforeAll(async () => {
    // Distinct names: OpenSSL finds a trust anchor by subject name, so two anchors must not share one.
    const [healthyCert, expiringCert, expiredCert, untrustedCert] = await Promise.all([
      makeCertificate({ expiresInDays: 90, commonName: 'healthy' }),
      makeCertificate({ expiresInDays: 10, commonName: 'expiring' }),
      makeCertificate({ expiresInDays: -3, commonName: 'expired' }),
      makeCertificate({ expiresInDays: 200, commonName: 'intranet' }),
    ]);
    [healthy, expiring, expired, untrusted] = await Promise.all([
      startTlsServer(healthyCert),
      startTlsServer(expiringCert),
      startTlsServer(expiredCert),
      startTlsServer(untrustedCert),
    ]);
    trustedCa = [healthyCert.certPem, expiringCert.certPem, expiredCert.certPem];
    // Accepts TCP and never answers the TLS hello.
    silent = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    silentEndpoint = `127.0.0.1:${(silent.address() as AddressInfo).port}`;
    refusedEndpoint = `127.0.0.1:${await closedPort()}`;
  });

  afterAll(async () => {
    await Promise.all([healthy.close(), expiring.close(), expired.close(), untrusted.close()]);
    silent.close();
  });

  afterEach(async () => {
    await kit?.close();
    kit = undefined;
  });

  async function start(
    hosts: string[] | undefined,
    options: Partial<CertExpiryGuardOptions> = {},
  ): Promise<TestPlugin> {
    logLines = [];
    kit = await startTestPlugin(
      certExpiryGuard({ egress: ['127.0.0.1'], trustedCa, handshakeTimeoutMs: 500, ...options }),
      { env: hosts === undefined ? {} : { CERT_HOSTS: hosts.join(',') }, logSink: (line) => logLines.push(line) },
    );
    return kit;
  }

  it('reports every state, most urgent first, and one verdict over them', async () => {
    const all = [
      healthy.endpoint,
      expiring.endpoint,
      expired.endpoint,
      untrusted.endpoint,
      refusedEndpoint,
      silentEndpoint,
    ];
    const plugin = await start(all);

    const result = await plugin.call('cert_expiry_check');
    const body = result.structured as unknown as Result;

    expect(result.isError).toBe(false);
    expect(body.source).toBe('live');
    expect(body.ok).toBe(false);
    expect(body.counts).toEqual({ total: 6, healthy: 2, expiring: 1, expired: 1, unreachable: 2, untrusted: 2 });
    expect(body.scope).toEqual({ configured: 6, checked: 6, selection: 'all configured' });

    const byEndpoint = new Map(body.endpoints.map((e) => [e.endpoint, e]));
    expect(byEndpoint.get(healthy.endpoint)).toMatchObject({
      state: 'healthy',
      days_left: 90,
      trusted: true,
      issuer: 'CN=healthy, O=Example Test CA',
      subject_names: ['127.0.0.1', 'localhost'],
    });
    expect(byEndpoint.get(expiring.endpoint)).toMatchObject({ state: 'expiring', days_left: 10, trusted: true });
    expect(byEndpoint.get(expired.endpoint)).toMatchObject({ state: 'expired', days_left: -3, trusted: false });
    expect(byEndpoint.get(expired.endpoint)?.trust_error).toBe('CERT_HAS_EXPIRED');
    expect(byEndpoint.get(untrusted.endpoint)).toMatchObject({ state: 'healthy', trusted: false });
    expect(byEndpoint.get(untrusted.endpoint)?.trust_error).toMatch(/SELF_SIGNED/);
    expect(byEndpoint.get(refusedEndpoint)).toMatchObject({
      state: 'unreachable',
      reason: 'connection refused (ECONNREFUSED)',
    });
    expect(byEndpoint.get(silentEndpoint)).toMatchObject({
      state: 'unreachable',
      reason: 'no TLS handshake within 0.5 s',
    });

    const unreachableSorted = [refusedEndpoint, silentEndpoint].sort(
      (a, b) => Number(a.split(':')[1]) - Number(b.split(':')[1]),
    );
    expect(body.endpoints.map((e) => e.endpoint)).toEqual([
      expired.endpoint,
      ...unreachableSorted,
      expiring.endpoint,
      untrusted.endpoint,
      healthy.endpoint,
    ]);
    expect(body.not_ok).toEqual([expired.endpoint, ...unreachableSorted, expiring.endpoint, untrusted.endpoint]);
  });

  it('checks only the requested subset, with a narrower window', async () => {
    const plugin = await start([healthy.endpoint, expiring.endpoint, refusedEndpoint]);

    const body = (await plugin.call('cert_expiry_check', { hosts: [expiring.endpoint], within_days: 7 }))
      .structured as unknown as Result;

    expect(body.ok).toBe(true);
    expect(body.counts).toMatchObject({ total: 1, healthy: 1, unreachable: 0 });
    expect(body.scope).toEqual({ configured: 3, checked: 1, selection: 'hosts argument' });
  });

  it('refuses a host that is not configured with invalid_request, naming it', async () => {
    const plugin = await start([healthy.endpoint]);

    const result = await plugin.call('cert_expiry_check', { hosts: ['evil.example', healthy.endpoint] });

    expect(result.refusal).toBe('invalid_request');
    expect(result.text).toContain('evil.example not in CERT_HOSTS');
  });

  it('does not connect to a host outside egress', async () => {
    const plugin = await start([healthy.endpoint], { egress: ['www.example.com'] });

    const body = (await plugin.call('cert_expiry_check')).structured as unknown as Result;

    expect(body.ok).toBe(false);
    expect(body.endpoints[0]).toMatchObject({
      state: 'unreachable',
      reason: "not in the plugin's egress list; no connection was made",
    });
  });

  it('refuses as not ready, naming every bad CERT_HOSTS entry', async () => {
    const plugin = await start(['ok.example', 'https://bad.example']);

    const result = await plugin.call('cert_expiry_check');

    expect(result.refusal).toBe('not_ready');
    expect(result.text).toContain('CERT_HOSTS has entries that are not endpoints: "https://bad.example"');
  });

  it('is not ready without CERT_HOSTS, and names it', async () => {
    const plugin = await start(undefined);

    expect(await plugin.readiness()).toMatchObject({ ready: false, reasons: ['config_unset:CERT_HOSTS'] });
    expect((await plugin.call('cert_expiry_check')).refusal).toBe('not_ready');
  });

  it('logs counts only, never the endpoints it was given', async () => {
    const plugin = await start([healthy.endpoint, refusedEndpoint]);

    await plugin.call('cert_expiry_check');

    expect(logLines.join('\n')).toContain('"healthy":1');
    expect(logLines.join('\n')).not.toContain(healthy.endpoint);
    expect(logLines.join('\n')).not.toContain(refusedEndpoint);
  });
});
