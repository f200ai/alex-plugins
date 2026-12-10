import { describe, expect, it } from 'vitest';

import {
  classify,
  DAY_MS,
  egressAllows,
  parseEndpoint,
  parseEndpointList,
  sortResults,
  subjectNames,
  verdict,
  type EndpointResult,
} from '../src/tls_probe.ts';

const NOW = new Date('2026-12-01T12:00:00Z');
const reached = (days: number, trusted = true) => ({
  reached: true as const,
  issuer: 'CN=R11',
  subject_names: ['a.example'],
  not_after: new Date(NOW.getTime() + days * DAY_MS),
  trusted,
});

describe('parseEndpoint', () => {
  it('defaults the port to 443 and lower-cases the host', () => {
    expect(parseEndpoint(' WWW.Example.com ')).toEqual({ host: 'www.example.com', port: 443 });
  });

  it('reads a port and an IPv4 address', () => {
    expect(parseEndpoint('10.0.4.17:8443')).toEqual({ host: '10.0.4.17', port: 8443 });
  });

  it('refuses a URL, a bad port and a bad address', () => {
    expect(() => parseEndpoint('https://a.example')).toThrow(/not host or host:port/);
    expect(() => parseEndpoint('a.example:70000')).toThrow(/port outside/);
    expect(() => parseEndpoint('300.1.1.1')).toThrow(/DNS host or an IPv4/);
    expect(() => parseEndpoint('a_b.example')).toThrow(/DNS host or an IPv4/);
  });
});

describe('parseEndpointList', () => {
  it('sorts, drops duplicates and skips empty entries', () => {
    expect(parseEndpointList('b.example, a.example:8443,,a.example,b.example:443', 'CERT_HOSTS')).toEqual([
      { host: 'a.example', port: 443 },
      { host: 'a.example', port: 8443 },
      { host: 'b.example', port: 443 },
    ]);
  });

  it('names every bad entry at once', () => {
    expect(() => parseEndpointList('ok.example,bad one,x:0', 'CERT_HOSTS')).toThrow(
      /CERT_HOSTS has entries that are not endpoints: "bad one".*; "x:0"/,
    );
  });

  it('refuses an empty list', () => {
    expect(() => parseEndpointList(' , ', 'CERT_HOSTS')).toThrow('CERT_HOSTS lists no endpoint');
  });
});

describe('egressAllows', () => {
  it('matches exact names and subdomains of a wildcard, not the apex', () => {
    expect(egressAllows(['a.example', '*.b.example'], 'a.example')).toBe(true);
    expect(egressAllows(['a.example', '*.b.example'], 'x.b.example')).toBe(true);
    expect(egressAllows(['a.example', '*.b.example'], 'b.example')).toBe(false);
    expect(egressAllows(['a.example'], 'evil-a.example')).toBe(false);
  });
});

describe('subjectNames', () => {
  it('takes DNS and IP names, sorted, and falls back to the common name', () => {
    expect(
      subjectNames({ subjectaltname: 'DNS:b.example, IP Address:127.0.0.1, DNS:a.example', subject: {} as never }),
    ).toEqual(['127.0.0.1', 'a.example', 'b.example']);
    expect(subjectNames({ subjectaltname: undefined as never, subject: { CN: 'only.example' } as never })).toEqual([
      'only.example',
    ]);
  });
});

describe('classify', () => {
  const endpoint = { host: 'a.example', port: 443 };

  it('is expired at not_after, expiring within the window, healthy after it', () => {
    expect(classify(endpoint, reached(0), NOW, 30).state).toBe('expired');
    expect(classify(endpoint, reached(-3), NOW, 30)).toMatchObject({ state: 'expired', days_left: -3 });
    expect(classify(endpoint, reached(30), NOW, 30)).toMatchObject({ state: 'expiring', days_left: 30 });
    expect(classify(endpoint, reached(30.5), NOW, 30)).toMatchObject({ state: 'healthy', days_left: 30 });
  });

  it('keeps the reason of an unreachable endpoint', () => {
    expect(classify(endpoint, { reached: false, reason: 'connection refused (ECONNREFUSED)' }, NOW, 30)).toEqual({
      endpoint: 'a.example:443',
      host: 'a.example',
      port: 443,
      state: 'unreachable',
      reason: 'connection refused (ECONNREFUSED)',
    });
  });
});

describe('sortResults and verdict', () => {
  const at = (host: string, days: number | undefined, trusted = true): EndpointResult =>
    days === undefined
      ? classify({ host, port: 443 }, { reached: false, reason: 'refused' }, NOW, 30)
      : classify({ host, port: 443 }, reached(days, trusted), NOW, 30);

  it('orders expired, unreachable, expiring, healthy; untrusted first; fewest days; then name', () => {
    const sorted = sortResults([
      at('h1.example', 200),
      at('h2.example', 100, false),
      at('e2.example', 20),
      at('e1.example', 5),
      at('u.example', undefined),
      at('x.example', -1),
      at('h0.example', 200),
    ]);

    expect(sorted.map((r) => r.host)).toEqual([
      'x.example',
      'u.example',
      'e1.example',
      'e2.example',
      'h2.example',
      'h0.example',
      'h1.example',
    ]);
  });

  it('partitions the total and is not ok while anything is unknown, expiring or untrusted', () => {
    const result = verdict(sortResults([at('h.example', 200), at('u.example', undefined), at('t.example', 90, false)]));

    expect(result).toEqual({
      ok: false,
      counts: { total: 3, healthy: 2, expiring: 0, expired: 0, unreachable: 1, untrusted: 1 },
      not_ok: ['u.example:443', 't.example:443'],
    });
  });

  it('is ok when every endpoint is healthy and trusted, and for an empty list says so with zero counts', () => {
    expect(verdict([at('h.example', 200)]).ok).toBe(true);
    expect(verdict([])).toEqual({
      ok: true,
      counts: { total: 0, healthy: 0, expiring: 0, expired: 0, unreachable: 0, untrusted: 0 },
      not_ok: [],
    });
  });
});
