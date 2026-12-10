// The Kubernetes API table: which built-in group/versions a target minor still serves. Sources: the
// Kubernetes deprecated API migration guide (kubernetes.io/docs/reference/using-api/deprecation-guide) and
// the release notes of 1.16 to 1.32. Pure data and pure functions: no I/O.

/** A minor version, as [major, minor]. */
export type Minor = readonly [number, number];

/** The targets this table answers for. Outside it every API check is unknown, never pass. */
export const COVERAGE = { from: '1.16', to: '1.32' } as const;

export interface RemovedApi {
  apiVersion: string;
  /** `*` is every kind of that group/version. */
  kind: string;
  /** First minor that serves it, when that is inside the coverage. */
  since?: string;
  deprecatedIn: string;
  removedIn: string;
  /** null: removed with no replacement (PodSecurityPolicy). */
  replacement: string | null;
}

const r = (
  apiVersion: string,
  kinds: string[],
  deprecatedIn: string,
  removedIn: string,
  replacement: string | null,
  since?: string,
): RemovedApi[] =>
  kinds.map((kind) => ({
    apiVersion,
    kind,
    deprecatedIn,
    removedIn,
    replacement,
    ...(since === undefined ? {} : { since }),
  }));

export const REMOVED_APIS: readonly RemovedApi[] = [
  // 1.16
  ...r('extensions/v1beta1', ['Deployment', 'DaemonSet', 'ReplicaSet'], '1.9', '1.16', 'apps/v1'),
  ...r('extensions/v1beta1', ['NetworkPolicy'], '1.9', '1.16', 'networking.k8s.io/v1'),
  ...r('extensions/v1beta1', ['PodSecurityPolicy'], '1.11', '1.16', 'policy/v1beta1'),
  ...r('apps/v1beta1', ['*'], '1.9', '1.16', 'apps/v1'),
  ...r('apps/v1beta2', ['*'], '1.9', '1.16', 'apps/v1'),
  // 1.22
  ...r(
    'admissionregistration.k8s.io/v1beta1',
    ['MutatingWebhookConfiguration', 'ValidatingWebhookConfiguration'],
    '1.16',
    '1.22',
    'admissionregistration.k8s.io/v1',
  ),
  ...r('apiextensions.k8s.io/v1beta1', ['CustomResourceDefinition'], '1.16', '1.22', 'apiextensions.k8s.io/v1'),
  ...r('apiregistration.k8s.io/v1beta1', ['APIService'], '1.19', '1.22', 'apiregistration.k8s.io/v1'),
  ...r('authentication.k8s.io/v1beta1', ['TokenReview'], '1.19', '1.22', 'authentication.k8s.io/v1'),
  ...r(
    'authorization.k8s.io/v1beta1',
    ['SubjectAccessReview', 'LocalSubjectAccessReview', 'SelfSubjectAccessReview'],
    '1.19',
    '1.22',
    'authorization.k8s.io/v1',
  ),
  ...r('certificates.k8s.io/v1beta1', ['CertificateSigningRequest'], '1.19', '1.22', 'certificates.k8s.io/v1'),
  ...r('coordination.k8s.io/v1beta1', ['Lease'], '1.19', '1.22', 'coordination.k8s.io/v1'),
  ...r('extensions/v1beta1', ['Ingress'], '1.14', '1.22', 'networking.k8s.io/v1'),
  ...r('networking.k8s.io/v1beta1', ['Ingress', 'IngressClass'], '1.19', '1.22', 'networking.k8s.io/v1'),
  ...r(
    'rbac.authorization.k8s.io/v1beta1',
    ['ClusterRole', 'ClusterRoleBinding', 'Role', 'RoleBinding'],
    '1.17',
    '1.22',
    'rbac.authorization.k8s.io/v1',
  ),
  ...r('scheduling.k8s.io/v1beta1', ['PriorityClass'], '1.14', '1.22', 'scheduling.k8s.io/v1'),
  ...r(
    'storage.k8s.io/v1beta1',
    ['CSIDriver', 'CSINode', 'StorageClass', 'VolumeAttachment'],
    '1.19',
    '1.22',
    'storage.k8s.io/v1',
  ),
  // 1.25
  ...r('batch/v1beta1', ['CronJob'], '1.21', '1.25', 'batch/v1'),
  ...r('discovery.k8s.io/v1beta1', ['EndpointSlice'], '1.21', '1.25', 'discovery.k8s.io/v1', '1.17'),
  ...r('events.k8s.io/v1beta1', ['Event'], '1.19', '1.25', 'events.k8s.io/v1'),
  ...r('autoscaling/v2beta1', ['HorizontalPodAutoscaler'], '1.22', '1.25', 'autoscaling/v2'),
  ...r('policy/v1beta1', ['PodDisruptionBudget'], '1.21', '1.25', 'policy/v1'),
  ...r('policy/v1beta1', ['PodSecurityPolicy'], '1.21', '1.25', null),
  ...r('node.k8s.io/v1beta1', ['RuntimeClass'], '1.20', '1.25', 'node.k8s.io/v1'),
  // 1.26
  ...r(
    'flowcontrol.apiserver.k8s.io/v1beta1',
    ['FlowSchema', 'PriorityLevelConfiguration'],
    '1.23',
    '1.26',
    'flowcontrol.apiserver.k8s.io/v1',
    '1.20',
  ),
  ...r('autoscaling/v2beta2', ['HorizontalPodAutoscaler'], '1.23', '1.26', 'autoscaling/v2'),
  // 1.27
  ...r('storage.k8s.io/v1beta1', ['CSIStorageCapacity'], '1.24', '1.27', 'storage.k8s.io/v1', '1.21'),
  // 1.29
  ...r(
    'flowcontrol.apiserver.k8s.io/v1beta2',
    ['FlowSchema', 'PriorityLevelConfiguration'],
    '1.26',
    '1.29',
    'flowcontrol.apiserver.k8s.io/v1',
    '1.23',
  ),
  // 1.32
  ...r(
    'flowcontrol.apiserver.k8s.io/v1beta3',
    ['FlowSchema', 'PriorityLevelConfiguration'],
    '1.29',
    '1.32',
    'flowcontrol.apiserver.k8s.io/v1',
    '1.26',
  ),
];

export interface ServedApi {
  apiVersion: string;
  kind: string;
  /** First minor that serves it as GA, when that is inside the coverage. */
  since?: string;
}

const s = (apiVersion: string, since?: string, kinds: string[] = ['*']): ServedApi[] =>
  kinds.map((kind) => ({ apiVersion, kind, ...(since === undefined ? {} : { since }) }));

/** GA group/versions no release in the coverage removes. */
export const GA_APIS: readonly ServedApi[] = [
  ...s('v1'),
  ...s('apps/v1'),
  ...s('batch/v1', '1.21', ['CronJob']),
  ...s('batch/v1'),
  ...s('autoscaling/v1'),
  ...s('autoscaling/v2', '1.23'),
  ...s('policy/v1', '1.21'),
  ...s('networking.k8s.io/v1', '1.19', ['Ingress', 'IngressClass']),
  ...s('networking.k8s.io/v1'),
  ...s('rbac.authorization.k8s.io/v1'),
  ...s('storage.k8s.io/v1', '1.24', ['CSIStorageCapacity']),
  ...s('storage.k8s.io/v1'),
  ...s('apiextensions.k8s.io/v1'),
  ...s('admissionregistration.k8s.io/v1'),
  ...s('apiregistration.k8s.io/v1'),
  ...s('authentication.k8s.io/v1'),
  ...s('authorization.k8s.io/v1'),
  ...s('certificates.k8s.io/v1', '1.19'),
  ...s('coordination.k8s.io/v1'),
  ...s('scheduling.k8s.io/v1'),
  ...s('discovery.k8s.io/v1', '1.21'),
  ...s('events.k8s.io/v1', '1.19'),
  ...s('node.k8s.io/v1', '1.20'),
  ...s('flowcontrol.apiserver.k8s.io/v1', '1.29'),
];

/** Groups the API server serves itself. Any other group is a custom resource (a CRD or an aggregated API). */
export const BUILT_IN_GROUPS: ReadonlySet<string> = new Set([
  '',
  'admissionregistration.k8s.io',
  'apiextensions.k8s.io',
  'apiregistration.k8s.io',
  'apps',
  'authentication.k8s.io',
  'authorization.k8s.io',
  'autoscaling',
  'batch',
  'certificates.k8s.io',
  'coordination.k8s.io',
  'discovery.k8s.io',
  'events.k8s.io',
  'extensions',
  'flowcontrol.apiserver.k8s.io',
  'internal.apiserver.k8s.io',
  'networking.k8s.io',
  'node.k8s.io',
  'policy',
  'rbac.authorization.k8s.io',
  'resource.k8s.io',
  'scheduling.k8s.io',
  'storage.k8s.io',
  'storagemigration.k8s.io',
]);

/** "1.29", "v1.29", "v1.29.3", "1.29.3-eks-1234" -> [1, 29]; anything else -> undefined. */
export function parseMinor(version: string): Minor | undefined {
  const m = /^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+][0-9A-Za-z.-]*)?$/.exec(version.trim());
  if (m === null) {
    return undefined;
  }
  return [Number(m[1]), Number(m[2])];
}

export const minorString = (v: Minor) => `${v[0]}.${v[1]}`;

export function compareMinor(a: Minor, b: Minor): number {
  return a[0] - b[0] || a[1] - b[1];
}

const at = (version: string): Minor => {
  const parsed = parseMinor(version);
  if (parsed === undefined) {
    throw new Error(`bad version in the API table: ${version}`);
  }
  return parsed;
};

export function covered(target: Minor): boolean {
  return compareMinor(target, at(COVERAGE.from)) >= 0 && compareMinor(target, at(COVERAGE.to)) <= 0;
}

export const groupOf = (apiVersion: string) => (apiVersion.includes('/') ? (apiVersion.split('/')[0] ?? '') : '');

export type Verdict = 'pass' | 'fail' | 'unknown';

export interface ApiVerdict {
  verdict: Verdict;
  reason: string;
  /** Set when the group is not built in: the verdict comes from the chart that serves it. */
  custom?: true;
  replacement?: string | null;
  removed_in?: string;
  deprecated_in?: string;
}

function find<T extends { apiVersion: string; kind: string }>(list: readonly T[], apiVersion: string, kind: string) {
  return (
    list.find((e) => e.apiVersion === apiVersion && e.kind === kind) ??
    list.find((e) => e.apiVersion === apiVersion && e.kind === '*')
  );
}

/** The verdict of one built-in apiVersion and kind on a target minor. Custom groups are left to the caller. */
export function apiVerdict(apiVersion: string, kind: string, target: Minor): ApiVerdict {
  const t = minorString(target);
  if (!BUILT_IN_GROUPS.has(groupOf(apiVersion))) {
    return { verdict: 'unknown', custom: true, reason: `${apiVersion} is not a built-in group: a custom resource` };
  }
  if (!covered(target)) {
    return {
      verdict: 'unknown',
      reason: `the API table covers targets ${COVERAGE.from} to ${COVERAGE.to}; ${t} is outside it`,
    };
  }
  const removed = find(REMOVED_APIS, apiVersion, kind);
  if (removed !== undefined) {
    const facts = {
      replacement: removed.replacement,
      removed_in: removed.removedIn,
      deprecated_in: removed.deprecatedIn,
    };
    const use = removed.replacement === null ? 'it has no replacement' : `use ${removed.replacement}`;
    if (compareMinor(target, at(removed.removedIn)) >= 0) {
      return { verdict: 'fail', ...facts, reason: `${apiVersion} ${kind} is removed in ${removed.removedIn}: ${use}` };
    }
    if (removed.since !== undefined && compareMinor(target, at(removed.since)) < 0) {
      return { verdict: 'fail', ...facts, reason: `${apiVersion} ${kind} is not served before ${removed.since}` };
    }
    if (compareMinor(target, at(removed.deprecatedIn)) >= 0) {
      return {
        verdict: 'pass',
        ...facts,
        reason: `${apiVersion} ${kind} is served by ${t} but deprecated since ${removed.deprecatedIn} and removed in ${removed.removedIn}: ${use}`,
      };
    }
    return { verdict: 'pass', ...facts, reason: `${apiVersion} ${kind} is served by ${t}` };
  }
  const served = find(GA_APIS, apiVersion, kind);
  if (served !== undefined) {
    if (served.since !== undefined && compareMinor(target, at(served.since)) < 0) {
      return { verdict: 'fail', reason: `${apiVersion} ${kind} is not served before ${served.since}` };
    }
    return { verdict: 'pass', reason: `${apiVersion} is GA and served by ${t}` };
  }
  return {
    verdict: 'unknown',
    reason: `${apiVersion} ${kind} is a built-in group but not a version this table knows`,
  };
}
