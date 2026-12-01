jest.mock('@simplewebauthn/server', () => ({
  generateAuthenticationOptions: jest.fn(),
}));

jest.mock('../authentication/security/passkey-credential.service', () => {
  const actual = jest.requireActual('../authentication/security/passkey-credential.service');
  return { ...actual, PasskeyCredentialService: class PasskeyCredentialService {} };
});
jest.mock('../authentication/security/webauthn-rp.loader', () => ({
  WebAuthnRpLoader: class WebAuthnRpLoader {},
}));

import { generateAuthenticationOptions } from '@simplewebauthn/server';
import {
  PasskeyChallengeStoreProvider,
} from '../authentication/security/passkey-challenge.store';
import { PasskeyCredentialService } from '../authentication/security/passkey-credential.service';
import { WebAuthnRpLoader } from '../authentication/security/webauthn-rp.loader';
import { stepUpCeremonyBudget } from './step-up-ceremony-budget';
import { IdentityPasskeyService, PasskeyIdentityError, passkeyStepUpMarkerTtlSeconds } from './identity-passkey.service';

/*
  Paket 5.4.0-a (M1): the step-up flow for sensitive actions. Pinned here: no
  options for an account without passkeys, `userVerification: 'required'` on
  the ceremony, and a single-use marker the privacy confirmer consumes.
*/

const rp = { rpID: 'helpdesk.example', expectedOrigins: ['https://helpdesk.example'], rpName: 'Service Desk' };

/*
  W2.49 (`BA-security-05`): consumption compares the marker with the current state, so the double
  serves the subject's `authzVersion`/`isActive` and the credential row that signed the assertion.
*/
function identityService(credentialCount = 1, state: {
  authzVersion?: number;
  isActive?: boolean;
  credentialMissing?: boolean;
  credentialOwner?: string;
} = {}) {
  const current = {
    authzVersion: state.authzVersion ?? 0,
    isActive: state.isActive ?? true,
    credentialMissing: state.credentialMissing ?? false,
    credentialOwner: state.credentialOwner ?? 'u-1',
  };
  const prisma = {
    user: {
      findUnique: jest.fn(async () => ({ id: 'u-1', authzVersion: current.authzVersion, isActive: current.isActive })),
    },
    userPasskeyCredential: {
      findMany: jest.fn(async () =>
        Array.from({ length: credentialCount }, (_, index) => ({ credentialId: `cred-${index}` })),
      ),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
        current.credentialMissing
          ? null
          : { id: where.id, userId: current.credentialOwner },
      ),
    },
  } as never;
  const store = new PasskeyChallengeStoreProvider(undefined);
  const passkeyCredentialService = {
    verifyAssertion: jest.fn(async () => ({ credentialRowId: 'row-1' })),
  } as unknown as PasskeyCredentialService;
  const webAuthnRpLoader = { load: jest.fn(() => rp) } as unknown as WebAuthnRpLoader;
  const instance = new IdentityPasskeyService(
    prisma,
    store,
    passkeyCredentialService,
    webAuthnRpLoader,
  );
  return { instance, store, passkeyCredentialService, current };
}

describe('IdentityPasskeyService', () => {
  it('issues options with userVerification required when passkeys exist', async () => {
    (generateAuthenticationOptions as jest.Mock).mockResolvedValue({ challenge: 'step-challenge' });
    const { instance } = identityService(2);
    const { options } = await instance.start('session-1', 'u-1', 'identity-confirmation');
    expect(generateAuthenticationOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        rpID: 'helpdesk.example',
        userVerification: 'required',
        allowCredentials: [{ id: 'cred-0' }, { id: 'cred-1' }],
        // Review 2026-10-12: an explicit window — the library default (60 s)
        // aborted a phone/QR step-up before the person finished.
        timeout: 150_000,
      }),
    );
    expect(options.challenge).toBe('step-challenge');
  });

  it('refuses to start or verify a purpose that is not in the server registry (W2.48)', async () => {
    const { instance, store, passkeyCredentialService } = identityService();
    await expect(instance.start('session-1', 'u-1', 'anything-goes')).rejects.toThrow(
      new PasskeyIdentityError('IDENTITY_CONFIRMATION_FAILED'),
    );
    await expect(
      instance.verify('session-1', 'u-1', 'anything-goes', { id: 'cred-0' }, null),
    ).rejects.toThrow(new PasskeyIdentityError('IDENTITY_CONFIRMATION_FAILED'));
    // Nothing was written under a client-chosen namespace.
    await expect(store.store.peek('webauthn:step:session-1:anything-goes')).resolves.toBeNull();
    expect(passkeyCredentialService.verifyAssertion).not.toHaveBeenCalled();
    // An unregistered purpose has no marker to consume.
    await expect(instance.consumeFreshConfirmation('session-1', 'anything-goes', 'u-1')).resolves.toBe(false);
  });

  it('refuses to start when the account has no passkey', async () => {
    const { instance } = identityService(0);
    await expect(instance.start('session-1', 'u-1', 'identity-confirmation')).rejects.toThrow(
      new PasskeyIdentityError('IDENTITY_CONFIRMATION_REQUIRED'),
    );
  });

  it('leaves a single-use marker after a verified assertion', async () => {
    const { instance, store } = identityService();
    await instance.start('session-1', 'u-1', 'identity-confirmation');
    await instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, '1.2.3.4');
    await expect(instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-1')).resolves.toBe(true);
    // Single-use: the second confirmation attempt finds nothing.
    await expect(instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-1')).resolves.toBe(false);
    await expect(store.store.peek('webauthn:step-ok:session-1:identity-confirmation')).resolves.toBeNull();
  });

  it('fails closed when the assertion does not verify', async () => {
    const { instance, passkeyCredentialService } = identityService();
    await instance.start('session-1', 'u-1', 'identity-confirmation');
    (passkeyCredentialService.verifyAssertion as jest.Mock).mockRejectedValueOnce(new Error('bad assertion'));
    await expect(
      instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null),
    ).rejects.toThrow(new PasskeyIdentityError('IDENTITY_CONFIRMATION_FAILED'));
    await expect(instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-1')).resolves.toBe(false);
  });

  it('isolates purposes: a marker for one purpose never confirms another', async () => {
    const { instance } = identityService();
    await instance.start('session-1', 'u-1', 'identity-confirmation');
    await instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null);
    await expect(instance.consumeFreshConfirmation('session-1', 'bulk-password-reset', 'u-1')).resolves.toBe(false);
  });

  it('binds the marker to the session that ran the ceremony', async () => {
    const { instance } = identityService();
    await instance.start('session-1', 'u-1', 'identity-confirmation');
    await instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null);

    // Another tab/session of the same account cannot spend it.
    await expect(instance.consumeFreshConfirmation('session-2', 'identity-confirmation', 'u-1')).resolves.toBe(false);
    await expect(instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-1')).resolves.toBe(true);
  });

  it('keeps the marker inside the state it proved: credential, role epoch and subject (W2.49)', async () => {
    // Credential removed between verify and consume (e.g. the person deleted the passkey).
    const removed = identityService();
    await removed.instance.start('session-1', 'u-1', 'identity-confirmation');
    await removed.instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null);
    removed.current.credentialMissing = true;
    await expect(
      removed.instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-1'),
    ).resolves.toBe(false);

    // Role change: `authzVersion` moved after the assertion.
    const promoted = identityService();
    await promoted.instance.start('session-1', 'u-1', 'rate-limits-change');
    await promoted.instance.verify('session-1', 'u-1', 'rate-limits-change', { id: 'cred-0' }, null);
    promoted.current.authzVersion += 1;
    await expect(
      promoted.instance.consumeFreshConfirmation('session-1', 'rate-limits-change', 'u-1'),
    ).resolves.toBe(false);

    // Deactivated account.
    const deactivated = identityService();
    await deactivated.instance.start('session-1', 'u-1', 'identity-confirmation');
    await deactivated.instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null);
    deactivated.current.isActive = false;
    await expect(
      deactivated.instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-1'),
    ).resolves.toBe(false);

    // Credential that belongs to somebody else.
    const foreign = identityService(1, { credentialOwner: 'u-2' });
    await foreign.instance.start('session-1', 'u-1', 'identity-confirmation');
    await foreign.instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null);
    await expect(
      foreign.instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-1'),
    ).resolves.toBe(false);
  });

  it('does not accept a marker for another subject', async () => {
    const { instance } = identityService();
    await instance.start('session-1', 'u-1', 'identity-confirmation');
    await instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null);
    await expect(instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-2')).resolves.toBe(false);
  });

  it('treats the pre-W2.49 marker value (a bare hash) as no proof at all', async () => {
    const { instance, store } = identityService();
    await store.store.set(
      'webauthn:step-ok:session-1:identity-confirmation',
      'a'.repeat(64),
      passkeyStepUpMarkerTtlSeconds,
    );
    await expect(
      instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-1'),
    ).resolves.toBe(false);
  });

  it('demands user verification from the shared assertion verifier', async () => {
    const { instance, passkeyCredentialService } = identityService();
    await instance.start('session-1', 'u-1', 'rate-limits-change');
    await instance.verify('session-1', 'u-1', 'rate-limits-change', { id: 'cred-0' }, '10.0.0.3');

    expect(passkeyCredentialService.verifyAssertion).toHaveBeenCalledWith(
      'u-1',
      expect.stringContaining('rate-limits-change'),
      { id: 'cred-0' },
      rp,
      // A step-up that does not prove the living person is worthless: the same
      // flag that protects the rate-limit and bulk-reset actions.
      true,
      '10.0.0.3',
    );
  });

  it('fails closed when the deployment loses its RP configuration', async () => {
    const { instance } = identityService();
    (instance as unknown as { webAuthnRpLoader: { load: jest.Mock } }).webAuthnRpLoader.load.mockReturnValue(null);

    await expect(instance.start('session-1', 'u-1', 'identity-confirmation')).rejects.toThrow(
      new PasskeyIdentityError('IDENTITY_CONFIRMATION_REQUIRED'),
    );
    await expect(
      instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null),
    ).rejects.toThrow(new PasskeyIdentityError('IDENTITY_CONFIRMATION_FAILED'));
    await expect(instance.consumeFreshConfirmation('session-1', 'identity-confirmation', 'u-1')).resolves.toBe(false);
  });

  /*
    W2.65 (`BA-security-10`): the budget is charged before the ceremony does any
    work, so a loop cannot rewrite the challenge or reach the RP/DB.
  */
  it('stops a start burst before it reads credentials or rewrites the challenge', async () => {
    (generateAuthenticationOptions as jest.Mock).mockResolvedValue({ challenge: 'step-challenge' });
    const { instance, store } = identityService(1);
    const set = jest.spyOn(store.store, 'set');

    for (let index = 0; index < stepUpCeremonyBudget.startsPerWindow; index += 1) {
      await instance.start('session-1', 'u-1', 'identity-confirmation');
    }
    const writesBefore = set.mock.calls.length;

    await expect(
      instance.start('session-1', 'u-1', 'identity-confirmation'),
    ).rejects.toMatchObject({ code: 'STEP_UP_RATE_LIMITED' });
    expect(set.mock.calls.length).toBe(writesBefore);
  });

  it('stops a verify burst before the assertion is checked, and keeps other sessions free', async () => {
    const { instance, passkeyCredentialService } = identityService(1);
    for (let index = 0; index < stepUpCeremonyBudget.verifiesPerWindow; index += 1) {
      await instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null);
    }
    const callsBefore = (passkeyCredentialService.verifyAssertion as jest.Mock).mock.calls.length;
    await expect(
      instance.verify('session-1', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null),
    ).rejects.toMatchObject({ code: 'STEP_UP_RATE_LIMITED' });
    expect((passkeyCredentialService.verifyAssertion as jest.Mock).mock.calls.length).toBe(
      callsBefore,
    );
    await expect(
      instance.verify('session-2', 'u-1', 'identity-confirmation', { id: 'cred-0' }, null),
    ).resolves.toBeUndefined();
  });
});
