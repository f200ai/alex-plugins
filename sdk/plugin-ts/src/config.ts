import { ConfigError } from './errors.ts';
import { configValueProblem, type ManifestConfig } from './manifest.ts';
import type { Env } from './secrets.ts';

/** A non-secret setting, as declared in definePlugin({ config }) and written to the manifest. */
export type ConfigDeclaration = ManifestConfig;

export type ConfigValue = string | number | boolean;

/**
 * Read access to the settings a plugin declared. The install admin sets each one per plugin connection;
 * it reaches the plugin as an environment variable of the same name.
 */
export interface Config {
  /**
   * The value of a declared setting, typed by its declaration (string, number or boolean; an enum is its
   * string), the default when unset, undefined when unset without a default. Throws ConfigError for a
   * name that is not declared or a value that is not of the declared type.
   */
  get(name: string): ConfigValue | undefined;
  /** As get, for a string or enum setting that is required or has a default. Throws when it has no value. */
  string(name: string): string;
  /** As get, for a number setting that is required or has a default. Throws when it has no value. */
  number(name: string): number;
  /** As get, for a boolean setting that is required or has a default. Throws when it has no value. */
  boolean(name: string): boolean;
  /** Whether a declared setting has a value now, set or by default. */
  has(name: string): boolean;
  /** Declared names, sorted. */
  names(): string[];
}

function raw(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === '' ? undefined : value;
}

function parse(setting: ConfigDeclaration, text: string): ConfigValue {
  switch (setting.type) {
    case 'number':
      return Number(text);
    case 'boolean':
      return text === 'true';
    default:
      return text;
  }
}

export function createConfig(declared: readonly ConfigDeclaration[], env: Env): Config {
  const byName = new Map(declared.map((setting) => [setting.name, setting]));
  const setting = (name: string): ConfigDeclaration => {
    const found = byName.get(name);
    if (found === undefined) {
      throw new ConfigError(name, `setting ${name} is not declared in definePlugin({ config })`);
    }
    return found;
  };
  const get = (name: string): ConfigValue | undefined => {
    const declaration = setting(name);
    const text = raw(env, name);
    if (text === undefined) {
      return declaration.default;
    }
    const problem = configValueProblem(declaration, text);
    if (problem !== undefined) {
      throw new ConfigError(name, problem);
    }
    return parse(declaration, text);
  };
  const typed = <T extends ConfigValue>(name: string, kinds: readonly string[], what: string): T => {
    const declaration = setting(name);
    if (!kinds.includes(declaration.type)) {
      throw new ConfigError(name, `setting ${name} is ${declaration.type}, not ${what}`);
    }
    const value = get(name);
    if (value === undefined) {
      throw new ConfigError(name, `setting ${name} is not set and has no default`);
    }
    return value as T;
  };
  return {
    get,
    string: (name) => typed<string>(name, ['string', 'enum'], 'a string'),
    number: (name) => typed<number>(name, ['number'], 'a number'),
    boolean: (name) => typed<boolean>(name, ['boolean'], 'a boolean'),
    has: (name) => byName.has(name) && (raw(env, name) !== undefined || byName.get(name)?.default !== undefined),
    names: () => [...byName.keys()].sort(),
  };
}

/** Required settings with no value, sorted. */
export function missingConfig(declared: readonly ConfigDeclaration[], env: Env): string[] {
  return declared
    .filter((setting) => setting.required === true && raw(env, setting.name) === undefined)
    .map((setting) => setting.name)
    .sort();
}

/** Why each set value is not of its declared type, sorted by name. */
export function invalidConfig(declared: readonly ConfigDeclaration[], env: Env): string[] {
  return [...declared]
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((setting) => {
      const text = raw(env, setting.name);
      const problem = text === undefined ? undefined : configValueProblem(setting, text);
      return problem === undefined ? [] : [problem];
    });
}
