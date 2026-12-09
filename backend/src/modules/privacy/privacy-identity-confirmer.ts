import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AccountSecurityError, mapAccountSecurityError } from '../authentication/security/account-security.error';
import { MfaService } from '../authentication/security/mfa.service';
import { IdentityPasskeyService } from '../security/identity-passkey.service';
import { stepUpPurposes } from '../security/step-up-purposes';
import type { PrivacyActor } from './privacy-actor';
import { privacyErrorCodes, privacyLimits } from './privacy.constants';
import { PrivacyError } from './privacy.error';

/**
 * Paket 2.6 (§5.1, §6.1): irreversible or sensitive actions (anonymization,
 * downloading an export) need a fresh proof of identity:
 * - an account with a fresh passkey step-up (Paket 5.4.0-a) confirms without
 *   typing a code — the marker is single-use and at most 2 minutes old;
 * - an account with MFA enabled types a current TOTP (or recovery) code;
 * - an account without local MFA confirms through a session young enough
 *   (≤ 15 min) **and** one that *proves* a second factor.
 *
 * W3.50 (`BA-privacy-07`): that last branch used to accept any session of the
 * user younger than 15 minutes, so a password-only local sign-in was treated as
 * a second factor — the thing the whole confirmation exists to rule out. The
 * age is now a necessary condition, never a sufficient one:
 * - only a federated sign-in whose verified token carried an MFA assurance
 *   (`amr`/`acr`, recorded as `UserSession.federatedAssurance = 'mfa'`) may use
 *   the fallback; every other fresh session is refused;
 * - an SSO session without that evidence is told to sign in again
 *   (`method: 'federated_mfa'`);
 * - a local account has no federated assurance to offer at all: if it holds a
 *   passkey the dialog is still the way in (`method: 'mfa'` — the dialog offers
 *   the passkey step-up), and only an account with no factor whatsoever is told
 *   to enroll one (`method: 'enrollment_required'`) instead of silently passing.
 */
@Injectable()
export class PrivacyIdentityConfirmer {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mfaService: MfaService,
    private readonly identityPasskeyService: IdentityPasskeyService,
  ) {}

  async confirm(
    actor: PrivacyActor,
    code: string | undefined,
    now: Date = new Date(),
  ): Promise<'passkey' | 'mfa' | 'federated_mfa'> {
    const userId = actor.principal.subjectId;
    // Paket 5.4.0-a: a fresh passkey step-up marker is a proof of identity.
    // Consumed even if the caller's action fails afterwards — a marker is
    // one confirmation, not a grace period.
    if (actor.sessionId !== null) {
      // W2.48 (`BA-security-04`): the purpose comes from the server registry, not from a literal.
      // W2.49 (`BA-security-05`): consumption also checks that the marker still describes the
      // caller's current credential and authzVersion.
      const confirmedByPasskey = await this.identityPasskeyService.consumeFreshConfirmation(
        actor.sessionId,
        stepUpPurposes.identity,
        userId,
      );
      if (confirmedByPasskey) return 'passkey';
    }
    if (await this.mfaService.isEnabled(userId)) {
      const trimmed = code?.trim() ?? '';
      if (trimmed.length === 0) {
        throw new PrivacyError(privacyErrorCodes.identityConfirmationRequired, { method: 'mfa' });
      }
      const subject = await this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          localPasswordHash: true,
          entraObjectId: true,
          userRoles: { select: { role: { select: { key: true } } } },
        },
      });
      if (subject === null) throw new PrivacyError(privacyErrorCodes.identityConfirmationFailed);
      try {
        await this.mfaService.verify(
          {
            id: subject.id,
            email: subject.email,
            localPasswordHash: subject.localPasswordHash,
            entraObjectId: subject.entraObjectId,
            roleKeys: subject.userRoles.map((row) => row.role.key),
          },
          trimmed,
          now,
        );
      } catch (error) {
        // Only a wrong or reused code is "confirmation failed". A server-side
        // MFA problem (e.g. MFA_UNAVAILABLE after MFA_ENCRYPTION_KEY changed)
        // must not look like a typo — it surfaces as its own 503.
        if (error instanceof AccountSecurityError && error.code === 'MFA_INVALID_CODE') {
          throw new PrivacyError(privacyErrorCodes.identityConfirmationFailed, { method: 'mfa' });
        }
        if (error instanceof AccountSecurityError) mapAccountSecurityError(error);
        throw error;
      }
      return 'mfa';
    }
    const session =
      actor.sessionId === null
        ? null
        : await this.prisma.userSession.findUnique({
            where: { id: actor.sessionId },
            select: {
              userId: true,
              createdAt: true,
              revokedAt: true,
              provider: true,
              federatedAssurance: true,
            },
          });
    if (
      session === null ||
      session.userId !== userId ||
      session.revokedAt !== null ||
      now.getTime() - session.createdAt.getTime() > privacyLimits.freshSessionMs
    ) {
      // The session is gone, belongs to someone else, was revoked, or is simply
      // too old: signing in again is the answer, whichever branch would follow.
      throw new PrivacyError(privacyErrorCodes.identityConfirmationRequired, {
        method: 'fresh_session',
      });
    }
    if (session.provider === 'entra' && session.federatedAssurance === 'mfa') {
      return 'federated_mfa';
    }
    if (session.provider === 'entra') {
      // A fresh SSO session that never proved a second factor. The user can fix
      // this by signing in again (with MFA, which the ID token then reports) or
      // by stepping up with a passkey — but not by waiting.
      throw new PrivacyError(privacyErrorCodes.identityConfirmationRequired, {
        method: 'federated_mfa',
      });
    }
    // A local (or legacy) session: no federated assurance exists and no TOTP is
    // enrolled. Saying "fresh session" would be the old lie. If a passkey is
    // registered the confirmation dialog is still a working route (it performs
    // the step-up); an account with no factor at all can only be told to add one.
    throw new PrivacyError(privacyErrorCodes.identityConfirmationRequired, {
      method: (await this.hasPasskeyCredential(userId)) ? 'mfa' : 'enrollment_required',
    });
  }

  /**
   * W3.50: does the account hold a passkey? Only asked on the refusal path of a
   * local account, so a successful confirmation never pays for it. A failed
   * read is treated as "yes": the dialog is the only surface that can perform a
   * step-up, and claiming the account has no factor would close that door.
   */
  private async hasPasskeyCredential(userId: string): Promise<boolean> {
    try {
      return (await this.prisma.userPasskeyCredential.count({ where: { userId } })) > 0;
    } catch {
      return true;
    }
  }
}
