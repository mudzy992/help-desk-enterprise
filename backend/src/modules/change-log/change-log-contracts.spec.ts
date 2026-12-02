import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { changeLogEntityTypes } from './change-log.constants';
import { changeLogWriteSites } from './change-log-contracts';

/*
  W3.16 (`BA-clog-05`): the matrix is only worth something if a change to the code
  breaks it. These checks read the real files, so a new change-log entity type, a
  helper that stops writing through `recordChangeLog`, or a wrapper that quietly
  disappears fails here instead of in production.
*/

const sourceRoot = path.resolve(__dirname, '..', '..');
const readSource = (relative: string): string => readFileSync(path.join(sourceRoot, relative), 'utf8');

describe('change-log traceability matrix', () => {
  it('covers every entity type the change log knows', () => {
    const covered = new Set(changeLogWriteSites.flatMap((site) => site.entityTypes));
    for (const entityType of Object.values(changeLogEntityTypes)) {
      expect(covered.has(entityType)).toBe(true);
    }
  });

  it('points every site at a file that exists and writes through recordChangeLog', () => {
    for (const site of changeLogWriteSites) {
      const file = path.join(sourceRoot, site.module);
      expect(existsSync(file)).toBe(true);
      const source = readFileSync(file, 'utf8');
      expect(source).toContain(`function ${site.functionName}(`);
      expect(source).toContain('recordChangeLog(');
    }
  });

  it('proves the transaction for every site in the source, not in prose', () => {
    for (const site of changeLogWriteSites) {
      const source = readSource(site.module);
      const marker = site.transaction === 'adopts-or-opens' ? 'withChangeLog(' : 'asChangeLogTransaction(';
      expect({ module: site.module, marker, found: source.includes(marker) }).toEqual({
        module: site.module,
        marker,
        found: true,
      });
    }
  });

  it('has no change-log write outside a branded transaction', () => {
    const files = changeLogWriteSites.map((site) => site.module);
    for (const relative of files) {
      const source = readSource(relative);
      const calls = [...source.matchAll(/recordChangeLog\(([^,]+),/gu)].map((match) => match[1].trim());
      expect(calls.length).toBeGreaterThan(0);
      for (const argument of calls) {
        // Either the branded callback parameter or an explicit adoption of one.
        expect(argument === 'transaction' || /^[A-Za-z]+Transaction$|^tx$|^asChangeLogTransaction\(/u.test(argument)).toBe(true);
      }
    }
  });

  it('keeps the recorder itself refusing a root client', () => {
    const source = readSource('modules/change-log/record-change-log.ts');
    // The signature takes the branded type and the body re-checks it at runtime.
    expect(source).toContain('ChangeLogTransaction');
    expect(source).toContain('asChangeLogTransaction(');
    const transactionSource = readSource('modules/change-log/change-log-transaction.ts');
    expect(transactionSource).toContain("outsideTransaction: 'CHANGE_LOG_OUTSIDE_TRANSACTION'");
    expect(transactionSource).toContain('$connect');
  });
});
