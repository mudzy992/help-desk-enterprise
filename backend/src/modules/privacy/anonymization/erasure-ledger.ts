import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { kdfLabels } from '../../../common/crypto/kdf-labels';
import { readExplicitSecret } from '../../../common/security/read-explicit-secret';
import { readMfaEncryptionKey } from '../../authentication/security/mfa-secret-cipher';
import { resolveUploadRoot } from '../../tickets/attachments/resolve-upload-root';

export const PRIVACY_ERASURE_LEDGER = Symbol('PRIVACY_ERASURE_LEDGER');

const genesisMac = '0'.repeat(64);
/** A writer that dies holding the lock must not block the ledger forever. */
export const ledgerLockStaleMs = 30_000;
export const ledgerLockTimeoutMs = 5_000;
const lockRetryMs = 25;

/**
 * Paket 2.6 (§12): append-only ledger of completed anonymizations, kept outside
 * the database (uploads volume, `privacy-ledger/erasures.jsonl`).
 *
 * W3.53 (`BA-privacy-10`): the file is now an **authenticated chain**, not just a
 * list of lines.
 *
 *  - every entry carries `seq`, `prev` (the previous entry's MAC) and `mac`
 *    (HMAC-SHA256 of the entry, `prev` and `seq` included), so a line that is
 *    edited, reordered, inserted or removed is detectable — including after a
 *    database restore, which is the only situation this file exists for;
 *  - appends take an exclusive lock, read the chain, refuse to extend a broken
 *    one, write the line in one `write` and `fsync` it (plus the directory when
 *    the file is new). A torn tail is therefore a *detected* state, never a
 *    silently accepted entry;
 *  - the same erasure cannot be appended twice: a resumed saga or a concurrent
 *    worker finds its `erasureId` already in the chain and appends nothing.
 *
 * Entries written before W3.53 (`v: 1`) stay readable. They carry no MAC, so they
 * cannot be verified; the first `v: 2` entry anchors itself to the SHA-256 of the
 * last legacy line, and `verify()` reports how many lines are unauthenticated.
 */
export type ErasureLedgerEntry = {
  readonly v: 1 | 2;
  readonly erasureId: string;
  readonly userId: string;
  readonly pseudonym: string;
  readonly tombstones: readonly string[];
  readonly deleteOwnAttachments: boolean;
  readonly requestedByUserId: string | null;
  readonly completedAt: string;
};

export type ErasureLedgerRecord = ErasureLedgerEntry & {
  readonly v: 2;
  readonly seq: number;
  readonly prev: string;
  readonly mac: string;
};

export type ErasureLedgerVerification = {
  readonly entries: readonly ErasureLedgerEntry[];
  readonly legacy: number;
  readonly invalidLines: number;
  /** False when no MAC key is configured: the chain cannot be checked at all. */
  readonly authenticated: boolean;
  readonly broken: { readonly seq: number | null; readonly reason: 'mac' | 'link' | 'sequence' | 'invalid' } | null;
  readonly head: { readonly seq: number; readonly mac: string } | null;
};

export type ErasureLedgerAppendResult = {
  readonly appended: boolean;
  readonly seq?: number;
  readonly reason?: 'duplicate' | 'key_missing';
};

export class ErasureLedgerBrokenError extends Error {
  constructor(readonly detail: { readonly seq: number | null; readonly reason: string }) {
    super(`privacy ledger is broken (seq=${detail.seq ?? '?'} reason=${detail.reason}); refusing to append`);
    this.name = ErasureLedgerBrokenError.name;
  }
}

export class ErasureLedgerLockedError extends Error {
  constructor(file: string) {
    super(`privacy ledger is locked by another writer (${file})`);
    this.name = ErasureLedgerLockedError.name;
  }
}

/**
 * `PRIVACY_LEDGER_KEY` when set, otherwise one derived from `MFA_ENCRYPTION_KEY`
 * (the same fallback the tombstone key uses). `null` means the installation has
 * neither: the ledger keeps working in legacy `v: 1` mode and every read says so.
 */
export function readLedgerKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const explicit = readExplicitSecret(env.PRIVACY_LEDGER_KEY);
  if (explicit !== null) return explicit.bytes;
  const mfaKey = readMfaEncryptionKey(env.MFA_ENCRYPTION_KEY);
  if (mfaKey === null) return null;
  return createHash('sha256').update(kdfLabels.privacyLedger).update(mfaKey).digest();
}

type ParsedLine =
  | { readonly kind: 'v2'; readonly record: ErasureLedgerRecord }
  | { readonly kind: 'v1'; readonly entry: ErasureLedgerEntry; readonly anchor: string }
  | { readonly kind: 'invalid' };

export class ErasureLedger {
  private readonly key: Buffer | null;

  constructor(
    private readonly file: string = path.join(resolveUploadRoot(), 'privacy-ledger', 'erasures.jsonl'),
    key: Buffer | null = readLedgerKey(),
  ) {
    this.key = key;
  }

  get location(): string {
    return this.file;
  }

  /** True when new entries are written as an authenticated `v: 2` chain. */
  get authenticated(): boolean {
    return this.key !== null;
  }

  /**
   * Appends one erasure. The chain is read and verified first, so a ledger with a
   * torn or edited tail is never extended; the caller (the saga) sees an error and
   * retries after an operator has looked at it.
   */
  async append(entry: ErasureLedgerEntry): Promise<ErasureLedgerAppendResult> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    return this.withLock(async () => {
      const raw = await this.readRaw();
      const parsed = this.parse(raw);
      const verification = this.verifyParsed(parsed);
      if (verification.broken !== null) {
        throw new ErasureLedgerBrokenError(verification.broken);
      }
      // The chain continues from the last authenticated MAC, or, when the file
      // still ends with legacy lines, from the hash of that legacy tail.
      const anchor = verification.head?.mac ?? verification.anchor;
      const existing = verification.entries.find((candidate) => candidate.erasureId === entry.erasureId);
      if (existing !== undefined) {
        const record = parsed.find(
          (line): line is Extract<ParsedLine, { kind: 'v2' }> =>
            line.kind === 'v2' && line.record.erasureId === entry.erasureId,
        );
        return { appended: false, reason: 'duplicate', ...(record === undefined ? {} : { seq: record.record.seq }) };
      }
      const base: ErasureLedgerEntry = {
        v: 2,
        erasureId: entry.erasureId,
        userId: entry.userId,
        pseudonym: entry.pseudonym,
        tombstones: [...entry.tombstones],
        deleteOwnAttachments: entry.deleteOwnAttachments,
        requestedByUserId: entry.requestedByUserId,
        completedAt: entry.completedAt,
      };
      const line =
        this.key === null
          ? `${JSON.stringify({ ...base, v: 1 })}\n`
          : `${JSON.stringify(this.seal(base, verification.head?.seq ?? 0, anchor))}\n`;
      await this.writeLine(line, raw.length === 0);
      return this.key === null
        ? { appended: true, reason: 'key_missing' }
        : { appended: true, seq: (verification.head?.seq ?? 0) + 1 };
    });
  }

  /** Valid entries in order; broken lines (e.g. a torn last write) are reported, not fatal. */
  async read(): Promise<{ readonly entries: ErasureLedgerEntry[]; readonly invalidLines: number }> {
    const verification = await this.verify();
    return { entries: [...verification.entries], invalidLines: verification.invalidLines };
  }

  /**
   * Recomputes the whole chain: sequence numbers, `prev` links and MACs. A single
   * edited, inserted, removed or reordered line is reported at its position.
   */
  async verify(): Promise<ErasureLedgerVerification> {
    const raw = await this.readRaw();
    const { anchor: _anchor, ...verification } = this.verifyParsed(this.parse(raw));
    return verification;
  }

  private seal(entry: ErasureLedgerEntry, headSeq: number, prev: string): ErasureLedgerRecord {
    const seq = headSeq + 1;
    const body = {
      v: 2 as const,
      seq,
      prev,
      erasure_id: entry.erasureId,
      user_id: entry.userId,
      pseudonym: entry.pseudonym,
      tombstones: [...entry.tombstones],
      delete_own_attachments: entry.deleteOwnAttachments,
      requested_by_user_id: entry.requestedByUserId,
      completed_at: entry.completedAt,
    };
    const mac = this.mac(body);
    return {
      v: 2,
      seq,
      prev,
      mac,
      erasureId: entry.erasureId,
      userId: entry.userId,
      pseudonym: entry.pseudonym,
      tombstones: [...entry.tombstones],
      deleteOwnAttachments: entry.deleteOwnAttachments,
      requestedByUserId: entry.requestedByUserId,
      completedAt: entry.completedAt,
    };
  }

  private mac(body: Record<string, unknown>): string {
    // The MAC covers every field, including `seq` and `prev`, in a fixed order.
    return createHmac('sha256', this.key as Buffer).update(JSON.stringify(body)).digest('hex');
  }

  private verifyParsed(parsed: readonly ParsedLine[]): ErasureLedgerVerification & { readonly anchor: string } {
    const entries: ErasureLedgerEntry[] = [];
    let legacy = 0;
    let invalidLines = 0;
    let broken: ErasureLedgerVerification['broken'] = null;
    let head: { seq: number; mac: string } | null = null;
    // The first v2 entry anchors to the last legacy line so removing that tail is visible.
    let legacyAnchor = genesisMac;

    for (const line of parsed) {
      if (line.kind === 'invalid') {
        invalidLines += 1;
        broken ??= { seq: null, reason: 'invalid' };
        continue;
      }
      if (line.kind === 'v1') {
        legacy += 1;
        legacyAnchor = line.anchor;
        entries.push(line.entry);
        continue;
      }
      const record = line.record;
      const expectedPrev = head?.mac ?? legacyAnchor;
      if (this.key === null) {
        // Without a key there is nothing to recompute: the chain is unverifiable,
        // not verified. Entries stay readable, and `authenticated` says so.
        head = { seq: record.seq, mac: record.mac };
        entries.push(record);
        continue;
      }
      if (record.prev !== expectedPrev) {
        broken ??= { seq: record.seq, reason: 'link' };
      } else if (head !== null && record.seq !== head.seq + 1) {
        broken ??= { seq: record.seq, reason: 'sequence' };
      }
      const recomputed = this.mac({
        v: 2,
        seq: record.seq,
        prev: record.prev,
        erasure_id: record.erasureId,
        user_id: record.userId,
        pseudonym: record.pseudonym,
        tombstones: [...record.tombstones],
        delete_own_attachments: record.deleteOwnAttachments,
        requested_by_user_id: record.requestedByUserId,
        completed_at: record.completedAt,
      });
      if (!sameMac(recomputed, record.mac)) {
        broken ??= { seq: record.seq, reason: 'mac' };
      }
      head = { seq: record.seq, mac: record.mac };
      entries.push(record);
    }

    return {
      entries,
      legacy,
      invalidLines,
      authenticated: this.key !== null,
      broken,
      head,
      anchor: head?.mac ?? legacyAnchor,
    };
  }

  private parse(raw: string): ParsedLine[] {
    const lines: ParsedLine[] = [];
    for (const [index, line] of raw.split('\n').entries()) {
      if (line.trim().length === 0) continue;
      lines.push(this.parseLine(line, index));
    }
    return lines;
  }

  private parseLine(line: string, index: number): ParsedLine {
    let value: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) return { kind: 'invalid' };
      value = parsed as Record<string, unknown>;
    } catch {
      return { kind: 'invalid' };
    }
    const entry = readEntry(value);
    if (entry === null) return { kind: 'invalid' };
    if (value.v === 2) {
      const seq = value.seq;
      const prev = value.prev;
      const mac = value.mac;
      if (
        typeof seq !== 'number' ||
        !Number.isInteger(seq) ||
        seq < 1 ||
        typeof prev !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(prev) ||
        typeof mac !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(mac)
      ) {
        // A v2 line without its chain fields is not a v1 line: it is damage.
        return { kind: 'invalid' };
      }
      return { kind: 'v2', record: { ...entry, v: 2, seq, prev, mac } };
    }
    if (value.v !== 1) return { kind: 'invalid' };
    return {
      kind: 'v1',
      entry: { ...entry, v: 1 },
      anchor: createHash('sha256').update(`${index}:${line}`).digest('hex'),
    };
  }

  private async readRaw(): Promise<string> {
    return readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
  }

  private async writeLine(line: string, created: boolean): Promise<void> {
    const handle = await open(this.file, 'a', 0o600);
    try {
      await handle.appendFile(line, 'utf8');
      // Durability, not politeness: the entry must survive the crash that the
      // database restore is recovering from.
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (created) await fsyncDirectory(path.dirname(this.file));
  }

  private async withLock<T>(run: () => Promise<T>): Promise<T> {
    const lockPath = `${this.file}.lock`;
    const deadline = Date.now() + ledgerLockTimeoutMs;
    for (;;) {
      try {
        const handle = await open(lockPath, 'wx', 0o600);
        try {
          await handle.writeFile(`${process.pid}:${Date.now()}`, 'utf8');
          await handle.sync().catch(() => undefined);
        } finally {
          await handle.close();
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const info = await stat(lockPath).catch(() => null);
        if (info !== null && Date.now() - info.mtimeMs > ledgerLockStaleMs) {
          // The writer that held this lock is gone; take it over.
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
        if (Date.now() > deadline) throw new ErasureLedgerLockedError(this.file);
        await new Promise((resolve) => setTimeout(resolve, lockRetryMs));
      }
    }
    try {
      return await run();
    } finally {
      await unlink(lockPath).catch(() => undefined);
    }
  }
}

function readEntry(value: Record<string, unknown>): ErasureLedgerEntry | null {
  if (
    typeof value.erasureId !== 'string' ||
    typeof value.userId !== 'string' ||
    typeof value.pseudonym !== 'string'
  ) {
    return null;
  }
  return {
    v: value.v === 2 ? 2 : 1,
    erasureId: value.erasureId,
    userId: value.userId,
    pseudonym: value.pseudonym,
    tombstones: Array.isArray(value.tombstones)
      ? value.tombstones.filter((item): item is string => typeof item === 'string')
      : [],
    deleteOwnAttachments: value.deleteOwnAttachments === true,
    requestedByUserId: typeof value.requestedByUserId === 'string' ? value.requestedByUserId : null,
    completedAt: typeof value.completedAt === 'string' ? value.completedAt : '',
  };
}

function sameMac(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, 'hex');
  const right = Buffer.from(actual, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

async function fsyncDirectory(directory: string): Promise<void> {
  // A directory fsync makes the new file's entry durable; not every platform
  // allows opening a directory, and a failure here must not fail the erasure.
  const handle = await open(directory, 'r').catch(() => null);
  if (handle === null) return;
  try {
    await handle.sync();
  } catch {
    /* best effort */
  } finally {
    await handle.close();
  }
}
