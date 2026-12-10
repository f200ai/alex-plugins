import { describe, expect, it } from 'vitest';

import { chartVerdict, loadDefaultMatrix } from '../src/matrix.ts';
import { apiVerdict, parseMinor, type Minor } from '../src/rules.ts';

const v = (version: string): Minor => {
  const parsed = parseMinor(version);
  if (parsed === undefined) {
    throw new Error(version);
  }
  return parsed;
};
const verdictOf = (apiVersion: string, kind: string, target: string) => apiVerdict(apiVersion, kind, v(target)).verdict;

describe('parseMinor', () => {
  it('reads the forms a cluster reports', () => {
    expect(parseMinor('1.29')).toEqual([1, 29]);
    expect(parseMinor('v1.29.3')).toEqual([1, 29]);
    expect(parseMinor('1.30.4-eks-a737599')).toEqual([1, 30]);
    expect(parseMinor('latest')).toBeUndefined();
    expect(parseMinor('1')).toBeUndefined();
  });
});

describe('removed APIs', () => {
  it('1.22 removes the v1beta1 webhooks, CRDs, Ingress, RBAC and storage APIs', () => {
    for (const [apiVersion, kind] of [
      ['admissionregistration.k8s.io/v1beta1', 'ValidatingWebhookConfiguration'],
      ['apiextensions.k8s.io/v1beta1', 'CustomResourceDefinition'],
      ['apiregistration.k8s.io/v1beta1', 'APIService'],
      ['authentication.k8s.io/v1beta1', 'TokenReview'],
      ['authorization.k8s.io/v1beta1', 'SubjectAccessReview'],
      ['certificates.k8s.io/v1beta1', 'CertificateSigningRequest'],
      ['coordination.k8s.io/v1beta1', 'Lease'],
      ['extensions/v1beta1', 'Ingress'],
      ['networking.k8s.io/v1beta1', 'Ingress'],
      ['networking.k8s.io/v1beta1', 'IngressClass'],
      ['rbac.authorization.k8s.io/v1beta1', 'ClusterRoleBinding'],
      ['scheduling.k8s.io/v1beta1', 'PriorityClass'],
      ['storage.k8s.io/v1beta1', 'StorageClass'],
      ['storage.k8s.io/v1beta1', 'CSIDriver'],
    ] as const) {
      expect(verdictOf(apiVersion, kind, '1.21'), `${apiVersion} ${kind} on 1.21`).toBe('pass');
      expect(verdictOf(apiVersion, kind, '1.22'), `${apiVersion} ${kind} on 1.22`).toBe('fail');
    }
    expect(apiVerdict('extensions/v1beta1', 'Ingress', v('1.22'))).toMatchObject({
      replacement: 'networking.k8s.io/v1',
      removed_in: '1.22',
    });
  });

  it('1.25 removes CronJob, EndpointSlice, Event, PDB, PSP, RuntimeClass v1beta1 and HPA v2beta1', () => {
    for (const [apiVersion, kind] of [
      ['batch/v1beta1', 'CronJob'],
      ['discovery.k8s.io/v1beta1', 'EndpointSlice'],
      ['events.k8s.io/v1beta1', 'Event'],
      ['autoscaling/v2beta1', 'HorizontalPodAutoscaler'],
      ['policy/v1beta1', 'PodDisruptionBudget'],
      ['policy/v1beta1', 'PodSecurityPolicy'],
      ['node.k8s.io/v1beta1', 'RuntimeClass'],
    ] as const) {
      expect(verdictOf(apiVersion, kind, '1.24'), `${apiVersion} ${kind} on 1.24`).toBe('pass');
      expect(verdictOf(apiVersion, kind, '1.25'), `${apiVersion} ${kind} on 1.25`).toBe('fail');
    }
    expect(apiVerdict('policy/v1beta1', 'PodSecurityPolicy', v('1.25'))).toMatchObject({ replacement: null });
  });

  it('1.26 removes flowcontrol v1beta1 and HPA v2beta2', () => {
    expect(verdictOf('flowcontrol.apiserver.k8s.io/v1beta1', 'FlowSchema', '1.25')).toBe('pass');
    expect(verdictOf('flowcontrol.apiserver.k8s.io/v1beta1', 'FlowSchema', '1.26')).toBe('fail');
    expect(verdictOf('flowcontrol.apiserver.k8s.io/v1beta1', 'PriorityLevelConfiguration', '1.26')).toBe('fail');
    expect(verdictOf('autoscaling/v2beta2', 'HorizontalPodAutoscaler', '1.25')).toBe('pass');
    expect(verdictOf('autoscaling/v2beta2', 'HorizontalPodAutoscaler', '1.26')).toBe('fail');
  });

  it('1.27 removes CSIStorageCapacity v1beta1 only, not the rest of storage.k8s.io/v1beta1 twice', () => {
    expect(verdictOf('storage.k8s.io/v1beta1', 'CSIStorageCapacity', '1.26')).toBe('pass');
    expect(verdictOf('storage.k8s.io/v1beta1', 'CSIStorageCapacity', '1.27')).toBe('fail');
    expect(apiVerdict('storage.k8s.io/v1beta1', 'VolumeAttachment', v('1.27')).removed_in).toBe('1.22');
  });

  it('1.29 removes flowcontrol v1beta2', () => {
    expect(verdictOf('flowcontrol.apiserver.k8s.io/v1beta2', 'FlowSchema', '1.28')).toBe('pass');
    expect(verdictOf('flowcontrol.apiserver.k8s.io/v1beta2', 'FlowSchema', '1.29')).toBe('fail');
    expect(verdictOf('flowcontrol.apiserver.k8s.io/v1beta2', 'PriorityLevelConfiguration', '1.29')).toBe('fail');
  });

  it('1.32 removes flowcontrol v1beta3, which 1.29 to 1.31 serve as deprecated', () => {
    const deprecated = apiVerdict('flowcontrol.apiserver.k8s.io/v1beta3', 'FlowSchema', v('1.31'));
    expect(deprecated.verdict).toBe('pass');
    expect(deprecated.reason).toContain('deprecated since 1.29 and removed in 1.32');
    expect(verdictOf('flowcontrol.apiserver.k8s.io/v1beta3', 'FlowSchema', '1.32')).toBe('fail');
    expect(verdictOf('flowcontrol.apiserver.k8s.io/v1', 'FlowSchema', '1.32')).toBe('pass');
  });

  it('1.16 removes the old apps and extensions workload APIs', () => {
    expect(verdictOf('extensions/v1beta1', 'Deployment', '1.16')).toBe('fail');
    expect(verdictOf('apps/v1beta2', 'StatefulSet', '1.16')).toBe('fail');
    expect(verdictOf('extensions/v1beta1', 'Ingress', '1.16')).toBe('pass');
  });
});

describe('served and unknown APIs', () => {
  it('fails an API the target does not serve yet', () => {
    expect(verdictOf('autoscaling/v2', 'HorizontalPodAutoscaler', '1.22')).toBe('fail');
    expect(verdictOf('autoscaling/v2', 'HorizontalPodAutoscaler', '1.23')).toBe('pass');
    expect(verdictOf('batch/v1', 'CronJob', '1.20')).toBe('fail');
    expect(verdictOf('batch/v1', 'Job', '1.20')).toBe('pass');
    expect(verdictOf('flowcontrol.apiserver.k8s.io/v1beta3', 'FlowSchema', '1.25')).toBe('fail');
  });

  it('is unknown, never pass, for a target outside the table', () => {
    expect(apiVerdict('apps/v1', 'Deployment', v('1.33'))).toMatchObject({
      verdict: 'unknown',
      reason: 'the API table covers targets 1.16 to 1.32; 1.33 is outside it',
    });
    expect(verdictOf('apps/v1', 'Deployment', '1.15')).toBe('unknown');
  });

  it('is unknown for a built-in group version the table does not know', () => {
    expect(verdictOf('networking.k8s.io/v1alpha1', 'ServiceCIDR', '1.30')).toBe('unknown');
    expect(verdictOf('resource.k8s.io/v1beta1', 'ResourceClaim', '1.32')).toBe('unknown');
  });

  it('leaves a custom group to the chart that serves it', () => {
    expect(apiVerdict('cert-manager.io/v1', 'Certificate', v('1.29'))).toMatchObject({
      verdict: 'unknown',
      custom: true,
    });
    expect(apiVerdict('gateway.networking.k8s.io/v1', 'HTTPRoute', v('1.29'))).toMatchObject({ custom: true });
  });
});

describe('chart matrix', () => {
  const matrix = loadDefaultMatrix();

  it('matches a version to its series, with or without a v', () => {
    expect(chartVerdict(matrix, 'cert-manager', 'v1.14.4', v('1.29')).verdict).toBe('pass');
    expect(chartVerdict(matrix, 'cert-manager', '1.14.4', v('1.30')).verdict).toBe('fail');
  });

  it('fails an incompatible chart and suggests the lowest version that supports the target', () => {
    expect(chartVerdict(matrix, 'ingress-nginx', '4.7.1', v('1.29'))).toMatchObject({
      verdict: 'fail',
      supported: { min_k8s: '1.24', max_k8s: '1.27' },
      suggested_version: '4.10.x',
    });
    expect(chartVerdict(matrix, 'cluster-autoscaler', '9.29.3', v('1.28'))).toMatchObject({
      verdict: 'fail',
      suggested_version: '9.34.x',
    });
  });

  it('is unknown for a chart or a version the matrix does not have', () => {
    expect(chartVerdict(matrix, 'my-app', '1.0.0', v('1.29'))).toMatchObject({
      verdict: 'unknown',
      reason: 'chart my-app is not in the compatibility matrix',
    });
    expect(chartVerdict(matrix, 'cert-manager', '1.9.1', v('1.29'))).toMatchObject({
      verdict: 'unknown',
      suggested_version: '1.12.x',
    });
  });

  it('keeps every matrix entry readable and sorted by chart', () => {
    const names = matrix.charts.map((e) => e.chart);
    expect(names).toEqual([...names].sort());
    for (const entry of matrix.charts) {
      expect(parseMinor(entry.min_k8s), entry.version).toBeDefined();
      expect(parseMinor(entry.max_k8s), entry.version).toBeDefined();
    }
  });
});
