// The pure parts of the Jenkins client. Its HTTP side is tested end to end in e2e.test.ts.
import { ToolRefusal } from '@f200/alex-plugin';
import { describe, expect, it } from 'vitest';

import {
  artifactsOf,
  branchSegment,
  causesOf,
  jenkinsUrl,
  jobFullName,
  jobPath,
  lastLines,
  MAX_LOG_BYTES,
  parametersOf,
  pendingInputsOf,
  queueItemJob,
  stateOf,
  tailOf,
} from '../src/jenkins.ts';

function refusalOf(run: () => unknown): ToolRefusal {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ToolRefusal);
    return error as ToolRefusal;
  }
  throw new Error('expected a refusal');
}

describe('jobPath', () => {
  it('turns folders into job segments', () => {
    expect(jobPath('terraform-apply')).toBe('/job/terraform-apply');
    expect(jobPath('infra/terraform-apply')).toBe('/job/infra/job/terraform-apply');
  });

  it('escapes what would change the path', () => {
    expect(jobPath('infra/apply prod?x=1#y')).toBe('/job/infra/job/apply%20prod%3Fx%3D1%23y');
  });

  it('refuses empty and dot segments', () => {
    for (const job of ['', '/apply', 'infra//apply', 'infra/', '../script', 'infra/./apply']) {
      expect(refusalOf(() => jobPath(job)).reason, job).toBe('invalid_request');
    }
  });
});

describe('queueItemJob', () => {
  it('reads folder/job from the task URL, behind a context path', () => {
    const item = (url: unknown) => ({ task: { name: 'x', url } });
    expect(queueItemJob(item('https://ci.example/job/infra/job/apply%20prod/'))).toBe('infra/apply prod');
    expect(queueItemJob(item('https://ci.example/jenkins/job/apply/'))).toBe('apply');
  });

  it('names no job when the item does not say', () => {
    expect(queueItemJob({})).toBeUndefined();
    expect(queueItemJob({ task: { url: 'not a url' } })).toBeUndefined();
    expect(queueItemJob({ task: { url: 'https://ci.example/view/all/' } })).toBeUndefined();
    expect(queueItemJob({ task: { url: 'https://ci.example/job/%E0%A4%A/' } })).toBeUndefined();
  });

  it('reads the branch job of a multibranch project as the full name the plugin builds', () => {
    const url = 'https://ci.example/job/platform/job/network/job/feature%252Fx/';
    expect(queueItemJob({ task: { url } })).toBe(jobFullName('platform/network', 'feature/x'));
  });
});

describe('branchSegment and jobFullName', () => {
  it('encodes a slash and a percent sign the way Jenkins names branch jobs', () => {
    expect(branchSegment('main')).toBe('main');
    expect(branchSegment('feature/x')).toBe('feature%2Fx');
    expect(branchSegment('fix/100%')).toBe('fix%2F100%25');
  });

  it('makes the branch one job segment, which is encoded again in the URL', () => {
    expect(jobFullName('platform/network')).toBe('platform/network');
    expect(jobFullName('platform/network', 'feature/x')).toBe('platform/network/feature%2Fx');
    expect(jobPath(jobFullName('platform/network', 'feature/x'))).toBe('/job/platform/job/network/job/feature%252Fx');
  });

  it('refuses a branch that is no name', () => {
    for (const branch of ['', '.', '..']) {
      expect(refusalOf(() => jobFullName('platform/network', branch)).reason, branch).toBe('invalid_request');
    }
  });
});

describe('build JSON readers', () => {
  const build = {
    actions: [
      {},
      {
        _class: 'hudson.model.ParametersAction',
        parameters: [
          { name: 'TF_WORKSPACE', value: 'prod' },
          { name: 'DRY_RUN', value: false },
          { name: 'PLAN', value: { file: 'x' } },
          { value: 'nameless' },
        ],
      },
      { causes: [{ shortDescription: 'Started by user ana' }, { shortDescription: 'Started by timer' }, {}] },
      { causes: [{ shortDescription: 'Started by user ana' }] },
    ],
    artifacts: [
      { fileName: 'tfplan.json', relativePath: 'out/tfplan.json' },
      { fileName: 'tfplan', relativePath: 'out/tfplan' },
      { fileName: 'broken' },
    ],
  };

  it('reads scalar parameters and leaves the rest out', () => {
    expect(parametersOf(build)).toEqual({ TF_WORKSPACE: 'prod', DRY_RUN: 'false' });
    expect(parametersOf({})).toEqual({});
  });

  it('reads causes once each, sorted', () => {
    expect(causesOf(build)).toEqual(['Started by timer', 'Started by user ana']);
  });

  it('reads artifacts sorted by relative path', () => {
    expect(artifactsOf(build)).toEqual([
      { file_name: 'tfplan', relative_path: 'out/tfplan' },
      { file_name: 'tfplan.json', relative_path: 'out/tfplan.json' },
    ]);
  });

  it('reads pending inputs sorted by id, and whether they ask for values', () => {
    expect(
      pendingInputsOf([
        { id: 'Zeta', message: 'Second', proceedText: 'Go', inputs: [{ name: 'REGION' }] },
        { id: 'ApplyGate', message: 'Apply?', proceedText: 'Apply', inputs: [] },
        { message: 'no id' },
      ]),
    ).toEqual([
      { id: 'ApplyGate', message: 'Apply?', proceed_text: 'Apply', has_parameters: false },
      { id: 'Zeta', message: 'Second', proceed_text: 'Go', has_parameters: true },
    ]);
    expect(pendingInputsOf({ not: 'a list' })).toEqual([]);
  });
});

describe('stateOf', () => {
  it('maps every Jenkins result', () => {
    expect(stateOf({ building: false, result: 'SUCCESS' })).toBe('succeeded');
    expect(stateOf({ building: false, result: 'FAILURE' })).toBe('failed');
    expect(stateOf({ building: false, result: 'UNSTABLE' })).toBe('unstable');
    expect(stateOf({ building: false, result: 'ABORTED' })).toBe('aborted');
    expect(stateOf({ building: false, result: 'NOT_BUILT' })).toBe('not_built');
  });

  it('reads a build in progress as running, whatever the result says', () => {
    expect(stateOf({ building: true, result: null })).toBe('running');
    expect(stateOf({ building: true, result: 'SUCCESS' })).toBe('running');
  });

  it('names what it does not recognise as unknown', () => {
    expect(stateOf({ building: false, result: null })).toBe('unknown');
    expect(stateOf({ building: false, result: 'PAUSED' })).toBe('unknown');
    expect(stateOf({})).toBe('unknown');
  });
});

describe('lastLines', () => {
  it('returns the whole text when it is short', () => {
    expect(lastLines('a\nb\n', 5)).toEqual({ text: 'a\nb', lines: 2, dropped: false });
  });

  it('keeps the end and says that lines were dropped', () => {
    expect(lastLines('a\r\nb\r\nc\r\n', 2)).toEqual({ text: 'b\nc', lines: 2, dropped: true });
  });

  it('returns nothing for an empty log', () => {
    expect(lastLines('', 5)).toEqual({ text: '', lines: 0, dropped: false });
  });
});

describe('tailOf', () => {
  it('returns a short log whole', () => {
    expect(tailOf('a\nb\n', 10)).toEqual({ text: 'a\nb', lines: 2, truncated: false, total_bytes: 4 });
  });

  it('keeps at most MAX_LOG_BYTES from the end, starting at a whole line', () => {
    const line = `${'x'.repeat(99)}\n`;
    const log = `${line.repeat(5000)}Finished: FAILURE\n`;

    const tail = tailOf(log, 5000);

    expect(tail.total_bytes).toBe(log.length);
    expect(tail.truncated).toBe(true);
    expect(Buffer.byteLength(tail.text)).toBeLessThanOrEqual(MAX_LOG_BYTES);
    expect(tail.text.endsWith('Finished: FAILURE')).toBe(true);
    expect(tail.text.split('\n')[0]).toBe('x'.repeat(99));
  });

  it('counts bytes, not characters', () => {
    expect(tailOf('ü\n', 1).total_bytes).toBe(3);
  });
});

describe('jenkinsUrl', () => {
  it('keeps the context path and the port', () => {
    expect(jenkinsUrl('https://ci.example.com:8443/jenkins/').host).toBe('ci.example.com:8443');
  });

  it('refuses what is not a URL, and credentials inside the URL', () => {
    expect(refusalOf(() => jenkinsUrl('jenkins.example.com')).reason).toBe('not_ready');
    const inside = refusalOf(() => jenkinsUrl('https://u:p@jenkins.example.com'));
    expect(inside.reason).toBe('not_ready');
    expect(inside.message).toContain('must not hold credentials');
  });
});
