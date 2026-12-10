import { describe, expect, it } from 'vitest';

import { createLogger } from '../src/index.ts';
import { captureLogs } from './helpers.ts';

const at = () => new Date('2026-11-27T10:00:00.000Z');

describe('createLogger', () => {
  it('writes one JSON object per line with ts, level, msg and the bound fields', () => {
    const logs = captureLogs();

    createLogger(logs.sink, { plugin: 'acme-erp', call_id: 'call-1' }, at).info('tool call', { outcome: 'ok' });

    expect(logs.lines).toHaveLength(1);
    expect(logs.lines[0]).not.toContain('\n');
    expect(logs.records()[0]).toEqual({
      ts: '2026-11-27T10:00:00.000Z',
      level: 'info',
      msg: 'tool call',
      outcome: 'ok',
      plugin: 'acme-erp',
      call_id: 'call-1',
    });
  });

  it('keeps bound fields over fields of a single line, so a handler cannot change call_id', () => {
    const logs = captureLogs();

    createLogger(logs.sink, { call_id: 'call-1' }, at).with({ call_id: 'forged' }).warn('x', { call_id: 'forged' });

    expect(logs.records()[0]?.['call_id']).toBe('call-1');
  });

  it('does not let a field replace ts, level or msg', () => {
    const logs = captureLogs();

    createLogger(logs.sink, {}, at).error('real', { msg: 'fake', level: 'debug', ts: 'never' });

    expect(logs.records()[0]).toEqual({ ts: '2026-11-27T10:00:00.000Z', level: 'error', msg: 'real' });
  });

  it('writes an error as its name and message, without the stack', () => {
    const logs = captureLogs();

    createLogger(logs.sink, {}, at).error('tool call', { error: new TypeError('boom') });

    expect(logs.records()[0]?.['error']).toEqual({ name: 'TypeError', message: 'boom' });
  });

  it('drops undefined fields and writes every level', () => {
    const logs = captureLogs();
    const log = createLogger(logs.sink, {}, at);

    log.debug('a', { approval_id: undefined });
    log.info('b');
    log.warn('c');
    log.error('d');

    expect(logs.records().map((r) => r['level'])).toEqual(['debug', 'info', 'warn', 'error']);
    expect('approval_id' in (logs.records()[0] ?? {})).toBe(false);
  });
});
