import { Injectable, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  PasskeyCredentialService,
  webauthnCeremonyTimeoutMilliseconds,
} from '../authentication/security/passkey-credential.service';
import {
  PasskeyChallengeStoreProvider,
  type PasskeyChallengeStore,
} from '../authentication/security/passkey-challenge.store';
import { WebAuthnRpLoader } from '../authentication/security/webauthn-rp.loader';
import { LoginSecurityMetricsService } from '../authentication/security/login-security-metrics.service';
import { isStepUpPurpose } from './step-up-purposes';
import { StepUpCeremonyBudgetGuard, type StepUpCeremonyKind } from './step-up-ceremony-budget';
import {
  encodeStepUpMarker,
  parseStepUpMarker,
  stepUpMarkerStillValid,
  stepUpMarkerVersion,
} from './step-up-marker';

/*
  Paket 5.4.0-a (M1): passkey step-up for sensitive actions. The privacy
  identity confirmer used to accept only a TOTP code or a 15-minute-fresh
  session; an account whose passkey is the only enrolled factor could not
  confirm anything. The flow:

  1. `POST /security/identity/passkey/start` — session-authenticated, issues
     WebAuthn options with `userVerification: 'required'`; the challenge lives
     in Redis keyed by the session id and purpose.
  2. `POST /security/identity/passkey/verify` — verifies the assertion and
     leaves a single-use, 2-minute confirmation marker the privacy confirmer
     consumes in place of a TOTP code.
*/

// Review 2026-10-12 (5.4.0-e): the browser is allowed the full ceremony window
// (see `webauthnCeremonyTimeoutMilliseconds`), so the challenge has to outlive
// it — a step-up on a phone through a QR code used to be cut off at 2 minutes.
const stepUpChallengeTtlSeconds = 3 * 60;
export const passkeyStepUpMarkerTtlSeconds = 2 * 60;

export function stepUpChallengeKey(sessionId: string, purpose: string): string {
  return `webauthn:step:${sessionId}:${purpose}`;
}

/**
 * W2.53 (`BA-security-09`): the marker namespace is exported so the integration suite can assert
 * the key the consumer really reads — and seed a marker without a WebAuthn ceremony — instead of
 * re-spelling the string in a test and proving nothing about the service.
 */
export function stepUpMarkerKey(sessionId: string, purpose: string): string {
  return `webauthn:step-ok:${sessionId}:${purpose}`;
}

/*
  W2.49 (`BA-security-05`): the marker used to be `sha256("passkey-step-up:<row>")` and the
  consumer only asked whether the key existed. It is now a structured record (subject, credential
  row, authzVersion, issuedAt) that is re-checked against the current state on consumption.
*/

/*
  W2.48 (`BA-security-04`): the challenge/marker key contains the purpose, so an unregistered
  purpose would create a namespace nobody owns — and, before this package, one the client chose.
  The registry is the only source of purposes; an unknown value never reaches Redis.
*/
function assertRegisteredPurpose(purpose: string): void {
  if (!isStepUpPurpose(purpose)) throw new PasskeyIdentityError('IDENTITY_CONFIRMATION_FAILED');
}

export class PasskeyIdentityError extends Error {
  constructor(
    readonly code:
      | 'IDENTITY_CONFIRMATION_REQUIRED'
      | 'IDENTITY_CONFIRMATION_FAILED'
      /**
       * W2.65 (`BA-security-10`): the session/purpose spent its ceremony budget.
       * Its own code, because it is the one answer that is *not* about the
       * assertion — the caller should wait, not re-enroll or retry blindly.
       */
      | 'STEP_UP_RATE_LIMITED',
  ) {
    super(code);
    this.name = 'PasskeyIdentityError';
  }
}

@Injectable()
export class IdentityPasskeyService {
  private budgetGuard: StepUpCeremonyBudgetGuard | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly challenges: PasskeyChallengeStoreProvider,
    private readonly passkeyCredentialService: PasskeyCredentialService,
    private readonly webAuthnRpLoader: WebAuthnRpLoader,
    /**
     * W2.65 (`BA-security-10`): diagnostics only. A refused ceremony is counted so
     * the admin metrics card can tell an attack from a flaky authenticator; the
     * metrics write never decides the request.
     */
    @Optional() private readonly metrics?: LoginSecurityMetricsService,
  ) {}

  /**
   * W2.65 (`BA-security-10`): the budget shares the ceremony's own store, so a
   * deployment with Redis counts across replicas and a single-process test counts
   * in memory. Built lazily because the store provider is the source of truth and
   * tests replace it after construction.
   */
  private budget(): StepUpCeremonyBudgetGuard {
    this.budgetGuard ??= new StepUpCeremonyBudgetGuard(this.challenges.store);
    return this.budgetGuard;
  }

  private async claimCeremony(kind: StepUpCeremonyKind, sessionId: string, purpose: string) {
    if (await this.budget().claim(kind, sessionId, purpose)) return;
    await this.metrics?.record('step-up-throttled');
    throw new PasskeyIdentityError('STEP_UP_RATE_LIMITED');
  }

  async start(
    sessionId: string,
    userId: string,
    purpose: string,
  ): Promise<{ options: Record<string, unknown> }> {
    assertRegisteredPurpose(purpose);
    // W2.65: charged before the challenge is rewritten and before any DB or RP work.
    await this.claimCeremony('start', sessionId, purpose);
    const credentials = await this.prisma.userPasskeyCredential.findMany({
      where: { userId },
      select: { credentialId: true },
    });
    if (credentials.length === 0) {
      throw new PasskeyIdentityError('IDENTITY_CONFIRMATION_REQUIRED');
    }
    // The options generation (and the challenge) belong to the auth module's
    // service; a session-scoped challenge key keeps purposes isolated.
    const challenge = randomBytes(32).toString('base64url');
    await this.challenges.store.set(stepUpChallengeKey(sessionId, purpose), challenge, stepUpChallengeTtlSeconds);
    const rp = this.webAuthnRpLoader.load();
    if (rp === null) throw new PasskeyIdentityError('IDENTITY_CONFIRMATION_REQUIRED');
    const options = await generateAuthenticationOptions({
      rpID: rp.rpID,
      userVerification: 'required',
      timeout: webauthnCeremonyTimeoutMilliseconds,
      allowCredentials: credentials.map((row) => ({ id: row.credentialId })),
      challenge,
    });
    return { options: options as unknown as Record<string, unknown> };
  }

  async verify(
    sessionId: string,
    userId: string,
    purpose: string,
    assertion: Record<string, unknown>,
    ip: string | null,
  ): Promise<void> {
    assertRegisteredPurpose(purpose);
    // W2.65: outside the catch below — a spent budget is 429, not a failed assertion.
    await this.claimCeremony('verify', sessionId, purpose);
    const rp = this.webAuthnRpLoader.load();
    if (rp === null) throw new PasskeyIdentityError('IDENTITY_CONFIRMATION_FAILED');
    try {
      const { credentialRowId } = await this.passkeyCredentialService.verifyAssertion(
        userId,
        stepUpChallengeKey(sessionId, purpose),
        assertion as unknown as AuthenticationResponseJSON,
        rp,
        true,
        ip,
      );
      const subject = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { authzVersion: true, isActive: true },
      });
      if (subject === null || !subject.isActive) {
        throw new PasskeyIdentityError('IDENTITY_CONFIRMATION_FAILED');
      }
      await this.markerStore().set(
        stepUpMarkerKey(sessionId, purpose),
        encodeStepUpMarker({
          v: stepUpMarkerVersion,
          subjectId: userId,
          credentialRowId,
          authzVersion: subject.authzVersion,
          issuedAt: new Date().toISOString(),
        }),
        passkeyStepUpMarkerTtlSeconds,
      );
    } catch {
      // The assertion never reveals which check failed.
      throw new PasskeyIdentityError('IDENTITY_CONFIRMATION_FAILED');
    }
  }

  /**
   * Consumed by `PrivacyIdentityConfirmer` and `StepUpPolicyService`: a fresh passkey step-up
   * counts as the proof of identity, without typing a TOTP code.
   *
   * W2.49 (`BA-security-05`): the marker is consumed **and** compared with the current state — the
   * subject is still active, the credential row still exists and belongs to it, and `authzVersion`
   * did not move (a role change or a deactivation bumps it). A marker that no longer describes the
   * world is proof of nothing: `false` means "no proof" and the caller falls back to a TOTP code.
   * Dependency errors are *not* turned into `false` — they propagate, so an ambiguous consume never
   * silently falls through to another factor.
   */
  async consumeFreshConfirmation(
    sessionId: string,
    purpose: string,
    subjectId: string,
  ): Promise<boolean> {
    // Only a registered purpose has a marker namespace; anything else is simply absent.
    if (!isStepUpPurpose(purpose)) return false;
    const raw = await this.markerStore().consume(stepUpMarkerKey(sessionId, purpose));
    const marker = parseStepUpMarker(raw);
    if (marker === null || marker.subjectId !== subjectId) return false;
    const [subject, credential] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: subjectId },
        select: { id: true, authzVersion: true, isActive: true },
      }),
      this.prisma.userPasskeyCredential.findUnique({
        where: { id: marker.credentialRowId },
        select: { id: true, userId: true },
      }),
    ]);
    return stepUpMarkerStillValid(marker, {
      subjectId,
      credentialRowId: credential?.id ?? null,
      credentialSubjectId: credential?.userId ?? null,
      authzVersion: subject?.authzVersion ?? -1,
      isActive: subject?.isActive ?? false,
    });
  }

  private markerStore(): PasskeyChallengeStore {
    // The marker is only checked with the caller's own session id, so the
    // challenge store (Redis or in-memory) is the right home for it too.
    return this.challenges.store;
  }
}
