import {
  encodeStepUpMarker,
  parseStepUpMarker,
  stepUpMarkerStillValid,
  stepUpMarkerVersion,
  type StepUpMarker,
} from './step-up-marker';

/*
  W2.49 (`BA-security-05`). The marker is proof only while the world it describes is unchanged:
  same subject, same credential row, same `authzVersion`. These cases pin the record shape and the
  comparison, so a future field cannot quietly drop out of the check.
 */
const marker: StepUpMarker = {
  v: stepUpMarkerVersion,
  subjectId: 'user-1',
  credentialRowId: 'passkey-row-1',
  authzVersion: 4,
  issuedAt: '2026-12-08T10:00:00.000Z',
};

const state = {
  subjectId: 'user-1',
  credentialRowId: 'passkey-row-1',
  credentialSubjectId: 'user-1',
  authzVersion: 4,
  isActive: true,
};

describe('step-up marker record', () => {
  it('round-trips through encode/decode', () => {
    expect(parseStepUpMarker(encodeStepUpMarker(marker))).toEqual(marker);
  });

  it('rejects anything that is not a versioned marker record', () => {
    // The pre-W2.49 value: a bare credential hash.
    expect(parseStepUpMarker('a'.repeat(64))).toBeNull();
    expect(parseStepUpMarker('')).toBeNull();
    expect(parseStepUpMarker(null)).toBeNull();
    expect(parseStepUpMarker(undefined)).toBeNull();
    expect(parseStepUpMarker('[1,2,3]')).toBeNull();
    expect(parseStepUpMarker(JSON.stringify({ ...marker, v: 2 }))).toBeNull();
    expect(parseStepUpMarker(JSON.stringify({ ...marker, v: undefined }))).toBeNull();
    expect(parseStepUpMarker(JSON.stringify({ ...marker, subjectId: '' }))).toBeNull();
    expect(parseStepUpMarker(JSON.stringify({ ...marker, credentialRowId: 7 }))).toBeNull();
    expect(parseStepUpMarker(JSON.stringify({ ...marker, authzVersion: -1 }))).toBeNull();
    expect(parseStepUpMarker(JSON.stringify({ ...marker, authzVersion: 1.5 }))).toBeNull();
    expect(parseStepUpMarker(JSON.stringify({ ...marker, issuedAt: 'not-a-date' }))).toBeNull();
  });

  it('accepts the marker exactly in the state that issued it', () => {
    expect(stepUpMarkerStillValid(marker, state)).toBe(true);
  });

  it('fails closed on any change to the subject, credential, epoch or activation', () => {
    // Credential removed.
    expect(stepUpMarkerStillValid(marker, { ...state, credentialRowId: null })).toBe(false);
    // Credential now belongs to somebody else.
    expect(stepUpMarkerStillValid(marker, { ...state, credentialSubjectId: 'user-2' })).toBe(false);
    // Role change / deactivation bumps the authorization epoch.
    expect(stepUpMarkerStillValid(marker, { ...state, authzVersion: 5 })).toBe(false);
    // Account deactivated.
    expect(stepUpMarkerStillValid(marker, { ...state, isActive: false })).toBe(false);
    // Marker handed to another subject.
    expect(stepUpMarkerStillValid(marker, { ...state, subjectId: 'user-2' })).toBe(false);
  });
});
