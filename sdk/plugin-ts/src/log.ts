export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export type LogFields = Record<string, unknown>;

/** Writes one JSON object per line. Fields bound at creation (plugin, tool, call_id) are on every line. */
export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger with more bound fields. */
  with(fields: LogFields): Logger;
}

export type LogSink = (line: string) => void;

const RESERVED = new Set(['ts', 'level', 'msg']);

function serializable(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  return value;
}

export function createLogger(sink: LogSink, bound: LogFields = {}, now: () => Date = () => new Date()): Logger {
  const write = (level: LogLevel, msg: string, fields: LogFields = {}) => {
    const record: LogFields = { ts: now().toISOString(), level, msg };
    for (const [key, value] of Object.entries({ ...fields, ...bound })) {
      if (!RESERVED.has(key) && value !== undefined) {
        record[key] = serializable(value);
      }
    }
    sink(JSON.stringify(record));
  };
  return {
    debug: (msg, fields) => write('debug', msg, fields),
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
    with: (fields) => createLogger(sink, { ...fields, ...bound }, now),
  };
}

export const stdoutSink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};
