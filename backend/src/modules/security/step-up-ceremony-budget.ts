import type { PasskeyChallengeStore } from '../authentication/security/passkey-challenge.store';

/*
  W2.65 (`BA-security-10`): the step-up start/verify routes had no budget of their
  own. `/security/identity/passkey/start` rewrites the session's challenge on
  every call, and both routes cost a WebAuthn ceremony plus database work, so a
  compromised session or a retry loop could (a) keep replacing the challenge out
  from under a real ceremony and (b) generate load at will.

  The budget is deliberately **per session and purpose**, which is the unit a
  ceremony belongs to: an operator with two tabs, or an unrelated session of the
  same account, never spends another ceremony's allowance. The window is short
  and the allowance is generous enough for a human retry (a touch that misses,
  a phone that needs a second try) and small enough that a loop is stopped.

  Counting uses the store the ceremony already relies on — `setIfAbsent` is the
  one atomic primitive available there (Redis `SET NX EX`). Each allowance is a
  slot that expires with the window, so no counter has to be reset and two API
  replicas sharing Redis share the budget.
*/
export const stepUpCeremonyBudget = {
  windowSeconds: 60,
  /** Starting a ceremony also invalidates the previous challenge, hence the cap. */
  startsPerWindow: 6,
  /** Assertions are attempts, so the allowance is the smaller of the two. */
  verifiesPerWindow: 4,
} as const;

export type StepUpCeremonyKind = 'start' | 'verify';

export type StepUpCeremonyStore = Pick<PasskeyChallengeStore, 'setIfAbsent'>;

export function stepUpCeremonySlotKey(
  kind: StepUpCeremonyKind,
  sessionId: string,
  purpose: string,
  slot: number,
): string {
  return `webauthn:step-budget:${kind}:${sessionId}:${purpose}:${slot}`;
}

export class StepUpCeremonyBudgetGuard {
  constructor(private readonly store: StepUpCeremonyStore) {}

  /** True when the request may run; false means the caller answers 429. */
  async claim(kind: StepUpCeremonyKind, sessionId: string, purpose: string): Promise<boolean> {
    const allowance =
      kind === 'start' ? stepUpCeremonyBudget.startsPerWindow : stepUpCeremonyBudget.verifiesPerWindow;
    for (let slot = 1; slot <= allowance; slot += 1) {
      const claimed = await this.store.setIfAbsent(
        stepUpCeremonySlotKey(kind, sessionId, purpose, slot),
        '1',
        stepUpCeremonyBudget.windowSeconds,
      );
      if (claimed) return true;
    }
    return false;
  }
}
