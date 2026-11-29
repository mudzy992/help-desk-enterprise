import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  userDeleteBlockers,
  userDeleteDependencyCountSelect,
  userDeleteRestrictiveRelations,
} from './user-delete-dependencies';

type SchemaModel = { readonly fields: readonly string[] };

const schemaDirectory = join(__dirname, '..', '..', '..', 'prisma', 'schema');

function readSchemaModels(): Map<string, SchemaModel> {
  const models = new Map<string, SchemaModel>();
  for (const file of readdirSync(schemaDirectory).filter((name) => name.endsWith('.prisma'))) {
    const source = readFileSync(join(schemaDirectory, file), 'utf8');
    for (const match of source.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gmu)) {
      models.set(match[1]!, { fields: match[2]!.split('\n').map((line) => line.trim()) });
    }
  }
  return models;
}

/**
 * W2.46 (`BA-users-08`): the inventory is only trustworthy if it agrees with the schema. This
 * recomputes the set of relations to `User` that PostgreSQL would refuse to delete through
 * (`onDelete: Restrict`, or a required relation, whose Prisma default is `Restrict`) and compares it
 * with the declared list — so adding a model cannot silently turn a 409 back into a 500.
 */
function restrictiveUserRelations(models: Map<string, SchemaModel>): string[] {
  const found: string[] = [];
  for (const [model, { fields }] of models) {
    for (const line of fields) {
      const relation = /^\w+\s+User(\??)\s+.*@relation\(([^)]*)\)/u.exec(line);
      if (relation === null) continue;
      const [, optional, args] = relation;
      const fieldsMatch = /fields:\s*\[([^\]]+)\]/u.exec(args!);
      if (fieldsMatch === null) continue;
      const field = fieldsMatch[1]!.trim();
      const namesOnDelete = /onDelete:/u.test(args!);
      // Explicit `Restrict`, or a required relation without a rule: Prisma's default for a required
      // relation is `Restrict`, which is exactly the 500 this package replaces.
      const restrict = /onDelete:\s*Restrict/u.test(args!);
      if (restrict || (!namesOnDelete && optional !== '?')) found.push(`${model}.${field}`);
    }
  }
  return found.sort();
}

describe('user delete dependency inventory (W2.46)', () => {
  it('reports only the relations that actually hold rows', () => {
    expect(userDeleteBlockers({})).toEqual([]);
    expect(
      userDeleteBlockers({ requestedTickets: 2, timeLogs: 0, breakGlassEvents: 1 }),
    ).toEqual([
      { kind: 'requestedTickets', count: 2 },
      { kind: 'breakGlassEvents', count: 1 },
    ]);
  });

  it.each(userDeleteRestrictiveRelations.map((relation) => [relation.kind, relation.userField] as const))(
    'counts %s through the user side of the relation',
    (_kind, userField) => {
      /*
        `requestedTickets` is already counted with a status filter for the open-ticket check, so the
        `_count` block must not carry it a second time — a plain `true` there would overwrite the
        filtered count. Its total comes from its own query.
      */
      if (userField === 'requestedTickets') {
        expect(userDeleteDependencyCountSelect()).not.toHaveProperty(userField);
      } else {
        expect(userDeleteDependencyCountSelect()).toHaveProperty(userField, true);
      }
      expect(userDeleteBlockers({ [userField]: 3 })).toEqual([
        expect.objectContaining({ count: 3 }),
      ]);
    },
  );

  it('agrees with the Prisma schema: every restrictive relation to User is listed', () => {
    const declared = [...userDeleteRestrictiveRelations]
      .map((relation) => `${relation.model}.${relation.field}`)
      .sort();

    expect(restrictiveUserRelations(readSchemaModels())).toEqual(declared);
  });

  it('declares the user-side field name the count query actually uses', () => {
    const models = readSchemaModels();
    const userFields = models.get('User')?.fields ?? [];

    for (const relation of userDeleteRestrictiveRelations) {
      const line = userFields.find((field) => field.startsWith(`${relation.userField} `));
      // The message carries the field name, so a failure names the missing relation.
      expect({ field: `User.${relation.userField}`, line: line ?? null }).toEqual({
        field: `User.${relation.userField}`,
        line: expect.stringContaining(`${relation.model}[]`),
      });
    }
  });
});
