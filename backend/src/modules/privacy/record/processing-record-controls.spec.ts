import { readRequestScheme } from '../privacy.controller';
import { buildControlEvidence, controlIds, type ControlEvidenceInput } from './processing-record-controls';
import { buildProcessingRecord, type SystemFacts } from './processing-record.service';
import type { PrivacyConfiguration } from '../privacy-configuration.loader';

/**
 * W3.87 (`BA-privacy-12`): a processing record may not claim what it never checked.
 *
 * The record said "HTTPS/TLS", "antivirus scan", "backup and DR plan" and
 * "anonymizations re-applied after restore" from static text - identical on an
 * installation with no TLS, no scanner and no restore test. These tests pin the
 * split: `verified` only when a check ran here and passed, `failed` when the check
 * ran and contradicted the claim, `unverified` when nothing in the application can
 * prove it.
 */
const now = new Date('2028-01-18T09:00:00.000Z');

const baseInput = (overrides: Partial<ControlEvidenceInput> = {}): ControlEvidenceInput => ({
  now,
  requestScheme: 'https',
  clamav: { configured: true, reachable: true },
  erasureLedger: { readable: true, entries: 3 },
  entraEnabled: true,
  passwordMinLength: 12,
  mfaRequiredForAdmins: true,
  ...overrides,
});

const statusOf = (input: ControlEvidenceInput, id: string) =>
  buildControlEvidence(input, 'bs').controls.find((control) => control.id === id)?.status;

describe('control evidence (W3.87)', () => {
  it('proves the transport only from the request that asked for the record', () => {
    expect(statusOf(baseInput({ requestScheme: 'https' }), 'encryption')).toBe('verified');
    expect(statusOf(baseInput({ requestScheme: 'http' }), 'encryption')).toBe('failed');
    expect(statusOf(baseInput({ requestScheme: null }), 'encryption')).toBe('unverified');
    // A failed TLS claim is not silently dropped: it is one of the warnings.
    expect(buildControlEvidence(baseInput({ requestScheme: 'http' }), 'bs').warnings).toHaveLength(1);
  });

  it('does not call the scanner verified when it is configured but silent', () => {
    expect(statusOf(baseInput({ clamav: { configured: true, reachable: true } }), 'attachments')).toBe('verified');
    expect(statusOf(baseInput({ clamav: { configured: true, reachable: false } }), 'attachments')).toBe('failed');
    expect(statusOf(baseInput({ clamav: { configured: false, reachable: null } }), 'attachments')).toBe('unverified');
  });

  it('treats backup/DR as unprovable in the application, whatever the ledger says', () => {
    const summary = buildControlEvidence(baseInput(), 'bs');
    const continuity = summary.controls.find((control) => control.id === 'continuity');
    expect(continuity?.evidence).toContain('backup/restore testa izvan aplikacije');
    // The replay half is provable: a readable, verified ledger is the source.
    expect(continuity?.status).toBe('verified');
    expect(
      statusOf(baseInput({ erasureLedger: { readable: false, entries: 0 } }), 'continuity'),
    ).toBe('failed');
    expect(
      statusOf(baseInput({ erasureLedger: { readable: null, entries: null } }), 'continuity'),
    ).toBe('unverified');
  });

  it('with nothing observable, nothing is verified - the old static claim is gone', () => {
    const summary = buildControlEvidence(
      baseInput({
        requestScheme: null,
        clamav: { configured: false, reachable: null },
        erasureLedger: { readable: null, entries: null },
        mfaRequiredForAdmins: false,
      }),
      'bs',
    );
    expect(summary.counts.verified).toBe(0);
    expect(summary.counts.failed).toBe(0);
    expect(summary.controls.filter((control) => control.status === 'unverified')).toHaveLength(4);
    expect(summary.warnings).toHaveLength(4);
    // Every control is named in the summary, so a new row cannot be added silently.
    expect(summary.controls.map((control) => control.id)).toEqual([...controlIds]);
  });

  it('dates every verified fact and leaves an unverified one undated', () => {
    const summary = buildControlEvidence(baseInput({ requestScheme: null }), 'bs');
    for (const control of summary.controls) {
      if (control.status === 'unverified') expect(control.lastVerifiedAt).toBeNull();
      else expect(control.lastVerifiedAt).toBe(now.toISOString());
    }
  });

  it('counts and warns in the requested language', () => {
    const summary = buildControlEvidence(baseInput({ requestScheme: null }), 'en');
    expect(summary.headline).toBe('Declared is not the same as verified');
    expect(summary.countsLine).toContain('without in-application evidence: 1');
    expect(summary.warnings[0]).toContain('is not verified in the application');
  });

  it('carries no address, credential or file path', () => {
    const summary = buildControlEvidence(baseInput(), 'bs');
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('CLAMAV_HOST');
    expect(serialized).not.toContain('/var/');
    expect(serialized).not.toContain('secret');
  });
});

describe('request scheme (W3.87)', () => {
  it('prefers the proxy header, then the socket, then the framework', () => {
    expect(readRequestScheme({ headers: { 'x-forwarded-proto': 'https' } })).toBe('https');
    expect(readRequestScheme({ headers: { 'x-forwarded-proto': 'https, http' } })).toBe('https');
    expect(readRequestScheme({ socket: { encrypted: true }, protocol: 'http' })).toBe('https');
    expect(readRequestScheme({ protocol: 'http' })).toBe('http');
  });

  it('is null when nothing says anything - unknown is never reported as HTTPS', () => {
    expect(readRequestScheme(undefined)).toBeNull();
    expect(readRequestScheme({})).toBeNull();
    expect(readRequestScheme({ protocol: '  ' })).toBeNull();
  });
});

describe('the record carries the evidence next to the claim (W3.87)', () => {
  const facts: SystemFacts = {
    smtpEnabled: false,
    smtpHost: null,
    directoryEnabled: false,
    entraEnabled: true,
    mfaRequiredForAdmins: true,
    passwordMinLength: 12,
    activeUsers: 4,
    tickets: 9,
    anonymizedUsers: 1,
    openRequests: 0,
  };
  const configuration = {
    controller: { name: 'K', address: 'A', dpoName: 'D', dpoEmail: 'd@example.test', purpose: 'P', legalBasis: 'L' },
    retentionDays: {},
    exportLinkValidDays: 7,
  } as unknown as PrivacyConfiguration;

  it('adds a "Dokaz" line to every measure row and a verification section', () => {
    const evidence = buildControlEvidence(baseInput({ requestScheme: null }), 'bs');
    const record = buildProcessingRecord(configuration, facts, 'bs', now, evidence);
    const measures = record.sections.find((section) => section.key === 'measures');
    expect(measures?.rows).toHaveLength(controlIds.length);
    for (const row of measures?.rows ?? []) expect(row.value).toContain('Dokaz (');
    const verification = record.sections.find((section) => section.key === 'verification');
    expect(verification).toBeDefined();
    expect(JSON.stringify(verification)).toContain('Deklarisano nije isto što i provjereno');
    expect(record.verification?.counts.unverified).toBe(1);
  });

  it('without evidence the record is unchanged, so old consumers keep working', () => {
    const record = buildProcessingRecord(configuration, facts, 'bs', now);
    expect(record.verification).toBeUndefined();
    expect(record.sections.some((section) => section.key === 'verification')).toBe(false);
  });
});
