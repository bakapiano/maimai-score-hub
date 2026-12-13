import type {
  SdgbFailureClass,
  SdgbJobRow,
  SdgbJobStage,
  SdgbJobStatus,
  SdgbJobType,
  SdgbSessionCleanupStatus,
  SdgbWorkerLane,
} from '../../common/pg/schema';

export type SdgbJobEntity = SdgbJobRow;

export type {
  SdgbFailureClass,
  SdgbJobRow,
  SdgbJobStage,
  SdgbJobStatus,
  SdgbJobType,
  SdgbSessionCleanupStatus,
  SdgbWorkerLane,
};
