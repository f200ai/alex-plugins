// Endpoints, the TLS handshake that reads their certificate, and the verdict over them. No model, no guess:
// every state and every count below is computed here.
import { isIP } from 'node:net';
import { connect, type PeerCertificate, type TLSSocket } from 'node:tls';

export const DEFAULT_PORT = 443;
export const MAX_ENDPOINTS = 100;
export const DAY_MS = 86_400_000;

/** In order of urgency: an expired certificate is an outage, an unreachable endpoint is an unknown. */
export const STATES = ['expired', 'unreachable', 'expiring', 'healthy'] as const;
export type State = (typeof STATES)[number];

export interface Endpoint {
  host: string;
  port: number;
}

export const endpointKey = (endpoint: Endpoint): string => `${endpoint.host}:${endpoint.port}`;

const DNS_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** `host` or `host:port`, port 443 by default. Host names are lower-cased; IPv6 literals are not accepted. */
export function parseEndpoint(raw: string): Endpoint {
  const text = raw.trim().toLowerCase();
  const match = /^([^:\s]+)(?::(\d{1,5}))?$/.exec(text);
  const host = match?.[1];
  if (match === null || host === undefined) {
    throw new Error(`${JSON.stringify(raw)} is not host or host:port`);
  }
  const lastLabel = host.split('.').at(-1) ?? '';
  const valid = /^\d+$/.test(lastLabel) ? isIP(host) === 4 : DNS_NAME.test(host);
  if (!valid) {
    throw new Error(`${JSON.stringify(raw)} does not name a DNS host or an IPv4 address`);
  }
  const port = match[2] === undefined ? DEFAULT_PORT : Number(match[2]);
  if (port < 1 || port > 65535) {
    throw new Error(`${JSON.stringify(raw)} has a port outside 1 to 65535`);
  }
  return { host, port };
}

export function compareEndpoints(a: Endpoint, b: Endpoint): number {
  return a.host < b.host ? -1 : a.host > b.host ? 1 : a.port - b.port;
}

/** A comma-separated list, as CERT_HOSTS holds it: every bad entry named at once, duplicates dropped, sorted. */
export function parseEndpointList(raw: string, what: string): Endpoint[] {
  const problems: string[] = [];
  const byKey = new Map<string, Endpoint>();
  for (const entry of raw.split(',').filter((part) => part.trim() !== '')) {
    try {
      const endpoint = parseEndpoint(entry);
      byKey.set(endpointKey(endpoint), endpoint);
    } catch (err) {
      problems.push((err as Error).message);
    }
  }
  if (problems.length > 0) {
    throw new Error(`${what} has entries that are not endpoints: ${problems.join('; ')}`);
  }
  if (byKey.size === 0) {
    throw new Error(`${what} lists no endpoint`);
  }
  if (byKey.size > MAX_ENDPOINTS) {
    throw new Error(`${what} lists ${byKey.size} endpoints; at most ${MAX_ENDPOINTS} are checked`);
  }
  return [...byKey.values()].sort(compareEndpoints);
}

/** Whether a host is on the egress list: an exact name, or a `*.` wildcard that covers subdomains only. */
export function egressAllows(egress: readonly string[], host: string): boolean {
  return egress.some((entry) => entry === host || (entry.startsWith('*.') && host.endsWith(entry.slice(1))));
}

/** What one handshake saw. Text taken from the certificate is data written by whoever issued it. */
export type Probe =
  | {
      reached: true;
      issuer: string;
      subject_names: string[];
      not_after: Date;
      trusted: boolean;
      trust_error?: string;
    }
  | { reached: false; reason: string };

export interface ProbeOptions {
  timeoutMs: number;
  /** Extra trust anchors, PEM. Without them the Node.js root store decides `trusted`. */
  ca?: readonly string[];
  signal: AbortSignal;
}

const ERROR_REASONS: Record<string, string> = {
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset during the handshake',
  ENOTFOUND: 'DNS name not found',
  EAI_AGAIN: 'DNS lookup did not answer',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  ETIMEDOUT: 'connection timed out',
};

function reasonOf(err: NodeJS.ErrnoException): string {
  const code = err.code ?? err.name;
  const known = ERROR_REASONS[code];
  return known === undefined ? `TLS handshake did not complete (${code})` : `${known} (${code})`;
}

function nameValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(' + ') : value;
}

/** `CN=R11, O=Let's Encrypt, C=US`: the parts of a distinguished name a person reads, in that order. */
function formatName(name: PeerCertificate['issuer'] | undefined): string {
  const parts: string[] = [];
  for (const field of ['CN', 'O', 'C'] as const) {
    const value = nameValue((name as unknown as Record<string, string | string[] | undefined> | undefined)?.[field]);
    if (value !== undefined && value !== '') {
      parts.push(`${field}=${value}`);
    }
  }
  return parts.length === 0 ? '(no name)' : parts.join(', ');
}

/** DNS names and IP addresses of the subject alternative names; the common name when there are none. */
export function subjectNames(cert: Pick<PeerCertificate, 'subjectaltname' | 'subject'>): string[] {
  const names = (cert.subjectaltname ?? '')
    .split(', ')
    .map((entry) => /^(?:DNS|IP Address):(.+)$/.exec(entry.trim())?.[1])
    .filter((name): name is string => name !== undefined);
  if (names.length === 0) {
    const cn = nameValue(
      (cert.subject as unknown as Record<string, string | string[] | undefined> | undefined)?.['CN'],
    );
    if (cn !== undefined && cn !== '') {
      names.push(cn);
    }
  }
  return [...new Set(names)].sort();
}

function readCertificate(socket: TLSSocket): Probe {
  const cert = socket.getPeerCertificate(false);
  if (cert === null || Object.keys(cert).length === 0) {
    return { reached: false, reason: 'the server presented no certificate' };
  }
  const notAfter = new Date(cert.valid_to);
  if (Number.isNaN(notAfter.getTime())) {
    return { reached: false, reason: 'the certificate has an end of validity that cannot be read' };
  }
  const trustError = socket.authorizationError;
  return {
    reached: true,
    issuer: formatName(cert.issuer),
    subject_names: subjectNames(cert),
    not_after: notAfter,
    trusted: socket.authorized,
    ...(socket.authorized || trustError === undefined ? {} : { trust_error: String(trustError) }),
  };
}

/**
 * One TLS handshake. The certificate is read even when it does not verify, so an expired or untrusted
 * certificate is reported with its dates; `trusted` says whether the chain and the host name verified.
 * Never rejects: a failure is an unreachable probe with its reason.
 */
export function probe(endpoint: Endpoint, options: ProbeOptions): Promise<Probe> {
  return new Promise((resolve) => {
    if (options.signal.aborted) {
      resolve({ reached: false, reason: 'cancelled before the handshake' });
      return;
    }
    const socket = connect({
      host: endpoint.host,
      port: endpoint.port,
      ...(isIP(endpoint.host) === 0 ? { servername: endpoint.host } : {}),
      rejectUnauthorized: false,
      ...(options.ca === undefined ? {} : { ca: [...options.ca] }),
    });
    let settled = false;
    const finish = (result: Probe) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ reached: false, reason: `no TLS handshake within ${options.timeoutMs / 1000} s` }),
      options.timeoutMs,
    );
    const onAbort = () => finish({ reached: false, reason: 'cancelled' });
    options.signal.addEventListener('abort', onAbort, { once: true });
    socket.once('secureConnect', () => finish(readCertificate(socket)));
    socket.once('error', (err: NodeJS.ErrnoException) => finish({ reached: false, reason: reasonOf(err) }));
  });
}

export interface EndpointResult {
  endpoint: string;
  host: string;
  port: number;
  state: State;
  reason?: string;
  issuer?: string;
  subject_names?: string[];
  not_after?: string;
  days_left?: number;
  trusted?: boolean;
  trust_error?: string;
}

/** The state of one endpoint at `now`: expired at or after not_after, expiring within `withinDays` of it. */
export function classify(endpoint: Endpoint, seen: Probe, now: Date, withinDays: number): EndpointResult {
  const subject = { endpoint: endpointKey(endpoint), host: endpoint.host, port: endpoint.port };
  if (!seen.reached) {
    return { ...subject, state: 'unreachable', reason: seen.reason };
  }
  const leftMs = seen.not_after.getTime() - now.getTime();
  const state: State = leftMs <= 0 ? 'expired' : leftMs <= withinDays * DAY_MS ? 'expiring' : 'healthy';
  return {
    ...subject,
    state,
    issuer: seen.issuer,
    subject_names: seen.subject_names,
    not_after: seen.not_after.toISOString(),
    days_left: Math.floor(leftMs / DAY_MS),
    trusted: seen.trusted,
    ...(seen.trust_error === undefined ? {} : { trust_error: seen.trust_error }),
  };
}

/** By state in urgency order, then untrusted first, then fewest days left, then host and port. */
export function sortResults(results: readonly EndpointResult[]): EndpointResult[] {
  return [...results].sort(
    (a, b) =>
      STATES.indexOf(a.state) - STATES.indexOf(b.state) ||
      Number(a.trusted !== false) - Number(b.trusted !== false) ||
      (a.days_left ?? Number.MAX_SAFE_INTEGER) - (b.days_left ?? Number.MAX_SAFE_INTEGER) ||
      compareEndpoints(a, b),
  );
}

export interface Counts {
  total: number;
  healthy: number;
  expiring: number;
  expired: number;
  unreachable: number;
  untrusted: number;
}

export interface Verdict {
  ok: boolean;
  counts: Counts;
  not_ok: string[];
}

/**
 * ok only when every endpoint is healthy and trusted. healthy, expiring, expired and unreachable partition
 * `total`; `untrusted` counts reached endpoints whose chain or name did not verify, across those states.
 */
export function verdict(sorted: readonly EndpointResult[]): Verdict {
  const counts: Counts = { total: sorted.length, healthy: 0, expiring: 0, expired: 0, unreachable: 0, untrusted: 0 };
  for (const result of sorted) {
    counts[result.state] += 1;
    if (result.trusted === false) {
      counts.untrusted += 1;
    }
  }
  const notOk = sorted.filter((r) => r.state !== 'healthy' || r.trusted === false).map((r) => r.endpoint);
  return { ok: notOk.length === 0, counts, not_ok: notOk };
}
