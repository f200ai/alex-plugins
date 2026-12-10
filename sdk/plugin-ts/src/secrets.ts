import { SecretError } from './errors.ts';

export interface SecretDeclaration {
  /** Environment variable name: `^[A-Z][A-Z0-9_]{0,63}$`. */
  name: string;
  /** What the secret is and where an admin gets it. */
  description: string;
  /**
   * True when the plugin works without the secret. serve() then starts while it is unset, the manifest
   * carries `optional: true`, and `secrets.get` still throws for it. Default: required.
   */
  optional?: boolean;
}

/** Read access to the secrets a plugin declared. Values come from the environment, by declared name only. */
export interface Secrets {
  /** The value of a declared secret. Throws SecretError when the name is undeclared or the variable is unset. */
  get(name: string): string;
  /** Declared names, sorted. */
  names(): string[];
  /** Whether a declared secret has a value now. False for an undeclared name. Use it for optional secrets. */
  has(name: string): boolean;
}

export type Env = Record<string, string | undefined>;

export function createSecrets(declared: readonly SecretDeclaration[], env: Env): Secrets {
  const names = declared.map((d) => d.name).sort();
  const known = new Set(names);
  return {
    get(name) {
      if (!known.has(name)) {
        throw new SecretError(name, `secret ${name} is not declared in definePlugin({ secrets })`);
      }
      const value = env[name];
      if (value === undefined || value === '') {
        throw new SecretError(name, `secret ${name} is declared but the environment variable is not set`);
      }
      return value;
    },
    names: () => [...names],
    has(name) {
      const value = env[name];
      return known.has(name) && value !== undefined && value !== '';
    },
  };
}

/** Declared required secrets with no value in the environment, sorted. Optional ones are skipped. */
export function missingSecrets(declared: readonly SecretDeclaration[], env: Env): string[] {
  return declared
    .filter((d) => d.optional !== true)
    .map((d) => d.name)
    .filter((name) => env[name] === undefined || env[name] === '')
    .sort();
}
