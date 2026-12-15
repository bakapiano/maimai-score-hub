export type ProberUploadOptions = {
  beforeRequest?: () => Promise<void>;
};

export class ProberExportSupersededError extends Error {
  readonly reason: 'superseded' | 'claim_lost';

  constructor(
    message = 'provider configuration superseded during export',
    reason: 'superseded' | 'claim_lost' = 'superseded',
  ) {
    super(message);
    this.name = 'ProberExportSupersededError';
    this.reason = reason;
  }
}
