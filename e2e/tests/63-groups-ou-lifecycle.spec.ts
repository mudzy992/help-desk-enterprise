import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { readE2EEnvironment } from '../helpers/environment';

/**
 * W2.37d — the lifecycle the defence-in-depth gaps hid.
 *
 * W2.37c je popravio dva defekta koja **nijedan** sloj nije uhvatio:
 *
 * 1. `DELETE /groups/:id` je vraćalo 500 za svaku grupu
 *    (`AUDIT_METADATA_FIELD_NOT_ALLOWED:group.deleted:dependencies`). E2E je do
 *    tada zvao tu rutu samo kao cleanup (`.catch(() => undefined)`) ili da
 *    provjeri **403** — a 403 nastaje prije transakcije, pa se audit nikad nije
 *    izvršio.
 * 2. Izmjena OU je išla kroz katalog, a `PATCH /organizational-units/:id`
 *    nijedan E2E spec nije zvao.
 *
 * Ovaj spec tvrdi **uspjeh** na oba puta: grupa se kreira pa obriše (204, pa
 * 404), OU se kreira, preimenuje kroz stablo (server izvodi DN), provjere se
 * `ouPath`/DN, pa obriše. Ne provjerava UI — to rade unit testovi komponenti —
 * nego stvarni HTTP ugovor i audit koji se piše unutar transakcije.
 */

type UnitNode = {
  readonly id: string;
  readonly name?: string;
  readonly distinguishedName?: string;
  readonly ouPath?: string;
  readonly children?: readonly UnitNode[];
};

type UnitDetail = {
  readonly id: string;
  readonly name: string;
  readonly ouPath: string;
  readonly distinguishedName: string;
  readonly parentId: string | null;
};

type Group = { readonly id: string; readonly name: string };

const newSuffix = () => `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

/*
 * `GET /organizational-units/tree` vraća čvorove za navigaciju (`id`, `name`,
 * `children`) — **ne** i `distinguishedName`. Prvi prolaz ovog speca je zato padao
 * na „No unit with a distinguished name is available“; DN se čita sa detalja.
 */
function firstNode(nodes: readonly UnitNode[]): UnitNode | null {
  for (const node of nodes) {
    if (typeof node.id === 'string' && node.id.length > 0) {
      return node;
    }
    const nested = firstNode(node.children ?? []);
    if (nested !== null) {
      return nested;
    }
  }
  return null;
}

/*
 * Poslije brisanja OU, `GET /organizational-units/:id` ne vraća 404 nego **403**:
 * `OuAccessGuard` + `RequireOrganizationalUnitScope` odbiju zahtjev prije handlera
 * jer jedinica više ne postoji u scope-u. Zato se „obrisano“ tvrdi stablom, a ne
 * statusom detalja — prvi prolaz ovog speca je pao upravo na tome (403 ≠ 404).
 */
async function unitIsInTree(admin: ApiClient, unitId: string): Promise<boolean> {
  const tree = await admin.requestJson<readonly UnitNode[] | UnitNode>('/organizational-units/tree');
  const pending: UnitNode[] = Array.isArray(tree) ? [...tree] : [tree];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.id === unitId) {
      return true;
    }
    pending.push(...(node.children ?? []));
  }
  return false;
}

test('group delete and OU rename work through the tree routes', async () => {
  const env = readE2EEnvironment();
  const admin = new ApiClient();
  await admin.login(env.superAdminEmail, env.superAdminPassword);

  const tree = await admin.requestJson<readonly UnitNode[] | UnitNode>('/organizational-units/tree');
  const rootNode = firstNode(Array.isArray(tree) ? tree : [tree]);
  if (rootNode === null) {
    throw new Error('No organizational unit is available for the lifecycle E2E.');
  }
  const root = await admin.requestJson<UnitDetail>(`/organizational-units/${rootNode.id}`);
  if (typeof root.distinguishedName !== 'string' || root.distinguishedName.length === 0) {
    throw new Error('The root organizational unit has no distinguished name to build on.');
  }

  const suffix = newSuffix();
  const createdName = `E2E-OU-${suffix}`;
  const renamedName = `E2E-OU2-${suffix}`;
  let unitId: string | null = null;
  let groupId: string | null = null;

  try {
    // 1. OU nastaje kroz stablo, sa eksplicitnim DN-om (postojeći admin ugovor).
    const unit = await admin.requestJson<UnitDetail>('/organizational-units', {
      method: 'POST',
      body: JSON.stringify({
        name: createdName,
        type: 'BRANCH',
        distinguishedName: `OU=${createdName},${root.distinguishedName}`,
        parentId: root.id,
      }),
    });
    unitId = unit.id;
    expect(unit.ouPath.endsWith(`/${createdName}`)).toBe(true);

    // 2. Preimenovanje **bez** DN-a: server ga izvodi iz parenta (W2.37c).
    const renamed = await admin.requestJson<UnitDetail>(
      `/organizational-units/${unit.id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ name: renamedName }),
      },
    );
    expect(renamed.name).toBe(renamedName);
    expect(renamed.ouPath.endsWith(`/${renamedName}`)).toBe(true);
    expect(renamed.distinguishedName).toBe(`OU=${renamedName},${root.distinguishedName}`);

    // 2b. `POST …/from-tree` (W2.36c) — ruta koju ekran koristi. Tvrdi se da je
    //     DN izveden iz stabla i da je katalog-mirror red nastao u **istoj**
    //     transakciji, pa da se brisanjem OU taj red čisti.
    const childName = `E2E-CHILD-${suffix}`;
    const fromTree = await admin.requestJson<{
      readonly organizationalUnit: UnitDetail;
      readonly catalogEntry: { readonly externalId: string };
    }>('/directory-sync/manual-catalog/organizational-units/from-tree', {
      method: 'POST',
      body: JSON.stringify({
        displayName: childName,
        parentOrganizationalUnitId: unit.id,
        type: 'OFFICE',
      }),
    });
    expect(fromTree.organizationalUnit.distinguishedName).toBe(
      `OU=${childName},${renamed.distinguishedName}`,
    );
    const catalog = await admin.requestJson<readonly { readonly externalId: string }[]>(
      '/directory-sync/manual-catalog/organizational-units',
    );
    expect(
      catalog.some((entry) => entry.externalId === fromTree.catalogEntry.externalId),
    ).toBe(true);
    const deletedChild = await admin.request(
      `/organizational-units/${fromTree.organizationalUnit.id}`,
      { method: 'DELETE' },
    );
    expect(deletedChild.status).toBe(200);
    expect(await unitIsInTree(admin, fromTree.organizationalUnit.id)).toBe(false);
    // Katalog-mirror red je otišao u istoj transakciji.
    expect(
      (
        await admin.requestJson<readonly { readonly externalId: string }[]>(
          '/directory-sync/manual-catalog/organizational-units',
        )
      ).some((entry) => entry.externalId === fromTree.catalogEntry.externalId),
    ).toBe(false);

    // 3. Grupa u novoj OU, pa **uspješno** brisanje (204) — put na kojem je
    //    audit politika padala unutar transakcije.
    const group = await admin.requestJson<Group>('/groups', {
      method: 'POST',
      body: JSON.stringify({ name: `E2E ${suffix} Group`, organizationalUnitId: unit.id }),
    });
    groupId = group.id;

    const deleted = await admin.request(`/groups/${group.id}`, { method: 'DELETE' });
    expect(deleted.status).toBe(204);
    groupId = null;
    // Isto kao kod OU: poslije brisanja detalj ne vraća 404 nego **403** (guard
    // provjerava scope prije nego handler vidi da red ne postoji), pa se
    // „obrisano“ tvrdi listom, a ne statusom detalja.
    const groups = await admin.requestJson<readonly { readonly id: string }[]>('/groups');
    expect(groups.some((entry) => entry.id === group.id)).toBe(false);

    // 4. OU se briše iz stabla (katalog mirror se čisti u istoj transakciji).
    const removed = await admin.requestJson<{ warnings: readonly unknown[] }>(
      `/organizational-units/${unit.id}`,
      { method: 'DELETE' },
    );
    expect(Array.isArray(removed.warnings)).toBe(true);
    unitId = null;
    expect(await unitIsInTree(admin, unit.id)).toBe(false);
  } finally {
    if (groupId !== null) {
      await admin.request(`/groups/${groupId}`, { method: 'DELETE' }).catch(() => undefined);
    }
    if (unitId !== null) {
      await admin
        .request(`/organizational-units/${unitId}`, { method: 'DELETE' })
        .catch(() => undefined);
    }
  }
});

/**
 * W2.41 (`BA-groups-06`) — matrica istovremenih zahtjeva.
 *
 * `generateGroupKey` i provjera članstva su read-before-write: dva zahtjeva u
 * istom trenutku pročitaju isto stanje, a baza primi samo jedan. Prije ovog
 * paketa drugi je dobijao **500** (nepoznat P2002), pa klijent nije znao ni da
 * li je posao obavljen. Sada je ishod deterministički: svaki odgovor je 2xx ili
 * **409** sa domenskim kodom, ključevi su jedinstveni, a članstvo postoji tačno
 * jednom.
 */
test('parallel group create and member add answer 2xx or 409, never 500', async () => {
  const env = readE2EEnvironment();
  const admin = new ApiClient();
  await admin.login(env.superAdminEmail, env.superAdminPassword);

  const tree = await admin.requestJson<readonly UnitNode[] | UnitNode>('/organizational-units/tree');
  const rootNode = firstNode(Array.isArray(tree) ? tree : [tree]);
  if (rootNode === null) {
    throw new Error('No organizational unit is available for the concurrency E2E.');
  }

  const name = `E2E race ${newSuffix()}`;
  const created: string[] = [];

  try {
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        admin.request('/groups', {
          method: 'POST',
          body: JSON.stringify({ name, organizationalUnitId: rootNode.id }),
        }),
      ),
    );

    const bodies = await Promise.all(
      responses.map(async (response) => {
        const text = await response.text();
        return { status: response.status, ok: response.ok, text };
      }),
    );

    // Nijedan odgovor nije serverska greška i nijedan nije tišina.
    for (const body of bodies) {
      expect(body.status, body.text).toBeLessThan(500);
      if (!body.ok) {
        expect(body.status).toBe(409);
        expect(JSON.parse(body.text)).toMatchObject({ code: 'DUPLICATE_KEY' });
      }
    }

    const keys = bodies
      .filter((body) => body.ok)
      .map((body) => (JSON.parse(body.text) as { readonly key: string }).key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const body of bodies) {
      if (body.ok) created.push((JSON.parse(body.text) as { readonly id: string }).id);
    }
    expect(created.length).toBeGreaterThan(0);

    // Isti korisnik dva puta u istom trenutku: jedno članstvo, drugi odgovor 409.
    const users = await admin.requestJson<readonly { readonly id: string; readonly email: string }[]>(
      '/users',
    );
    const member = users.find(
      (entry) => entry.email.toLowerCase() === env.userEmail.toLowerCase(),
    );
    if (member === undefined) {
      throw new Error(`E2E user ${env.userEmail} not found`);
    }
    const groupId = created[0];
    const memberResponses = await Promise.all(
      Array.from({ length: 2 }, () =>
        admin.request(`/groups/${groupId}/members/${member.id}`, { method: 'POST' }),
      ),
    );
    const memberBodies = await Promise.all(
      memberResponses.map(async (response) => ({
        status: response.status,
        ok: response.ok,
        text: await response.text(),
      })),
    );
    for (const body of memberBodies) {
      expect(body.status, body.text).toBeLessThan(500);
      if (!body.ok) {
        expect(body.status).toBe(409);
        expect(JSON.parse(body.text)).toMatchObject({ code: 'MEMBER_ALREADY_EXISTS' });
      }
    }

    const group = await admin.requestJson<{
      readonly members: readonly { readonly userId: string }[];
    }>(`/groups/${groupId}`);
    expect(group.members.filter((entry) => entry.userId === member.id)).toHaveLength(1);
  } finally {
    for (const id of created) {
      await admin.request(`/groups/${id}`, { method: 'DELETE' }).catch(() => undefined);
    }
  }
});
