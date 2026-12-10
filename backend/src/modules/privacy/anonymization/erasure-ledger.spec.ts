import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ErasureLedger,
  ErasureLedgerBrokenError,
  ledgerLockStaleMs,
  readLedgerKey,
  type ErasureLedgerEntry,
} from './erasure-ledger';

/*
  W3.53 (`BA-privacy-10`): the ledger is the only record of an erasure that
  survives a database restore. These tests are about the properties DR depends
  on: authenticity (a MAC chain), crash safety (a torn tail is detected, never
  extended) and concurrency (two workers never interleave or duplicate).
*/

const key = Buffer.from('ledger-test-key-0123456789abcdef', 'utf8');

const entry = (id: string, over: Partial<ErasureLedgerEntry> = {}): ErasureLedgerEntry => ({
  v: 1,
  erasureId: id,
  userId: `user-${id}`,
  pseudonym: `Bivši korisnik #${id}`,
  tombstones: ['t1'],
  deleteOwnAttachments: false,
  requestedByUserId: 'admin-1',
  completedAt: '2027-01-16T10:00:00.000Z',
  ...over,
});

const temporaryFile = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'erasure-ledger-'));
  return path.join(directory, 'privacy-ledger', 'erasures.jsonl');
};

describe('ErasureLedger chain (W3.53)', () => {
  const files: string[] = [];
  const file = (): string => {
    const value = temporaryFile();
    files.push(path.dirname(path.dirname(value)));
    return value;
  };

  afterAll(() => {
    for (const directory of files) rmSync(directory, { recursive: true, force: true });
  });

  it('writes a MAC chain that verifies end to end', async () => {
    const ledger = new ErasureLedger(file(), key);
    expect(await ledger.append(entry('e1'))).toEqual({ appended: true, seq: 1 });
    expect(await ledger.append(entry('e2'))).toEqual({ appended: true, seq: 2 });

    const verification = await ledger.verify();
    expect(verification.authenticated).toBe(true);
    expect(verification.broken).toBeNull();
    expect(verification.legacy).toBe(0);
    expect(verification.head).toMatchObject({ seq: 2 });
    expect(verification.entries.map((row) => row.erasureId)).toEqual(['e1', 'e2']);

    const lines = readFileSync(ledger.location, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ v: 2, seq: 1, prev: '0'.repeat(64) });
    expect(lines[1].prev).toBe(lines[0].mac);
    // The MAC covers every field: recompute the first one by hand.
    const body = {
      v: 2,
      seq: 1,
      prev: '0'.repeat(64),
      erasure_id: 'e1',
      user_id: 'user-e1',
      pseudonym: 'Bivši korisnik #e1',
      tombstones: ['t1'],
      delete_own_attachments: false,
      requested_by_user_id: 'admin-1',
      completed_at: '2027-01-16T10:00:00.000Z',
    };
    const mac = createHmac('sha256', key).update(JSON.stringify(body)).digest('hex');
    expect(lines[0].mac).toBe(mac);
  });

  it('detects an edited entry', async () => {
    const ledger = new ErasureLedger(file(), key);
    await ledger.append(entry('e1'));
    await ledger.append(entry('e2'));
    const lines = readFileSync(ledger.location, 'utf8').trim().split('\n');
    const tampered = JSON.parse(lines[1]);
    tampered.pseudonym = 'Neko drugi';
    writeFileSync(ledger.location, `${lines[0]}\n${JSON.stringify(tampered)}\n`);

    const verification = await ledger.verify();
    expect(verification.broken).toEqual({ seq: 2, reason: 'mac' });
    // A broken chain is never extended: the saga gets an error and retries later.
    await expect(ledger.append(entry('e3'))).rejects.toBeInstanceOf(ErasureLedgerBrokenError);
  });

  it('detects a removed entry as a link break, and a reordered one as a sequence break', async () => {
    const ledger = new ErasureLedger(file(), key);
    for (const id of ['e1', 'e2', 'e3']) await ledger.append(entry(id));
    const lines = readFileSync(ledger.location, 'utf8').trim().split('\n');

    writeFileSync(ledger.location, `${lines[0]}\n${lines[2]}\n`);
    expect((await ledger.verify()).broken).toEqual({ seq: 3, reason: 'link' });

    writeFileSync(ledger.location, `${lines[1]}\n${lines[0]}\n${lines[2]}\n`);
    expect((await ledger.verify()).broken).not.toBeNull();
  });

  it('counts a torn tail as invalid and refuses to append on top of it', async () => {
    const ledger = new ErasureLedger(file(), key);
    await ledger.append(entry('e1'));
    appendFileSync(ledger.location, '{"v":2,"seq":2,"prev":"');

    const verification = await ledger.verify();
    expect(verification.invalidLines).toBe(1);
    expect(verification.broken).toEqual({ seq: null, reason: 'invalid' });
    await expect(ledger.append(entry('e2'))).rejects.toBeInstanceOf(ErasureLedgerBrokenError);
  });

  it('appends each erasure exactly once, even when the saga retries', async () => {
    const ledger = new ErasureLedger(file(), key);
    expect(await ledger.append(entry('e1'))).toEqual({ appended: true, seq: 1 });
    expect(await ledger.append(entry('e1'))).toEqual({ appended: false, reason: 'duplicate', seq: 1 });

    const verification = await ledger.verify();
    expect(verification.entries).toHaveLength(1);
    expect(verification.broken).toBeNull();
  });

  it('serialises concurrent writers: every erasure lands once in a valid chain', async () => {
    const file = temporaryFile();
    const first = new ErasureLedger(file, key);
    const second = new ErasureLedger(file, key);
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        (index % 2 === 0 ? first : second).append(entry(`e${index}`)),
      ),
    );

    const verification = await first.verify();
    expect(verification.broken).toBeNull();
    expect(verification.entries).toHaveLength(20);
    expect(new Set(verification.entries.map((row) => row.erasureId)).size).toBe(20);
  });

  it('takes over a lock left behind by a writer that died', async () => {
    const file = temporaryFile();
    const ledger = new ErasureLedger(file, key);
    await ledger.append(entry('e1'));
    const lock = `${file}.lock`;
    writeFileSync(lock, '999999:1');
    const old = new Date(Date.now() - ledgerLockStaleMs - 1_000);
    utimesSync(lock, old, old);

    expect(await ledger.append(entry('e2'))).toEqual({ appended: true, seq: 2 });
  });

  it('anchors the chain to a legacy tail and reports the unauthenticated lines', async () => {
    const file = temporaryFile();
    const legacy = `${JSON.stringify(entry('old-1', { v: 1 }))}\n`;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, legacy);
    const ledger = new ErasureLedger(file, key);
    expect(await ledger.append(entry('e1'))).toEqual({ appended: true, seq: 1 });

    const verification = await ledger.verify();
    expect(verification.legacy).toBe(1);
    expect(verification.broken).toBeNull();
    expect(verification.entries.map((row) => row.erasureId)).toEqual(['old-1', 'e1']);

    // Removing the legacy line breaks the anchor of the first authenticated entry.
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    writeFileSync(file, `${lines[1]}\n`);
    expect((await ledger.verify()).broken).toEqual({ seq: 1, reason: 'link' });
  });

  it('keeps working without a key, but says the entries cannot be verified', async () => {
    const ledger = new ErasureLedger(temporaryFile(), null);
    expect(ledger.authenticated).toBe(false);
    expect(await ledger.append(entry('e1'))).toEqual({ appended: true, reason: 'key_missing' });
    const verification = await ledger.verify();
    expect(verification.authenticated).toBe(false);
    expect(verification.legacy).toBe(1);
    expect(verification.broken).toBeNull();
    // No MAC exists, so a "verification" cannot vouch for the content.
    expect(readFileSync(ledger.location, 'utf8')).not.toContain('"mac"');
  });
});

describe('readLedgerKey (W3.53)', () => {
  const mfa = { MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') };

  it('prefers the explicit key and falls back to one derived from the MFA key', () => {
    const explicit = readLedgerKey({ PRIVACY_LEDGER_KEY: 'privacy-ledger-secret-0123456789' });
    expect(explicit?.toString('utf8')).toBe('privacy-ledger-secret-0123456789');
    const derived = readLedgerKey(mfa);
    expect(derived).not.toBeNull();
    expect(derived?.length).toBe(32);
    // Same input, same key; a different key means a different chain.
    expect(readLedgerKey(mfa)?.equals(derived as Buffer)).toBe(true);
  });

  it('returns null when the installation has neither key', () => {
    expect(readLedgerKey({})).toBeNull();
    expect(readLedgerKey({ PRIVACY_LEDGER_KEY: 'too-short' })).toBeNull();
  });
});
