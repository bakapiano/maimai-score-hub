import { ServiceUnavailableException } from '@nestjs/common';
import type {
  UpstreamChannel,
  UpstreamCircuitState,
} from '@maimai-score-hub/shared';

export function buildUpstreamMaintenanceMessage(
  channel: UpstreamChannel,
): string {
  if (channel === 'dxnet') {
    return '华立舞萌 DX NET 维护中（通常每日 04:00-07:00），请维护结束后再试';
  }
  return '华立舞萌机台服务暂时不可用或维护中，请稍后再试';
}

export class UpstreamMaintenanceException extends ServiceUnavailableException {
  readonly channel: UpstreamChannel;
  readonly circuitState: UpstreamCircuitState;
  readonly retryAfterSec: number;

  constructor(params: {
    channel: UpstreamChannel;
    state: UpstreamCircuitState;
    retryAfterSec: number;
    reason?: string | null;
    message?: string;
  }) {
    const message =
      params.message ?? buildUpstreamMaintenanceMessage(params.channel);
    super({
      code: 'UPSTREAM_MAINTENANCE',
      channel: params.channel,
      state: params.state,
      retryAfterSec: params.retryAfterSec,
      reason: params.reason ?? null,
      message,
    });
    this.channel = params.channel;
    this.circuitState = params.state;
    this.retryAfterSec = params.retryAfterSec;
  }
}
