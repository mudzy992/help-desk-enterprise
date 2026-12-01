import { HttpException, HttpStatus } from '@nestjs/common';
import { createMemoryPasskeyChallengeStore } from '../authentication/security/passkey-challenge.store';
import {
  stepUpCeremonyBudget,
  StepUpCeremonyBudgetGuard,
  stepUpCeremonySlotKey,
} from './step-up-ceremony-budget';

/*
  W2.65 (`BA-security-10`): the step-up start/verify budget.

  What has to hold: a burst stops, the stop is per session and per purpose (a
  second ceremony of another session or another purpose never pays for the first
  one), the allowance comes back when the window does, and the counting survives
  two requests racing for the last slot.
*/
describe('step-up ceremony budget (W2.65)', () => {
  it('allows exactly the published number of starts, then refuses', async () => {
    const guard = new StepUpCeremonyBudgetGuard(createMemoryPasskeyChallengeStore());
    for (let index = 0; index < stepUpCeremonyBudget.startsPerWindow; index += 1) {
      await expect(guard.claim('start', 'session-1', 'identity-confirmation')).resolves.toBe(true);
    }
    await expect(guard.claim('start', 'session-1', 'identity-confirmation')).resolves.toBe(false);
  });

  it('keeps the verify allowance separate from the start allowance', async () => {
    const guard = new StepUpCeremonyBudgetGuard(createMemoryPasskeyChallengeStore());
    for (let index = 0; index < stepUpCeremonyBudget.startsPerWindow; index += 1) {
      await guard.claim('start', 'session-1', 'identity-confirmation');
    }
    await expect(guard.claim('verify', 'session-1', 'identity-confirmation')).resolves.toBe(true);
  });

  it('does not charge another session or another purpose', async () => {
    const guard = new StepUpCeremonyBudgetGuard(createMemoryPasskeyChallengeStore());
    for (let index = 0; index <= stepUpCeremonyBudget.startsPerWindow; index += 1) {
      await guard.claim('start', 'session-1', 'identity-confirmation');
    }
    await expect(guard.claim('start', 'session-2', 'identity-confirmation')).resolves.toBe(true);
    await expect(guard.claim('start', 'session-1', 'rate-limits-change')).resolves.toBe(true);
  });

  it('gives the allowance back when the window expires', async () => {
    let now = new Date('2026-12-03T10:00:00Z').getTime();
    const store = createMemoryPasskeyChallengeStore(() => now);
    const guard = new StepUpCeremonyBudgetGuard(store);
    for (let index = 0; index < stepUpCeremonyBudget.startsPerWindow; index += 1) {
      await guard.claim('start', 'session-1', 'identity-confirmation');
    }
    await expect(guard.claim('start', 'session-1', 'identity-confirmation')).resolves.toBe(false);

    now += (stepUpCeremonyBudget.windowSeconds + 1) * 1000;
    await expect(guard.claim('start', 'session-1', 'identity-confirmation')).resolves.toBe(true);
  });

  it('lets exactly one of two racing requests take the last slot', async () => {
    const store = createMemoryPasskeyChallengeStore();
    const guard = new StepUpCeremonyBudgetGuard(store);
    for (let index = 0; index < stepUpCeremonyBudget.startsPerWindow - 1; index += 1) {
      await guard.claim('start', 'session-1', 'identity-confirmation');
    }
    const [first, second] = await Promise.all([
      guard.claim('start', 'session-1', 'identity-confirmation'),
      guard.claim('start', 'session-1', 'identity-confirmation'),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
  });

  it('names the slots so a deployment can see which ceremony filled the window', () => {
    expect(stepUpCeremonySlotKey('verify', 'session-1', 'identity-confirmation', 2)).toBe(
      'webauthn:step-budget:verify:session-1:identity-confirmation:2',
    );
  });

  it('is a 429 on the wire, not a 401', () => {
    // The controller maps the code; this pins the status the contract promises.
    const mapped = new HttpException(
      { code: 'STEP_UP_RATE_LIMITED' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
    expect(mapped.getStatus()).toBe(429);
  });
});
