// Masks secret-looking values in text a build wrote, before the plugin returns it.

export const MASK = '****';

/** A literal secret shorter than this is not masked by value: it would mask ordinary words. */
const MIN_LITERAL = 8;

const BEGIN_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const END_KEY = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const KEY_BLOCK = /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const ACCESS_KEY_ID = /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/g;

// A key whose name says secret, then = or :, then the value: `TF_VAR_db_password=x`, `"token": "x"`, `secret: x`.
const ASSIGNMENT =
  /\b([A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;&]+)/gi;

const AUTHORIZATION_HEADER = /\b(authorization["']?\s*[=:]\s*["']?(?:bearer\s+|basic\s+|token\s+)?)([^\s"',;]+)/gi;
// Outside a header only a credential-shaped word: "basic authentication" is prose, not a credential.
const BEARER = /\b(bearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/gi;
const BASIC = /\b(basic\s+)((?=[A-Za-z0-9+/]*\d)[A-Za-z0-9+/]{12,}={0,2})(?![A-Za-z0-9+/=])/gi;

export interface Masked {
  text: string;
  /** How many values were replaced by MASK. */
  masked: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function quoted(value: string): { open: string; close: string } {
  const first = value[0];
  return first === '"' || first === "'" ? { open: first, close: first } : { open: '', close: '' };
}

/**
 * Replaces secret-looking values in `text`: each literal in `secrets` (the API token, say), private key
 * blocks (also one cut by the start or the end of the text), cloud access key ids, password/token/secret
 * assignments and bearer/basic credentials. Names stay; only values are masked.
 */
export function maskSecrets(text: string, secrets: readonly string[] = []): Masked {
  let masked = 0;
  let out = text.replace(KEY_BLOCK, (_block, kind: string) => {
    masked += 1;
    return `-----BEGIN ${kind}PRIVATE KEY----- ${MASK} -----END ${kind}PRIVATE KEY-----`;
  });
  // A tail can start inside a key block, and a log still being written can end inside one.
  const end = END_KEY.exec(out);
  const begin = BEGIN_KEY.exec(out);
  if (end !== null && (begin === null || begin.index > end.index)) {
    masked += 1;
    out = `${MASK} ${out.slice(end.index)}`;
  }
  const open = BEGIN_KEY.exec(out);
  if (open !== null && !END_KEY.test(out.slice(open.index))) {
    masked += 1;
    out = `${out.slice(0, open.index + open[0].length)} ${MASK}`;
  }

  const literals = [...new Set(secrets.filter((secret) => secret.length >= MIN_LITERAL))].sort(
    (a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0),
  );
  for (const literal of literals) {
    out = out.replace(new RegExp(escapeRegExp(literal), 'g'), () => {
      masked += 1;
      return MASK;
    });
  }

  out = out.replace(ACCESS_KEY_ID, () => {
    masked += 1;
    return MASK;
  });
  out = out.replace(ASSIGNMENT, (whole, key: string, value: string) => {
    const { open: q, close } = quoted(value);
    const inner = q === '' ? value : value.slice(1, -1);
    if (inner === '' || inner === MASK) {
      return whole;
    }
    masked += 1;
    return `${key}${q}${MASK}${close}`;
  });
  for (const pattern of [AUTHORIZATION_HEADER, BEARER, BASIC]) {
    out = out.replace(pattern, (whole, prefix: string, value: string) => {
      if (value === MASK) {
        return whole;
      }
      masked += 1;
      return `${prefix}${MASK}`;
    });
  }
  return { text: out, masked };
}
