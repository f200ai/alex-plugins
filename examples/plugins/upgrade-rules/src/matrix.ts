// The chart compatibility matrix: which Kubernetes minors a chart version supports.
import { readFileSync } from 'node:fs';

import { compareMinor, minorString, parseMinor, type Minor, type Verdict } from './rules.ts';

export interface MatrixEntry {
  chart: string;
  /** An exact chart version, or a series such as `4.7.x`. */
  version: string;
  app_version?: string;
  min_k8s: string;
  max_k8s: string;
  /** Group/versions of the custom resources the chart serves, such as `cert-manager.io/v1`. */
  apis?: string[];
}

export interface Matrix {
  as_of: string;
  note?: string;
  charts: MatrixEntry[];
}

export const DEFAULT_MATRIX_FILE = 'src/matrix.json';

export function loadDefaultMatrix(): Matrix {
  return JSON.parse(readFileSync(new URL('./matrix.json', import.meta.url), 'utf8')) as Matrix;
}

const bare = (version: string) => version.trim().replace(/^v/, '');

function matches(entry: string, version: string): boolean {
  const want = bare(version);
  const have = bare(entry);
  if (!have.endsWith('.x')) {
    return have === want;
  }
  const prefix = have.slice(0, -1);
  return want.startsWith(prefix) || want === have.slice(0, -2);
}

/** Numeric order of dotted versions; `x` sorts as 0. */
function compareVersions(a: string, b: string): number {
  const pa = bare(a).split('.');
  const pb = bare(b).split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (Number.parseInt(pa[i] ?? '0', 10) || 0) - (Number.parseInt(pb[i] ?? '0', 10) || 0);
    if (d !== 0) {
      return d;
    }
  }
  return 0;
}

export function findEntry(matrix: Matrix, chart: string, version: string): MatrixEntry | undefined {
  const entries = matrix.charts.filter((e) => e.chart === chart);
  return entries.find((e) => bare(e.version) === bare(version)) ?? entries.find((e) => matches(e.version, version));
}

export interface ChartVerdict {
  verdict: Verdict;
  reason: string;
  supported?: { min_k8s: string; max_k8s: string };
  /** The lowest version in the matrix that supports the target, when this one does not. */
  suggested_version?: string;
  apis: string[];
}

export function chartVerdict(matrix: Matrix, chart: string, version: string, target: Minor): ChartVerdict {
  const t = minorString(target);
  const known = matrix.charts.filter((e) => e.chart === chart);
  if (known.length === 0) {
    return { verdict: 'unknown', reason: `chart ${chart} is not in the compatibility matrix`, apis: [] };
  }
  const supporting = known
    .filter((e) => {
      const lo = parseMinor(e.min_k8s);
      const hi = parseMinor(e.max_k8s);
      return lo !== undefined && hi !== undefined && compareMinor(target, lo) >= 0 && compareMinor(target, hi) <= 0;
    })
    .sort((a, b) => compareVersions(a.version, b.version));
  const suggestion = supporting[0] === undefined ? {} : { suggested_version: supporting[0].version };
  const entry = findEntry(matrix, chart, version);
  if (entry === undefined) {
    return {
      verdict: 'unknown',
      reason: `chart ${chart} version ${version} is not in the compatibility matrix`,
      ...suggestion,
      apis: [],
    };
  }
  const lo = parseMinor(entry.min_k8s);
  const hi = parseMinor(entry.max_k8s);
  const apis = [...(entry.apis ?? [])].sort();
  if (lo === undefined || hi === undefined) {
    return { verdict: 'unknown', reason: `the matrix entry of ${chart} ${entry.version} has no usable range`, apis };
  }
  const supported = { min_k8s: minorString(lo), max_k8s: minorString(hi) };
  if (compareMinor(target, lo) >= 0 && compareMinor(target, hi) <= 0) {
    return {
      verdict: 'pass',
      reason: `${chart} ${version} supports ${supported.min_k8s} to ${supported.max_k8s}`,
      supported,
      apis,
    };
  }
  const next =
    supporting[0] === undefined
      ? `no ${chart} version in the matrix supports ${t}`
      : `the lowest ${chart} version in the matrix that does is ${supporting[0].version}`;
  return {
    verdict: 'fail',
    reason: `${chart} ${version} supports ${supported.min_k8s} to ${supported.max_k8s}, not ${t}; ${next}`,
    supported,
    ...suggestion,
    apis,
  };
}
