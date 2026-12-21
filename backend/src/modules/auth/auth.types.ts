import type {
  AuthSessionRow,
  CabinetIdentityPurpose,
  CabinetRatingSource,
  PasskeyCredentialRow,
  PasskeyDeviceType,
  QrLoginAttemptRow,
  QrLoginStatus,
} from '../../common/pg/schema';

export type {
  AuthSessionRow,
  CabinetIdentityPurpose,
  CabinetRatingSource,
  PasskeyCredentialRow,
  PasskeyDeviceType,
  QrLoginAttemptRow,
  QrLoginStatus,
};

export type QrLoginAttemptEntity = QrLoginAttemptRow;
