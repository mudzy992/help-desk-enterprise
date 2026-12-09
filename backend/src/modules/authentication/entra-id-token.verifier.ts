import type { FederatedMfaAssurance } from './entra-mfa-assurance';

export type NormalizedEntraIdentity = {
  readonly externalSubject: string;
  readonly email: string;
  readonly displayName: string;
  readonly tenantId: string;
  /** W3.50 (`BA-privacy-07`): did this verified token pass a second factor? */
  readonly mfaAssurance: FederatedMfaAssurance;
};

export type EntraIdTokenVerificationInput = {
  readonly idToken: string;
  readonly configuration: {
    readonly tenantId: string;
    readonly clientId: string;
    readonly issuer: string;
    readonly jwksUrl: string;
  };
};

export interface EntraIdTokenVerifier {
  verify(
    input: EntraIdTokenVerificationInput,
  ): Promise<NormalizedEntraIdentity>;
}
