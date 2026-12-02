/**
 * W3.21 (`BA-security-audit-webhook-03`): where the audit export is allowed to
 * connect.
 *
 * The export posts a global, security-sensitive payload from the server. Before
 * this policy the only check was "scheme is http or https and the URL has no
 * credentials", so the address was whatever the settings row said — including
 * `http://127.0.0.1:6379/`, `http://169.254.169.254/latest/meta-data/` or an
 * internal admin plane. HMAC signs the body; it does not stop the request from
 * being *sent*, and it does not make plaintext confidential.
 *
 * The rules, in order:
 *
 * 1. scheme: `https` unless the operator switched on the documented plaintext
 *    risk exception; no credentials in the URL;
 * 2. address class: loopback, link-local (which includes every cloud metadata
 *    endpoint), unspecified and multicast are **never** sendable — not even when
 *    allowlisted, because no SIEM lives there and the allowlist should not be
 *    able to open the metadata service;
 * 3. private ranges (RFC 1918, CGNAT, ULA, …) and any hostname are sendable only
 *    when the operator allowlisted the exact host or a CIDR covering the
 *    address;
 * 4. the hostname is resolved once, **every** answer must pass, and the winning
 *    address is pinned for the connection — so a second DNS answer cannot move
 *    the socket (rebinding).
 *
 * Kept free of network I/O: the resolver is injected, the decisions are pure and
 * the whole matrix is testable without a socket.
 */

export const auditWebhookTargetErrorCodes = {
  invalidUrl: 'INVALID_URL',
  insecureTransport: 'INSECURE_HTTP',
  blockedTarget: 'BLOCKED_TARGET',
  dnsFailure: 'DNS_FAILED',
} as const;

export type AuditWebhookTargetErrorCode =
  (typeof auditWebhookTargetErrorCodes)[keyof typeof auditWebhookTargetErrorCodes];

export type AuditWebhookTargetPolicy = {
  /** The documented risk exception: plaintext `http:` becomes sendable. */
  readonly allowInsecureHttp: boolean;
  /** Comma/newline separated hostnames or CIDR blocks; empty means "public only". */
  readonly allowedTargets: string;
};

export type AuditWebhookAddress = {
  readonly address: string;
  readonly family: 4 | 6;
};

export type AuditWebhookResolver = (
  hostname: string,
) => Promise<readonly AuditWebhookAddress[]>;

export type AuditWebhookUrlDecision =
  | {
      readonly ok: true;
      readonly url: URL;
      readonly hostname: string;
      readonly port: number;
      readonly secure: boolean;
      /** Set when the URL names a literal address instead of a hostname. */
      readonly literal: AuditWebhookAddress | null;
    }
  | { readonly ok: false; readonly code: AuditWebhookTargetErrorCode };

export type AuditWebhookTargetDecision =
  | {
      readonly ok: true;
      readonly url: URL;
      readonly hostname: string;
      readonly port: number;
      readonly secure: boolean;
      /** The address the socket is pinned to. */
      readonly address: string;
      readonly family: 4 | 6;
    }
  | { readonly ok: false; readonly code: AuditWebhookTargetErrorCode };

export type AddressClass = 'public' | 'private' | 'blocked';

type Ipv4Range = {
  readonly bytes: readonly [number, number, number, number];
  readonly prefix: number;
  readonly kind: Exclude<AddressClass, 'public'>;
};

/** Loopback, link-local (metadata), unspecified, multicast, reserved. Never sendable. */
const ipv4Ranges: readonly Ipv4Range[] = [
  { bytes: [0, 0, 0, 0], prefix: 8, kind: 'blocked' },
  { bytes: [127, 0, 0, 0], prefix: 8, kind: 'blocked' },
  { bytes: [169, 254, 0, 0], prefix: 16, kind: 'blocked' },
  { bytes: [224, 0, 0, 0], prefix: 4, kind: 'blocked' },
  { bytes: [240, 0, 0, 0], prefix: 4, kind: 'blocked' },
  { bytes: [10, 0, 0, 0], prefix: 8, kind: 'private' },
  { bytes: [172, 16, 0, 0], prefix: 12, kind: 'private' },
  { bytes: [192, 168, 0, 0], prefix: 16, kind: 'private' },
  { bytes: [100, 64, 0, 0], prefix: 10, kind: 'private' },
  { bytes: [192, 0, 0, 0], prefix: 24, kind: 'private' },
  { bytes: [198, 18, 0, 0], prefix: 15, kind: 'private' },
];

type Ipv6Range = {
  readonly groups: readonly number[];
  readonly prefix: number;
  readonly kind: Exclude<AddressClass, 'public'>;
};

const ipv6Ranges: readonly Ipv6Range[] = [
  { groups: [0, 0, 0, 0, 0, 0, 0, 0], prefix: 128, kind: 'blocked' },
  { groups: [0, 0, 0, 0, 0, 0, 0, 1], prefix: 128, kind: 'blocked' },
  { groups: [0xfe80, 0, 0, 0, 0, 0, 0, 0], prefix: 10, kind: 'blocked' },
  { groups: [0xff00, 0, 0, 0, 0, 0, 0, 0], prefix: 8, kind: 'blocked' },
  { groups: [0xfc00, 0, 0, 0, 0, 0, 0, 0], prefix: 7, kind: 'private' },
  { groups: [0x2001, 0x0db8, 0, 0, 0, 0, 0, 0], prefix: 32, kind: 'private' },
  { groups: [0x0100, 0, 0, 0, 0, 0, 0, 0], prefix: 64, kind: 'private' },
];

export function parseIpv4(value: string): readonly [number, number, number, number] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    bytes.push(byte);
  }
  return [bytes[0], bytes[1], bytes[2], bytes[3]];
}

export function parseIpv6(value: string): readonly number[] | null {
  let text = value;
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (!text.includes(':')) return null;

  const dotted = /^(.*:)((?:\d{1,3}\.){3}\d{1,3})$/u.exec(text);
  if (dotted !== null) {
    const v4 = parseIpv4(dotted[2]);
    if (v4 === null) return null;
    text = `${dotted[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/iu.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const left = parseGroups(halves[0]);
  const right = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (left === null || right === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/** `::ffff:10.0.0.1` and the NAT64 prefix are the same bytes in another shape. */
function embeddedIpv4(groups: readonly number[]): readonly [number, number, number, number] | null {
  const isMapped =
    groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const isNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups.slice(2, 6).every((group) => group === 0);
  if (!isMapped && !isNat64) return null;
  return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
}

function matchesIpv4(
  bytes: readonly [number, number, number, number],
  range: Ipv4Range,
): boolean {
  const toInt = (value: readonly [number, number, number, number]) =>
    ((value[0] << 24) | (value[1] << 16) | (value[2] << 8) | value[3]) >>> 0;
  const mask = range.prefix === 0 ? 0 : (0xffffffff << (32 - range.prefix)) >>> 0;
  return (toInt(bytes) & mask) === (toInt(range.bytes) & mask);
}

function matchesIpv6(groups: readonly number[], range: Ipv6Range): boolean {
  let remaining = range.prefix;
  for (let index = 0; index < 8 && remaining > 0; index += 1) {
    const bits = Math.min(16, remaining);
    const mask = bits === 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
    if ((groups[index] & mask) !== (range.groups[index] & mask)) return false;
    remaining -= bits;
  }
  return true;
}

/**
 * Classifies an address. `null` means the string is not an IP address at all (a
 * hostname), which callers must resolve before deciding.
 */
export function classifyAddress(value: string): AddressClass | null {
  const v4 = parseIpv4(value);
  if (v4 !== null) {
    for (const range of ipv4Ranges) {
      if (matchesIpv4(v4, range)) return range.kind;
    }
    return 'public';
  }
  const v6 = parseIpv6(value);
  if (v6 === null) return null;
  const mapped = embeddedIpv4(v6);
  if (mapped !== null) return classifyAddress(mapped.join('.'));
  for (const range of ipv6Ranges) {
    if (matchesIpv6(v6, range)) return range.kind;
  }
  return 'public';
}

export type AuditWebhookAllowlist = {
  readonly hosts: readonly string[];
  readonly ranges: readonly { readonly address: string; readonly prefix: number }[];
  readonly entries: readonly string[];
};

const hostPattern = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u;

export function parseAuditWebhookAllowlist(value: string): AuditWebhookAllowlist {
  const entries = value
    .split(/[\s,;]+/u)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
  const hosts: string[] = [];
  const ranges: { address: string; prefix: number }[] = [];
  for (const entry of entries) {
    const cidr = /^(.+)\/(\d{1,3})$/u.exec(entry);
    if (cidr !== null) {
      const address = cidr[1];
      const prefix = Number(cidr[2]);
      const isV4 = parseIpv4(address) !== null;
      const isV6 = parseIpv6(address) !== null;
      const maxPrefix = isV4 ? 32 : isV6 ? 128 : -1;
      if (maxPrefix === -1 || prefix > maxPrefix) continue;
      ranges.push({ address, prefix });
      continue;
    }
    if (hostPattern.test(entry)) hosts.push(entry.replace(/\.$/u, ''));
  }
  return { hosts, ranges, entries };
}

function normalizeHostname(value: string): string {
  return value.replace(/^\[/u, '').replace(/\]$/u, '').replace(/\.$/u, '').toLowerCase();
}

export function isAllowlistedHost(
  hostname: string,
  allowlist: AuditWebhookAllowlist,
): boolean {
  const host = normalizeHostname(hostname);
  return allowlist.hosts.some((entry) => {
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1);
      return host.endsWith(suffix) && host.length > suffix.length;
    }
    return entry === host;
  });
}

export function isAllowlistedAddress(
  address: string,
  allowlist: AuditWebhookAllowlist,
): boolean {
  const v4 = parseIpv4(address);
  const v6 = v4 === null ? parseIpv6(address) : null;
  for (const range of allowlist.ranges) {
    const rangeV4 = parseIpv4(range.address);
    if (v4 !== null && rangeV4 !== null) {
      if (matchesIpv4(v4, { bytes: rangeV4, prefix: range.prefix, kind: 'private' })) {
        return true;
      }
      continue;
    }
    const rangeV6 = parseIpv6(range.address);
    if (v6 !== null && rangeV6 !== null) {
      if (matchesIpv6(v6, { groups: [...rangeV6], prefix: range.prefix, kind: 'private' })) {
        return true;
      }
    }
  }
  return false;
}

export function isValidAuditWebhookUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.username === '' &&
      parsed.password === ''
    );
  } catch {
    return false;
  }
}

export function evaluateAuditWebhookUrl(
  value: string,
  policy: AuditWebhookTargetPolicy,
): AuditWebhookUrlDecision {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, code: auditWebhookTargetErrorCodes.invalidUrl };
  }
  const secure = parsed.protocol === 'https:';
  if (!secure && parsed.protocol !== 'http:') {
    return { ok: false, code: auditWebhookTargetErrorCodes.invalidUrl };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, code: auditWebhookTargetErrorCodes.invalidUrl };
  }
  if (!secure && !policy.allowInsecureHttp) {
    return { ok: false, code: auditWebhookTargetErrorCodes.insecureTransport };
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (hostname === '') {
    return { ok: false, code: auditWebhookTargetErrorCodes.invalidUrl };
  }
  const port = parsed.port === '' ? (secure ? 443 : 80) : Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, code: auditWebhookTargetErrorCodes.invalidUrl };
  }

  const literalV4 = parseIpv4(hostname);
  const literalV6 = literalV4 === null ? parseIpv6(hostname) : null;
  const literal: AuditWebhookAddress | null =
    literalV4 !== null
      ? { address: hostname, family: 4 }
      : literalV6 !== null
        ? { address: hostname, family: 6 }
        : null;

  if (literal !== null) {
    const verdict = decideAddress(literal.address, hostname, policy);
    if (!verdict.ok) return verdict;
  }

  return { ok: true, url: parsed, hostname, port, secure, literal };
}

function decideAddress(
  address: string,
  hostname: string,
  policy: AuditWebhookTargetPolicy,
): { readonly ok: true } | { readonly ok: false; readonly code: AuditWebhookTargetErrorCode } {
  const allowlist = parseAuditWebhookAllowlist(policy.allowedTargets);
  const kind = classifyAddress(address);
  if (kind === 'blocked') {
    // Never, even when a CIDR entry would cover it: the metadata service and the
    // loopback interface are not SIEM collectors.
    return { ok: false, code: auditWebhookTargetErrorCodes.blockedTarget };
  }
  if (kind === null) {
    // A resolver answered with something that is not an address; nothing good
    // comes from connecting to it.
    return { ok: false, code: auditWebhookTargetErrorCodes.blockedTarget };
  }
  if (kind === 'private') {
    const allowlisted =
      isAllowlistedAddress(address, allowlist) || isAllowlistedHost(hostname, allowlist);
    if (!allowlisted) {
      return { ok: false, code: auditWebhookTargetErrorCodes.blockedTarget };
    }
  }
  return { ok: true };
}

/** Default resolver: every A/AAAA answer, never one at a time. */
export async function nodeAuditWebhookResolver(
  hostname: string,
): Promise<readonly AuditWebhookAddress[]> {
  const { lookup } = await import('node:dns/promises');
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => ({
    address: answer.address,
    family: answer.family === 6 ? 6 : 4,
  }));
}

/**
 * Resolves and validates the target once. Every answer must pass — an attacker
 * who can answer with one public and one private address does not get to pick
 * which one the socket uses.
 */
export async function resolveAuditWebhookTarget(input: {
  readonly url: string;
  readonly policy: AuditWebhookTargetPolicy;
  readonly resolve: AuditWebhookResolver;
}): Promise<AuditWebhookTargetDecision> {
  const decision = evaluateAuditWebhookUrl(input.url, input.policy);
  if (!decision.ok) return decision;
  if (decision.literal !== null) {
    const verdict = decideAddress(decision.literal.address, decision.hostname, input.policy);
    if (!verdict.ok) return verdict;
    return {
      ok: true,
      url: decision.url,
      hostname: decision.hostname,
      port: decision.port,
      secure: decision.secure,
      address: decision.literal.address,
      family: decision.literal.family,
    };
  }

  let answers: readonly AuditWebhookAddress[];
  try {
    answers = await input.resolve(decision.hostname);
  } catch {
    return { ok: false, code: auditWebhookTargetErrorCodes.dnsFailure };
  }
  if (answers.length === 0) {
    return { ok: false, code: auditWebhookTargetErrorCodes.dnsFailure };
  }
  for (const answer of answers) {
    const verdict = decideAddress(answer.address, decision.hostname, input.policy);
    if (!verdict.ok) return verdict;
  }
  const pinned = answers[0];
  return {
    ok: true,
    url: decision.url,
    hostname: decision.hostname,
    port: decision.port,
    secure: decision.secure,
    address: pinned.address,
    family: pinned.family,
  };
}
