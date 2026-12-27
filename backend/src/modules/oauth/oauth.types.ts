export const OAUTH_SCOPES = ['scores:read', 'profile:read'] as const;

export type OAuthScope = (typeof OAUTH_SCOPES)[number];

export interface OAuthScopeDescriptor {
  id: OAuthScope;
  label: string;
  description: string;
}

export const OAUTH_SCOPE_DESCRIPTORS: Readonly<
  Record<OAuthScope, OAuthScopeDescriptor>
> = {
  'scores:read': {
    id: 'scores:read',
    label: '读取舞萌 DX 成绩与 B50',
    description: '读取你的 Best 35 与 Best 15 成绩、评级、DX 分数与曲目信息',
  },
  'profile:read': {
    id: 'profile:read',
    label: '读取个人资料',
    description: '读取你的用户名、游戏昵称、好友码与 DX Rating',
  },
};

export interface OAuthClientDefinition {
  clientId: string;
  name: string;
  description: string;
  homepageUrl?: string;
  publicClient: true;
  allowedScopes: readonly OAuthScope[];
  redirectUris: readonly string[];
  allowLoopbackRedirect: boolean;
}

export interface OAuthPublicClientInfo {
  clientId: string;
  name: string;
  description: string;
  homepageUrl?: string;
  redirectUri: string;
  scopes: OAuthScopeDescriptor[];
}

export interface OAuthAuthorizationCodeRecord {
  userId: string;
  friendCode: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  scopes: OAuthScope[];
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  createdAt: string;
}

export interface OAuthAccessTokenRecord {
  userId: string;
  friendCode: string;
  clientId: string;
  scope: string;
  scopes: OAuthScope[];
  issuedAt: string;
  expiresAt: string;
}

export interface OAuthAuthorizeInput {
  client_id: string;
  redirect_uri: string;
  response_type: string;
  scope?: string;
  code_challenge: string;
  code_challenge_method: string;
  state?: string;
}

export interface OAuthAuthorizeResult {
  code: string;
  state: string | null;
  redirectUrl: string;
}

export interface OAuthTokenRequestInput {
  grant_type: string;
  code: string;
  redirect_uri: string;
  client_id: string;
  code_verifier: string;
}

export interface OAuthTokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: string;
}

export interface OAuthUserInfoResponse {
  sub: string;
  username: string | null;
  displayName: string;
  friendCode: string;
  rating: number;
}

export interface OAuthB50Entry {
  musicId: string;
  chartIndex: number;
  type: string;
  title: string;
  artist: string;
  bpm: number | string | null;
  version: string;
  level: string;
  ds: number | null;
  charter: string;
  score: string | null;
  achievement: number | null;
  dxScore: number | null;
  dxMax: number | null;
  dxStars: number | null;
  rating: number;
  fc: string | null;
  fs: string | null;
  rank: string | null;
  rankLabel: string | null;
}

export type OAuthSyncStatus = 'syncing' | 'idle' | 'never_synced';

export interface OAuthSyncStatusResponse {
  hasScores: boolean;
  syncStatus: OAuthSyncStatus;
}

export interface OAuthB50Response {
  generatedAt: string;
  syncStatus?: OAuthSyncStatus;
  user: {
    sub: string;
    username: string | null;
    displayName: string;
    friendCode: string;
    title: string | null;
    avatarUrl: string | null;
    rating: number;
    b35Sum: number;
    b15Sum: number;
  };
  b35: OAuthB50Entry[];
  b15: OAuthB50Entry[];
}
