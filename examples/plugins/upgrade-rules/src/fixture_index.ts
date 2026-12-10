// The fixtures of ALEX_PLUGIN_FIXTURES=1: a fixed manifests index of one production cluster, served from
// memory for any index URL on an egress host. Deterministic, so fixtures/*.json always give the same verdicts.
import { parseIndex, type IndexSource } from './index_source.ts';

export const FIXTURE_INDEX = {
  cluster: 'prod-eu-1',
  generated_at: '2026-11-30T06:00:00Z',
  manifests: [
    { apiVersion: 'apps/v1', kind: 'Deployment', name: 'checkout-api', namespace: 'payments' },
    { apiVersion: 'v1', kind: 'Service', name: 'checkout-api', namespace: 'payments' },
    { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', name: 'checkout', namespace: 'payments' },
    { apiVersion: 'batch/v1beta1', kind: 'CronJob', name: 'ledger-reconcile', namespace: 'payments' },
    { apiVersion: 'policy/v1beta1', kind: 'PodDisruptionBudget', name: 'checkout-api', namespace: 'payments' },
    { apiVersion: 'autoscaling/v2beta2', kind: 'HorizontalPodAutoscaler', name: 'checkout-api', namespace: 'payments' },
    { apiVersion: 'flowcontrol.apiserver.k8s.io/v1beta3', kind: 'FlowSchema', name: 'platform-batch-jobs' },
    { apiVersion: 'cert-manager.io/v1', kind: 'Certificate', name: 'checkout-tls', namespace: 'payments' },
    { apiVersion: 'argoproj.io/v1alpha1', kind: 'Application', name: 'payments', namespace: 'argocd' },
    { apiVersion: 'monitoring.coreos.com/v1', kind: 'ServiceMonitor', name: 'checkout-api', namespace: 'payments' },
  ],
  charts: [
    { chart: 'ingress-nginx', version: '4.7.1', release: 'ingress-nginx', namespace: 'ingress-nginx' },
    { chart: 'cert-manager', version: 'v1.14.4', release: 'cert-manager', namespace: 'cert-manager' },
    { chart: 'argo-cd', version: '6.7.3', release: 'argocd', namespace: 'argocd' },
    { chart: 'cluster-autoscaler', version: '9.29.3', release: 'cluster-autoscaler', namespace: 'kube-system' },
    { chart: 'metrics-server', version: '3.12.1', release: 'metrics-server', namespace: 'kube-system' },
  ],
};

export function createFixtureIndexSource(): IndexSource {
  return {
    fetch: async () => parseIndex(structuredClone(FIXTURE_INDEX), 'fixture', 'fixture'),
  };
}
