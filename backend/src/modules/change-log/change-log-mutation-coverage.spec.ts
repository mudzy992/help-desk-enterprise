import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { changeLogEntityTypes } from './change-log.constants';
import {
  changeLogMutationDispositions,
  changeLogMutationModelEntityTypes,
  changeLogMutationWriteEvidence,
  checkChangeLogMutationCoverage,
  scanChangeLogMutations,
  type ChangeLogSourceFile,
} from './change-log-mutation-coverage';

/*
  W3.79 (`BA-clog-15`): the mutation-coverage matrix is only worth having if it
  is checked against the code. The spec walks `src/`, runs the real scan, and
  fails on:

  - a file that mutates a logged table without a change-log write and without a
    disposition (a new gap),
  - a disposition whose file no longer mutates what it claims (a stale line),
  - a `delegates` entry whose `loggedBy` writes nothing, or any entry without a
    reason.

  A handful of fixture tests pin the scanner itself, so a broken regex cannot
  pass the scan by finding nothing.
*/

const sourceRoot = join(__dirname, '..', '..');

function readBackendSources(): readonly ChangeLogSourceFile[] {
  const files: ChangeLogSourceFile[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'generated' || entry.name === 'node_modules') {
        continue;
      }
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.d.ts')) {
        files.push({ path: relative(sourceRoot, fullPath).split(sep).join('/'), source: readFileSync(fullPath, 'utf8') });
      }
    }
  };
  walk(sourceRoot);
  return files;
}

const backendSources = readBackendSources();

describe('change-log mutation coverage (W3.79)', () => {
  it('scans the backend source, not an empty list', () => {
    expect(backendSources.length).toBeGreaterThan(1000);
    expect(scanChangeLogMutations(backendSources).length).toBeGreaterThan(20);
  });

  it('gives every mutation of a logged table a disposition', () => {
    const report = checkChangeLogMutationCoverage(backendSources);
    expect(report.undispositioned.map((entry) => `${entry.path} [${entry.entityTypes.join(',')}]`)).toEqual([]);
    expect(report.stale.map((entry) => entry.module)).toEqual([]);
    expect(report.unproven.map((entry) => entry.module)).toEqual([]);
    expect(report.unexplained.map((entry) => entry.module)).toEqual([]);
    expect(report.covered).toBe(true);
  });

  it('proves delegations against a module that really writes the log', () => {
    const delegates = changeLogMutationDispositions.filter((entry) => entry.category === 'delegates');
    expect(delegates.length).toBeGreaterThan(5);
    for (const entry of delegates) {
      const loggedBy = backendSources.find((file) => file.path === entry.loggedBy);
      expect(loggedBy).toBeDefined();
      expect(changeLogMutationWriteEvidence.test(loggedBy?.source ?? '')).toBe(true);
      expect(entry.loggedBy).not.toBe(entry.module);
    }
  });

  it('explains each disposition with a category and a sentence', () => {
    for (const entry of changeLogMutationDispositions) {
      expect(entry.reason.trim().length).toBeGreaterThan(20);
      expect(entry.entityTypes.length).toBeGreaterThan(0);
    }
  });

  it('maps every logged entity type to a table that the scan watches', () => {
    const mapped = new Set(Object.values(changeLogMutationModelEntityTypes));
    for (const entityType of Object.values(changeLogEntityTypes)) {
      expect(mapped.has(entityType)).toBe(true);
    }
    expect(Object.keys(changeLogMutationModelEntityTypes).length).toBe(
      Object.values(changeLogEntityTypes).length,
    );
  });
});

describe('change-log mutation scanner fixtures', () => {
  it('flags a file that mutates a logged table without a log write', () => {
    const sources: readonly ChangeLogSourceFile[] = [
      { path: 'modules/x/direct.ts', source: "await prisma.ticket.update({ where: { id } });" },
    ];
    expect(scanChangeLogMutations(sources)).toEqual([
      { path: 'modules/x/direct.ts', entityTypes: [changeLogEntityTypes.ticket] },
    ]);
  });

  it('accepts a file that imports a writer', () => {
    const sources: readonly ChangeLogSourceFile[] = [
      {
        path: 'modules/x/logged.ts',
        source: [
          "import { recordTicketChange } from '../tickets/record-ticket-change';",
          'await prisma.ticket.update({ where: { id } });',
        ].join('\n'),
      },
    ];
    expect(scanChangeLogMutations(sources)).toEqual([]);
  });

  it('accepts bulk operations that log through the bulk audit helper', () => {
    const sources: readonly ChangeLogSourceFile[] = [
      {
        path: 'modules/x/bulk.ts',
        source: [
          "import { auditBulkTicketChange } from '../tickets/bulk/audit-bulk-ticket-change';",
          'await prisma.ticket.updateMany({ where, data });',
        ].join('\n'),
      },
    ];
    expect(scanChangeLogMutations(sources)).toEqual([]);
  });

  it('does not accept a mere mention of a writer in a comment', () => {
    const sources: readonly ChangeLogSourceFile[] = [
      {
        path: 'modules/x/comment.ts',
        source: [
          '// unlike recordTicketChange, this file writes the row directly',
          'await prisma.ticket.update({ where: { id } });',
        ].join('\n'),
      },
    ];
    expect(scanChangeLogMutations(sources)).toEqual([
      { path: 'modules/x/comment.ts', entityTypes: [changeLogEntityTypes.ticket] },
    ]);
  });

  it('ignores tables that are not logged', () => {
    const sources: readonly ChangeLogSourceFile[] = [
      { path: 'modules/x/user.ts', source: 'await prisma.user.update({ where: { id }, data });' },
    ];
    expect(scanChangeLogMutations(sources)).toEqual([]);
  });

  it('fails the coverage check when a disposition is stale or unexplained', () => {
    const sources: readonly ChangeLogSourceFile[] = [
      { path: 'modules/x/direct.ts', source: 'await prisma.ticket.update({ where: { id } });' },
    ];
    const stale = checkChangeLogMutationCoverage(sources, [
      {
        module: 'modules/x/direct.ts',
        entityTypes: [changeLogEntityTypes.knowledgeArticle],
        category: 'counter',
        reason: 'Brojači članka se ne smatraju historijom.',
      },
    ]);
    expect(stale.covered).toBe(false);
    expect(stale.stale).toHaveLength(1);

    const unexplained = checkChangeLogMutationCoverage(sources, [
      {
        module: 'modules/x/direct.ts',
        entityTypes: [changeLogEntityTypes.ticket],
        category: 'derived',
        reason: '   ',
      },
    ]);
    expect(unexplained.unexplained).toHaveLength(1);
    expect(unexplained.covered).toBe(false);
  });

  it('rejects a delegation to a module that writes nothing', () => {
    const sources: readonly ChangeLogSourceFile[] = [
      { path: 'modules/x/direct.ts', source: 'await prisma.ticket.update({ where: { id } });' },
      { path: 'modules/x/silent.ts', source: 'export const nothing = 1;' },
    ];
    const report = checkChangeLogMutationCoverage(sources, [
      {
        module: 'modules/x/direct.ts',
        entityTypes: [changeLogEntityTypes.ticket],
        category: 'delegates',
        reason: 'Poziv iz servisa zapisuje promjenu nakon mutacije.',
        loggedBy: 'modules/x/silent.ts',
      },
    ]);
    expect(report.unproven).toHaveLength(1);
    expect(report.covered).toBe(false);
  });
});
