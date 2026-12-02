import {
  auditWebhookTargetErrorCodes,
  classifyAddress,
  evaluateAuditWebhookUrl,
  isAllowlistedAddress,
  isAllowlistedHost,
  parseAuditWebhookAllowlist,
  resolveAuditWebhookTarget,
  type AuditWebhookAddress,
  type AuditWebhookTargetPolicy,
} from './security-audit-webhook.target-policy';
import { securityAuditWebhookSettings } from '../settings/definitions/security-audit-webhook-settings';
import { settingKeys } from '../settings/setting-keys';

/*
  W3.21 (`BA-security-audit-webhook-03`). The audit's acceptance criterion is a
  matrix: forbidden IPv4, forbidden IPv6, and a DNS answer that changes between
  validation and connect. Everything here runs without a socket — the resolver is
  injected, so the matrix is deterministic.
*/
const strictPolicy: AuditWebhookTargetPolicy = { allowInsecureHttp: false, allowedTargets: '' };
const policy = (allowedTargets: string, allowInsecureHttp = false): AuditWebhookTargetPolicy => ({
  allowInsecureHttp,
  allowedTargets,
});

const answer = (address: string, family: 4 | 6 = 4): AuditWebhookAddress => ({ address, family });
const resolvingTo =
  (...answers: AuditWebhookAddress[]) =>
  async () =>
    answers;

describe('audit webhook target policy: address classes', () => {
  it.each([
    '127.0.0.1',
    '127.10.20.30',
    '0.0.0.0',
    '169.254.169.254',
    '169.254.1.1',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '64:ff9b::a9fe:a9fe',
  ])('treats %s as never sendable', (address) => {
    expect(classifyAddress(address)).toBe('blocked');
  });

  it.each([
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '100.64.0.1',
    '198.18.0.1',
    '192.0.0.8',
    'fc00::1',
    'fd12:3456::1',
    '2001:db8::1',
  ])('treats %s as private (allowlist required)', (address) => {
    expect(classifyAddress(address)).toBe('private');
  });

  it.each([
    '8.8.8.8',
    '93.184.216.34',
    '172.15.255.255',
    '172.32.0.1',
    '2606:4700:4700::1111',
    '::ffff:8.8.8.8',
  ])('treats %s as public', (address) => {
    expect(classifyAddress(address)).toBe('public');
  });

  it('returns null for a hostname, not a guess', () => {
    expect(classifyAddress('siem.example.com')).toBeNull();
    expect(classifyAddress('10.0.0.256')).toBeNull();
  });
});

describe('audit webhook target policy: url rules', () => {
  it('requires https unless the risk exception is switched on', () => {
    expect(evaluateAuditWebhookUrl('http://siem.example/hook', strictPolicy)).toEqual({
      ok: false,
      code: auditWebhookTargetErrorCodes.insecureTransport,
    });
    expect(evaluateAuditWebhookUrl('http://siem.example/hook', policy('', true))).toMatchObject({ ok: true });
    expect(evaluateAuditWebhookUrl('https://siem.example/hook', strictPolicy)).toMatchObject({
      ok: true,
      hostname: 'siem.example',
      port: 443,
      secure: true,
    });
    expect(evaluateAuditWebhookUrl('https://siem.example:8443/hook', strictPolicy)).toMatchObject({
      port: 8443,
    });
  });

  it('refuses credentials, other schemes and unparseable values', () => {
    for (const url of ['ftp://siem.example/hook', 'https://user:pw@siem.example', 'not a url', 'https://']) {
      expect(evaluateAuditWebhookUrl(url, strictPolicy)).toEqual({
        ok: false,
        code: auditWebhookTargetErrorCodes.invalidUrl,
      });
    }
  });

  it('refuses a literal metadata or loopback address even with a wide allowlist', () => {
    for (const url of [
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1:9200/',
      'https://[::1]/',
      'https://[::ffff:169.254.169.254]/',
    ]) {
      expect(evaluateAuditWebhookUrl(url, policy('0.0.0.0/0,::/0'))).toEqual({
        ok: false,
        code: auditWebhookTargetErrorCodes.blockedTarget,
      });
    }
  });

  it('allows a private literal only when a CIDR entry covers it', () => {
    expect(evaluateAuditWebhookUrl('https://10.20.0.5/hook', strictPolicy)).toEqual({
      ok: false,
      code: auditWebhookTargetErrorCodes.blockedTarget,
    });
    expect(evaluateAuditWebhookUrl('https://10.20.0.5/hook', policy('10.0.0.0/8'))).toMatchObject({
      ok: true,
      literal: { address: '10.20.0.5', family: 4 },
    });
    expect(evaluateAuditWebhookUrl('https://10.20.0.5/hook', policy('10.21.0.0/16'))).toEqual({
      ok: false,
      code: auditWebhookTargetErrorCodes.blockedTarget,
    });
  });
});

describe('audit webhook target policy: allowlist', () => {
  it('parses hosts, wildcards and CIDR blocks, and drops anything else', () => {
    const parsed = parseAuditWebhookAllowlist(
      'SIEM.internal.example,\n*.collectors.example 10.0.0.0/8, fd00::/8 ; https://bad.example/x 10.0.0.0/33',
    );
    expect(parsed.hosts).toEqual(['siem.internal.example', '*.collectors.example']);
    expect(parsed.ranges).toEqual([
      { address: '10.0.0.0', prefix: 8 },
      { address: 'fd00::', prefix: 8 },
    ]);
  });

  it('matches hosts exactly and wildcards by suffix only', () => {
    const allowlist = parseAuditWebhookAllowlist('siem.example, *.collectors.example');
    expect(isAllowlistedHost('siem.example', allowlist)).toBe(true);
    expect(isAllowlistedHost('SIEM.Example.', allowlist)).toBe(true);
    expect(isAllowlistedHost('evil-siem.example', allowlist)).toBe(false);
    expect(isAllowlistedHost('eu.collectors.example', allowlist)).toBe(true);
    expect(isAllowlistedHost('collectors.example', allowlist)).toBe(false);
  });

  it('matches addresses inside a CIDR of the same family only', () => {
    const allowlist = parseAuditWebhookAllowlist('10.0.0.0/8, fd00::/8');
    expect(isAllowlistedAddress('10.9.9.9', allowlist)).toBe(true);
    expect(isAllowlistedAddress('11.9.9.9', allowlist)).toBe(false);
    expect(isAllowlistedAddress('fd12::5', allowlist)).toBe(true);
    expect(isAllowlistedAddress('::ffff:10.9.9.9', allowlist)).toBe(false);
  });
});

describe('audit webhook target policy: resolution and pinning', () => {
  it('pins the first validated address for the connection', async () => {
    const result = await resolveAuditWebhookTarget({
      url: 'https://siem.example/hook',
      policy: strictPolicy,
      resolve: resolvingTo(answer('93.184.216.34'), answer('93.184.216.35')),
    });
    expect(result).toMatchObject({ ok: true, address: '93.184.216.34', family: 4, hostname: 'siem.example' });
  });

  it('refuses a hostname whose answer set contains any forbidden address (rebinding)', async () => {
    for (const forbidden of ['127.0.0.1', '169.254.169.254', '10.0.0.5', '::1']) {
      const result = await resolveAuditWebhookTarget({
        url: 'https://rebind.example/hook',
        policy: strictPolicy,
        resolve: resolvingTo(answer('93.184.216.34'), answer(forbidden, forbidden.includes(':') ? 6 : 4)),
      });
      expect(result).toEqual({ ok: false, code: auditWebhookTargetErrorCodes.blockedTarget });
    }
  });

  it('allows a private host when the operator allowlisted the name', async () => {
    const result = await resolveAuditWebhookTarget({
      url: 'https://siem.internal.example/hook',
      policy: policy('siem.internal.example'),
      resolve: resolvingTo(answer('10.20.0.5')),
    });
    expect(result).toMatchObject({ ok: true, address: '10.20.0.5' });
  });

  it('allows a private host when the operator allowlisted its range', async () => {
    const result = await resolveAuditWebhookTarget({
      url: 'https://collector.example/hook',
      policy: policy('10.0.0.0/8'),
      resolve: resolvingTo(answer('10.20.0.5')),
    });
    expect(result).toMatchObject({ ok: true, address: '10.20.0.5' });
  });

  it('never lets the allowlist open the metadata service', async () => {
    const result = await resolveAuditWebhookTarget({
      url: 'https://collector.example/hook',
      policy: policy('collector.example, 169.254.0.0/16'),
      resolve: resolvingTo(answer('169.254.169.254')),
    });
    expect(result).toEqual({ ok: false, code: auditWebhookTargetErrorCodes.blockedTarget });
  });

  it('reports DNS failure instead of sending anywhere', async () => {
    const failing = async () => {
      throw new Error('ENOTFOUND');
    };
    await expect(
      resolveAuditWebhookTarget({ url: 'https://siem.example/hook', policy: strictPolicy, resolve: failing }),
    ).resolves.toEqual({ ok: false, code: auditWebhookTargetErrorCodes.dnsFailure });
    await expect(
      resolveAuditWebhookTarget({ url: 'https://siem.example/hook', policy: strictPolicy, resolve: resolvingTo() }),
    ).resolves.toEqual({ ok: false, code: auditWebhookTargetErrorCodes.dnsFailure });
  });

  it('refuses an answer that is not an address at all', async () => {
    const result = await resolveAuditWebhookTarget({
      url: 'https://siem.example/hook',
      policy: strictPolicy,
      resolve: resolvingTo(answer('not-an-ip')),
    });
    expect(result).toEqual({ ok: false, code: auditWebhookTargetErrorCodes.blockedTarget });
  });
});

describe('audit webhook settings: the policy is configurable, not implicit', () => {
  const byKey = (key: string) => securityAuditWebhookSettings.find((entry) => entry.key === key);

  it('ships plaintext http off by default', () => {
    const definition = byKey(settingKeys.privateSecurityAuditWebhookAllowInsecureHttp);
    expect(definition).toMatchObject({ valueType: 'boolean', defaultValue: false, visibility: 'private' });
  });

  it('ships an empty allowlist, so public-only is the default', () => {
    const definition = byKey(settingKeys.privateSecurityAuditWebhookAllowedTargets);
    expect(definition).toMatchObject({ valueType: 'string', defaultValue: '' });
  });

  it('rejects allowlist entries that are URLs, ports or prefixes out of range', () => {
    const definition = byKey(settingKeys.privateSecurityAuditWebhookAllowedTargets);
    const assertValue = definition?.assertValue;
    expect(assertValue).toBeDefined();
    const accept = (value: string) => assertValue?.(value);
    expect(() => accept('siem.example, 10.0.0.0/8, *.collectors.example')).not.toThrow();
    expect(() => accept('https://siem.example/hook')).toThrow(/hostnames/);
    expect(() => accept('siem.example:8443')).toThrow(/hostnames/);
    expect(() => accept('10.0.0.0/33')).toThrow(/hostnames/);
    expect(() => accept(Array.from({ length: 33 }, (_, index) => `h${index}.example`).join(','))).toThrow(
      /at most 32/,
    );
  });

  it('keeps the URL setting syntax-only, because egress policy is decided at send time', () => {
    const definition = byKey(settingKeys.privateSecurityAuditWebhookUrl);
    expect(() => definition?.assertValue?.('https://siem.example/hook')).not.toThrow();
    expect(() => definition?.assertValue?.('http://siem.example/hook')).not.toThrow();
    expect(() => definition?.assertValue?.('ftp://siem.example/hook')).toThrow(/http or https/);
    expect(() => definition?.assertValue?.('https://user:pw@siem.example')).toThrow(/user name or password/);
  });
});
