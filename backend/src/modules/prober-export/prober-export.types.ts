import type {
  ProberExportProvider,
  ProberExportProviderResult,
  ProberExportProviderStatus,
  ProberExportResult,
  ProberExportStatus,
  ProberExportTrigger,
  ProberExportProviders,
  ProviderExportState,
} from '../../common/pg/schema';

export type {
  ProberExportProvider,
  ProberExportProviderResult,
  ProberExportProviderStatus,
  ProberExportResult,
  ProberExportStatus,
  ProberExportTrigger,
  ProberExportProviders,
  ProviderExportState,
};

export function providerDefault(): ProviderExportState {
  return {
    enabled: false,
    configRevision: 0,
    lastSuccessVersion: null,
    lastAttemptVersion: null,
    status: 'idle',
    failureCount: 0,
    nextAttemptAt: null,
    error: null,
    result: null,
    updatedAt: null,
  };
}
