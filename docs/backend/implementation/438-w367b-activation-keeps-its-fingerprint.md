# W3.67b — aktivacija čuva fingerprint onoga što je upisala

**Datum:** 2026-12-06
**Nalaz:** regresija iz [`W3.67` / `BA-config-versioning-15`](434-w367-ba-config-versioning-15-snapshot-integrity-and-pagination.md) (fingerprint snapshota), otkrivena kroz dnevni CI run `47628140588`
**Veze:** [`W3.67`](434-w367-ba-config-versioning-15-snapshot-integrity-and-pagination.md) (uvodi `snapshotHash`/`snapshotBytes`), [`W3.28`](425-w328-ba-config-versioning-05-per-domain-apply-parity.md) (`verifyAppliedConfigSnapshot`), [`W3.33`](430-w333-ba-config-versioning-11-snapshot-rows-applied-or-refused.md) (`applied` kao ono što je apply zaista upisao), [`W3.68`](435-w368-ba-config-versioning-16-retention-matrix.md) (redakcija **ponovo računa** fingerprint — isti invariant)

**Numeracija:** ovo nije novi nalaz nego nedovršen posao `W3.67`, pa ne troši broj iz serije (§5.5a `EXECUTION-PLAN-REMAINING.md`): oznaka je **`W3.67b`**, a brojevi `W3.71+` ostaju za nalaze iz audita.

## 1. Defekt: red koji ne odgovara sam sebi

`persistActivatedConfigVersion` promoviše kandidata i pritom **zamjenjuje** snapshot onim što je apply zaista upisao:

```ts
data: {
  status: 'ACTIVE',
  activatedAt: new Date(),
  snapshot: appliedSnapshot,   // ← apply materijalizuje katalog/šablone
}
```

`W3.67` je u međuvremenu uveo `snapshotHash`/`snapshotBytes` i provjeru na **svakom čitanju** (`readVerifiedConfigSnapshot`). Taj upis je ostao bez preračunavanja: red je promovisan sa sadržajem `applied`, a fingerprint je ostao od **kandidata**.

Posljedica nije kozmetička:

1. `applied = snapshot + appliedCatalog + appliedTemplates` (`apply-config-snapshot.ts`). Katalog nosi **`entitySetHash`** — 64-znakovni hex — pa se promijeni **sadržaj iste dužine**: `expectedBytes === actualBytes`, a hash se razlikuje.
2. `executeConfigShadow` provjerava **ACTIVE red kao baseline** (`readVerifiedConfigSnapshot(active)`). Jedna aktivacija u kojoj se apply razlikovao od kandidata zato truje ACTIVE red, i **svaki sljedeći shadow/validate** vraća `409 CONFIG_SNAPSHOT_CORRUPTED` sa porukom „modifikovano izvan aplikacije” — što je netačno i šalje operatera da traži upad umjesto bug.
3. Dok se to ne riješi, nijedna nova verzija ne može proći shadow gate, pa je E2E `09-config-ops` crven iz sata u sat.

Zašto je izgledalo kao flakiness: ako se između capture-a i aktivacije ništa nije promijenilo (`applied === snapshot`), hash slučajno ostane tačan. Greška se vidi **samo kad apply materijalizuje razliku** — npr. kad paralelni spec promijeni katalog ili šablon. Prvi zabilježeni slučaj: verzija **232**, `470d8608…` vs `f3b1bdd3…`, oba **60 939 bajtova**.

## 2. Popravka

Fingerprint se računa iz **istog** snapshota koji se upisuje, u istoj naredbi:

```ts
const appliedIntegrity = computeConfigSnapshotIntegrity(appliedSnapshot);
const promoted = await transaction.configVersion.updateMany({
  where: { id: candidate.id, status: candidate.status },
  data: { status: 'ACTIVE', activatedAt: new Date(), snapshot: appliedSnapshot,
          snapshotHash: appliedIntegrity.hash, snapshotBytes: appliedIntegrity.bytes },
});
```

Invarijanta sada vrijedi po konstrukciji: **red odgovara onome što je upisan**. Ručno računanje/„popravljanje” hash-a izvana više nije potrebno, a `W3.68` redakcija je već radila istu stvar na svom putu.

## 3. Dokazi

| Test | Šta dokazuje |
| --- | --- |
| `persist-activated-config-version.spec.ts` — „stores the hash of the applied snapshot, not the hash of the candidate” | promovisani `updateMany` nosi `snapshotHash`/`snapshotBytes` **primijenjenog** snapshota i razlikuje se od kandidatovog |
| isti fajl — „leaves a row the read path accepts, instead of one that answers 409 later” | `readConfigSnapshotIntegrityState(stored) === 'ok'`, `readVerifiedConfigSnapshot` ne baca — tačno ono što je `shadow` tražio |
| `config-version-activation.integration.spec.ts` — „reads back ok when the promoted snapshot and its fingerprint were written together” | **pravi PostgreSQL**: JSONB round-trip ne pomjera serijalizaciju; hash pročitanog reda jednak je upisanom |
| isti fajl — „reports corrupt when the snapshot was replaced and the fingerprint was not” | negativna kontrola: isti scenario **bez** popravke i dalje bude `corrupt`, pa regresija ne može proći tiho |

Rezultati lokalno: `jest src/modules/config-versioning` **47 suita / 308 testova** (prije izmjene 308; novi testovi u `persist-activated-config-version` 18 → **20**), integracioni spec se izvršava u `Backend PostgreSQL + Redis integration` jobu.

## 4. Popravka već otrovane instalacije

Deploy sam po sebi ne oslobađa stack: red koji je već promovisan sa pogrešnim fingerprintom ostaje „corrupt”. Ne prepisuje se hash ručno (time bi dokaz nestao). Postupak je u [`ops/runbook/e2e-stack-outage.md` §8](../../../ops/runbook/e2e-stack-outage.md#8-popravka-aktive-verzije-sa-pogrešnim-fingerprintom):

1. snimi novu verziju iz živog stanja (`POST /config-versions`),
2. `validate`, pa aktiviraj sa razlogom,
3. otrovani red prestaje biti `ACTIVE` (aktivacija **ne čita** snapshot prethodnika) i ostaje u tabeli kao dokaz; `config-version-snapshots verify` ga i dalje prijavljuje.

## 5. Šta nije urađeno i zašto

- **Nema novog audit action-a** (`config_version.snapshot_repaired`): popravka je „snimi i aktiviraj”, što već ima svoj audit trag (`config_version.activate`) i change-log. Novi action bi tražio izmjenu audit registara i frontend labela bez ijednog događaja koji ga koristi.
- **Nema migracije**: kolone `snapshotHash`/`snapshotBytes` postoje od `W3.67`.
