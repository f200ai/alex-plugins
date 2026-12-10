/** One problem in a plugin definition, named by the manifest field it concerns. */
export interface DefinitionProblem {
  field: string;
  message: string;
}

/** Thrown by definePlugin and defineTool. Lists every problem found, not only the first. */
export class PluginDefinitionError extends Error {
  readonly problems: readonly DefinitionProblem[];

  constructor(problems: readonly DefinitionProblem[]) {
    super(`invalid plugin definition: ${problems.map((p) => `${p.field}: ${p.message}`).join('; ')}`);
    this.name = 'PluginDefinitionError';
    this.problems = problems;
  }
}

export type CallerRejection =
  'missing' | 'malformed' | 'expired' | 'audience' | 'issuer' | 'signature' | 'claims' | 'jwks_unavailable';

/** Thrown when the caller token of a tool call is absent or does not verify. Never carries the token. */
export class CallerTokenError extends Error {
  readonly reason: CallerRejection;

  constructor(reason: CallerRejection, detail: string) {
    super(`caller token rejected (${reason}): ${detail}`);
    this.name = 'CallerTokenError';
    this.reason = reason;
  }
}

/** Thrown when a handler asks for a setting that is not declared, not set or not of its declared type. */
export class ConfigError extends Error {
  readonly setting: string;

  constructor(setting: string, message: string) {
    super(message);
    this.name = 'ConfigError';
    this.setting = setting;
  }
}

/** Thrown when a handler asks for a secret that is not declared or not set. Never carries a value. */
export class SecretError extends Error {
  readonly secret: string;

  constructor(secret: string, message: string) {
    super(message);
    this.name = 'SecretError';
    this.secret = secret;
  }
}
