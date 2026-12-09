import type { PrincipalAuthoritySnapshot } from '../../common/principal-context/principal-context.types';

export type AuthenticationMode = 'local' | 'entra_ad';

export type PasswordAuthenticationCredentials = {
  readonly kind: 'password';
  readonly email: string;
  readonly password: string;
  /** Paket 5.4.0-c: request a long-lived session (ignored for SUPER_ADMIN). */
  readonly rememberMe?: boolean;
};

export type EntraIdTokenAuthenticationCredentials = {
  readonly kind: 'entra_id_token';
  readonly idToken: string;
};

export type AuthenticationCredentials =
  | PasswordAuthenticationCredentials
  | EntraIdTokenAuthenticationCredentials;

export type AuthenticatedPrincipal = {
  readonly subjectId: string;
  readonly email: string;
  readonly displayName: string;
  readonly isLocalOnly: boolean;
  /**
   * W3.50 (`BA-privacy-07`): only a federated sign-in can state this, and only
   * from the verified token's `amr`/`acr`. Local sign-ins leave it undefined —
   * their second factor is proven per request, not at session creation.
   */
  readonly federatedMfaAssurance?: 'mfa' | 'none';
};

export type AuthorizationPrincipal = {
  readonly subjectId: string;
  readonly email: string;
  readonly displayName: string;
  readonly isLocalOnly: boolean;
};

export type AuthenticationUserRecord = {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly isActive: boolean;
  readonly isLocalOnly: boolean;
  readonly mustChangePassword: boolean;
  readonly localPasswordHash: string | null;
  readonly entraObjectId: string | null;
  readonly directoryObjectGuid?: string | null;
  readonly roleKeys: readonly string[];
  /** Paket 2.1: last local password change (expiry policy). */
  readonly passwordChangedAt?: Date | null;
};

export type AuthenticationSessionResponse = {
  readonly accessToken: string;
  readonly tokenType: 'Bearer';
  readonly expiresInSeconds: number;
  readonly principal: AuthorizationPrincipal;
};

export type MustChangePasswordLoginResponse = {
  readonly status: 'MUST_CHANGE_PASSWORD';
  readonly passwordChangeToken: string;
  readonly expiresInSeconds: number;
  /** Paket 2.1: why — a temporary password or an expired one. */
  readonly reason?: 'temporary' | 'expired';
  /**
   * Paket 5.1 (M2 #2): `private.auth.password.minLength` at sign-in time, so the
   * forced-change screen states the rule the server will enforce. The screen used
   * to hard-code 12 and contradict a stricter policy.
   */
  readonly passwordMinLength: number;
};

/** Paket 2.1 (M3): password accepted, second factor pending. */
export type MfaLoginResponse = {
  readonly status: 'MFA_REQUIRED' | 'MFA_ENROLLMENT_REQUIRED';
  readonly mfaToken: string;
  readonly expiresInSeconds: number;
  /**
   * Paket 5.4.0-a: the second factors this account can present. Absent for
   * older clients/flows that predate passkeys — the login screen must treat
   * the field as optional and default to TOTP.
   */
  readonly methods?: readonly ('totp' | 'passkey')[];
};

export type AuthenticationLoginResponse =
  | AuthenticationSessionResponse
  | MustChangePasswordLoginResponse
  | MfaLoginResponse;

export type MfaTokenStage = 'verify' | 'enroll';

export type MfaTokenClaims = {
  readonly subjectId: string;
  readonly stage: MfaTokenStage;
  readonly jti: string;
  readonly expiresAt: number;
  /** Carries the login choice through the MFA intermediate step. */
  readonly rememberMe: boolean;
};

/** Paket 2.1 (M6): where the sign-in came from (session registry). */
export type SignInContext = {
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
};

export type SessionAccessTokenClaims = {
  readonly subjectId: string;
  /** Token id (null for tokens issued before revocation existed). */
  readonly jti: string | null;
  /** Paket 2.1: registry session id (`sid`); null for older tokens. */
  readonly sessionId: string | null;
  readonly issuedAt: number;
  readonly expiresAt: number;
  /** False for pre-5.4.0-c tokens that do not carry the `rem` claim. */
  readonly rememberMe: boolean;
};

/** Verified token plus the fresh PostgreSQL authority read, never JWT payload data. */
export type VerifiedSessionAccessToken = SessionAccessTokenClaims & {
  readonly durableAuthority?: PrincipalAuthoritySnapshot;
};

export type PasswordChangeTokenClaims = {
  readonly subjectId: string;
  readonly purpose: 'password_change';
};

export interface AuthenticationProvider {
  authenticate(
    credentials: AuthenticationCredentials,
  ): Promise<AuthenticatedPrincipal>;
}
