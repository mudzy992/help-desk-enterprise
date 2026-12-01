import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import { assertOrganizationalUnitIdentityIsAvailable } from './assert-organizational-unit-identity-is-available';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { OrganizationalUnitError } from './organizational-unit.error';
import { throwIfUniqueConstraintViolated } from './throw-if-unique-constraint-violated';

/*
  W2.58 (`BA-organizational-units-04`): the uniqueness of the distinguished name
  used to be a case-insensitive **precheck** outside the write transaction while
  the schema's `@unique` was case-sensitive. Two concurrent requests with
  `OU=Sales,DC=local` and `ou=sales,dc=local` both saw a free identity and both
  inserted.

  This file proves the new layer on real rows: the database itself refuses the
  second identity through the `OrganizationalUnit_distinguishedName_lower_key`
  expression index, so the outcome no longer depends on timing. The precheck is
  still asserted — it is the cheap path that returns the domain error before the
  write — but the test that matters is the concurrent one, because that race is
  what the precheck cannot close.
*/
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('organizational unit DN case identity (integration)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient | undefined;
  const suffix = `${process.pid}-${Date.now()}`;

  const unit = (name: string, index: number) => ({
    name,
    type: 'SECTOR' as const,
    distinguishedName: `OU=${name},DC=w258-${suffix}-${index}`,
    ouPath: `/w258-${suffix}-${index}/${name}`,
  });

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    await prisma.$connect();
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.organizationalUnit.deleteMany({ where: { ouPath: { contains: `w258-${suffix}` } } });
      await prisma.$disconnect();
    }
  });

  it('lets exactly one of two concurrent case variants win, at the database', async () => {
    const lowerCase = unit('sales', 1);
    const upperCase = { ...unit('Sales', 1), ouPath: lowerCase.ouPath };

    const results = await Promise.allSettled([
      prisma!.organizationalUnit.create({ data: lowerCase }),
      prisma!.organizationalUnit.create({ data: upperCase }),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = rejected[0].reason as { code?: string };
    expect(reason.code).toBe('P2002');

    const stored = await prisma!.organizationalUnit.findMany({
      where: { distinguishedName: { equals: lowerCase.distinguishedName, mode: 'insensitive' } },
      select: { distinguishedName: true },
    });
    expect(stored).toHaveLength(1);
  });

  it('reports the database rejection as the domain conflict, not as a 500', async () => {
    const first = unit('Korisnici', 2);
    await prisma!.organizationalUnit.create({ data: first });

    const violation = await prisma!.organizationalUnit
      .create({ data: { ...first, distinguishedName: `ou=korisnici,DC=w258-${suffix}-2` } })
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(violation).not.toBeNull();
    let code: string | null = null;
    try {
      throwIfUniqueConstraintViolated(violation);
    } catch (error: unknown) {
      code = error instanceof OrganizationalUnitError ? error.code : null;
    }
    expect(code).toBe('DUPLICATE_DISTINGUISHED_NAME');
  });

  it('still refuses a case variant on the cheap precheck path', async () => {
    const first = unit('Podrška', 3);
    await prisma!.organizationalUnit.create({ data: first });

    await expect(
      assertOrganizationalUnitIdentityIsAvailable(prisma! as unknown as PrismaService, {
        distinguishedName: `ou=podrška,DC=w258-${suffix}-3`,
        ouPath: `/w258-${suffix}-3/podrška`,
      }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_DISTINGUISHED_NAME' });
  });
});
