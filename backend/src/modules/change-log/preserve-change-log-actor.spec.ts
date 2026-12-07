import { preserveChangeLogActorSubject } from './preserve-change-log-actor';

/*
  W3.73 (`BA-clog-09`): the last chance to keep an attribution.

  A row written before the actor snapshot carries only the foreign key that the
  account deletion is about to null. Copying the id first keeps "the same person
  wrote these rows" answerable, and the copy is a legitimate rewrite of an
  append-only table only because it runs inside a named maintenance session.
*/

function clientDouble() {
  const statements: string[] = [];
  const values: unknown[][] = [];
  const updates: { where: Record<string, unknown>; data: Record<string, unknown> }[] = [];
  const client = {
    $executeRaw: async (strings: TemplateStringsArray, ...bound: readonly unknown[]) => {
      statements.push(strings.join('?'));
      values.push([...bound]);
      return 0;
    },
    changeLog: {
      updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        updates.push(args);
        return { count: 3 };
      },
    },
  };
  return { client, statements, values, updates };
}

describe('preserveChangeLogActorSubject (W3.73)', () => {
  it('copies the id into the immutable subject before the account goes', async () => {
    const { client, updates } = clientDouble();

    const updated = await preserveChangeLogActorSubject(client, 'user-1');

    expect(updated).toBe(3);
    expect(updates).toEqual([
      {
        where: { actorUserId: 'user-1', actorSubject: null },
        data: { actorSubject: 'user-1', actorType: 'user' },
      },
    ]);
  });

  it('opens the maintenance session the append-only trigger demands', async () => {
    const { client, statements } = clientDouble();

    await preserveChangeLogActorSubject(client, 'user-1');

    const sql = statements.join('\n');
    expect(sql).toContain('set_config(');
    expect(sql).toContain("'on'");
    expect(sql).toContain(', true)');
  });

  it('never overwrites a snapshot that was captured while the account existed', async () => {
    const { client, updates } = clientDouble();

    await preserveChangeLogActorSubject(client, 'user-1');

    // `actorSubject: null` is the filter, not a detail: a copy taken later must not
    // replace the label the row captured at write time.
    expect(updates[0].where).toEqual({ actorUserId: 'user-1', actorSubject: null });
    expect(updates[0].data).not.toHaveProperty('actorLabel');
  });

  it('does nothing for a system row', async () => {
    const { client, statements, updates } = clientDouble();

    expect(await preserveChangeLogActorSubject(client, null)).toBe(0);
    expect(statements).toEqual([]);
    expect(updates).toEqual([]);
  });

  it('opens a transaction of its own when given a root client', async () => {
    const { client, statements, updates } = clientDouble();
    const opened: unknown[] = [];
    const root = {
      ...client,
      $transaction: async <T>(callback: (transaction: typeof client) => Promise<T>): Promise<T> => {
        opened.push('transaction');
        return callback(client);
      },
    };

    await preserveChangeLogActorSubject(root, 'user-1');

    // `set_config(..., true)` dies with its transaction; a session opened outside
    // one would be gone before the UPDATE that needs it.
    expect(opened).toEqual(['transaction']);
    expect(statements).toHaveLength(1);
    expect(updates).toHaveLength(1);
  });

  it('says why the history was rewritten', async () => {
    const { client, statements, values } = clientDouble();

    await preserveChangeLogActorSubject(client, 'user-1', 'user deletion: support request 42');

    // The reason travels as a bind parameter of the session statement, next to the
    // toggle — an unnamed rewrite is refused by the trigger, not just discouraged.
    expect(statements).toHaveLength(1);
    expect(values[0]).toContain('user deletion: support request 42');
    // The toggle is a literal in the statement, the reason is bound — both are
    // visible to the same trigger, which refuses one without the other.
    expect(statements[0]).toContain("'on'");
  });
});
