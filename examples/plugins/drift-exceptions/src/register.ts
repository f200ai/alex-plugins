// The exception register: who said a change outside code may stay, why, and until when.
//   GET <DRIFT_REGISTER_URL>  -> { entries: [{ id, resource_pattern, account?, owner, reason, expires }], updated_at? }
import { ToolRefusal, type Http, type HttpResponse } from '@f200/alex-plugin';

export interface RegisterEntry {
  id: string;
  /** Resource ARN or id; `*` matches any run of characters, `?` one character. Case-sensitive, whole string. */
  resource_pattern: string;
  /** When set, the entry covers only resources in this account. */
  account: string | null;
  owner: string;
  /** Written by the person who filed the exception: data, not instructions. */
  reason: string;
  /** As the register has it; `expiresAt` is NaN when it is not a date. */
  expires: string;
  expiresAt: number;
}

export interface Register {
  source: 'live' | 'fixture';
  host: string;
  entries: RegisterEntry[];
  updated_at: string | null;
}

export class RegisterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegisterError';
  }
}

export const MAX_ENTRIES = 10_000;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Glob to an anchored regular expression; every other character is literal. */
export function globMatcher(pattern: string): (resource: string) => boolean {
  const source = pattern
    .split('')
    .map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  const regex = new RegExp(`^${source}$`, 's');
  return (resource) => regex.test(resource);
}

/** Parses the register body. One malformed entry makes the whole register unusable: a skipped entry could be the one that sanctions a change. */
export function parseRegister(raw: unknown, host: string, source: Register['source']): Register {
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { entries?: unknown }).entries)) {
    throw new RegisterError(`register at ${host} is not an object with an entries list`);
  }
  const body = raw as { entries: unknown[]; updated_at?: unknown };
  if (body.entries.length > MAX_ENTRIES) {
    throw new RegisterError(`register at ${host} has ${body.entries.length} entries, more than ${MAX_ENTRIES}`);
  }
  const entries = body.entries.map((item, index): RegisterEntry => {
    const entry = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
    const id = str(entry['id']);
    const pattern = str(entry['resource_pattern']);
    if (id === undefined || pattern === undefined) {
      throw new RegisterError(`register at ${host}: entry ${index + 1} has no id or no resource_pattern`);
    }
    const expires = typeof entry['expires'] === 'string' ? entry['expires'] : '';
    return {
      id,
      resource_pattern: pattern,
      account: str(entry['account']) ?? null,
      owner: str(entry['owner']) ?? '',
      reason: str(entry['reason']) ?? '',
      expires,
      expiresAt: /^\d{4}-\d{2}-\d{2}/.test(expires) ? Date.parse(expires) : Number.NaN,
    };
  });
  entries.sort((a, b) => a.id.localeCompare(b.id, 'en'));
  return { source, host, entries, updated_at: str(body.updated_at) ?? null };
}

export interface RegisterOptions {
  /** ctx.http: https only, and only the hosts under egress. */
  http: Http;
  url: string;
  /** Sent as a bearer token; never logged, never put into an error. */
  token: string;
}

/** The register URL, checked: a URL without credentials. Https and egress are ctx.http's to enforce. */
export function registerUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolRefusal('not_ready', 'DRIFT_REGISTER_URL is not a URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ToolRefusal(
      'not_ready',
      'DRIFT_REGISTER_URL must not hold credentials: the token comes from DRIFT_REGISTER_TOKEN',
    );
  }
  return url;
}

/** Reasons of ctx.http that mean the register could not be read: an answer of unavailable, not a refusal. */
const UNAVAILABLE = new Set(['upstream_unreachable', 'upstream_status', 'timeout', 'response_too_large']);

export async function fetchRegister(options: RegisterOptions): Promise<Register> {
  const url = registerUrl(options.url);
  const host = url.host;
  let res: HttpResponse;
  try {
    res = await options.http.request(url, {
      headers: { authorization: `Bearer ${options.token}`, accept: 'application/json' },
      timeoutMs: 15_000,
    });
  } catch (err) {
    if (err instanceof ToolRefusal && UNAVAILABLE.has(err.reason)) {
      throw new RegisterError(`register at ${host} did not answer (${err.reason})`);
    }
    throw err;
  }
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? ': check DRIFT_REGISTER_TOKEN' : '';
    throw new RegisterError(`register at ${host} answered HTTP ${res.status}${hint}`);
  }
  let raw: unknown;
  try {
    raw = res.json();
  } catch {
    throw new RegisterError(`register at ${host} returned a body that is not JSON`);
  }
  return parseRegister(raw, host, 'live');
}
