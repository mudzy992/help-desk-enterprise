# W3.73 — `BA-clog-09`: akter je činjenica o trenutku, ne join o sadašnjosti

**Datum:** 2026-12-22
**Nalaz:** [`BA-clog-09`](../audits/43-change-log.md#10-actor-lifecycle) (`actorUserId` sa `onDelete:SetNull` + live `displayName` gube/stvaraju retroaktivnu atribuciju, P2)
**Veze:** [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (hash chain — atribucija je dio envelopea v2), [`W2.47`](../../../backend/src/modules/users/user-delete-audit.ts) (na delete putu se ime ne čita), anonimizacija (`W3.13`, `BA-privacy-02`)
**Migracija:** `20271222100000_w373_change_log_actor_snapshot` — **add-only**, bez backfill-a.

## 1. Defekt: dvije suprotne greške na istom polju

`ChangeLog.actorUserId` je bio jedini zapis o tome ko je djelovao, i to kao **strani ključ sa `onDelete: SetNull`**, dok je read path radio join na živu `User` tabelu. Isti dizajn je griješio u oba smjera:

| situacija | šta se desilo | zašto je to netačno |
| --- | --- | --- |
| **rename** | `listChangeLogs` je prikazivao `user.displayName` **sada** | historija je tvrdila ime koje u trenutku promjene nije postojalo; promjena imena je retroaktivno prepisala prikaz |
| **delete** | FK je postao `NULL` | red je ostao bez aktera i postao nerazlučiv od sistemske akcije |

Nijedno od toga nije kozmetika: change log je zapis o odgovornosti, a odgovornost koja se mijenja kad se promijeni ime ili se obriše nalog nije zapis.

## 2. Rješenje: snapshot u trenutku upisa

Tri kolone, sve `NULL`-abilne, upisuje **recorder** unutar iste transakcije koja izvršava promjenu:

| kolona | značenje |
| --- | --- |
| `actorType` | `system` (nema ljudskog aktera) ili `user`; `NULL` = red je stariji od snapshota |
| `actorSubject` | **kopija** id-a aktera; nije referenca, pa je nijedan cascade ne može obrisati |
| `actorLabel` | ime **u trenutku upisa**, zamrznuto; read path ga koristi umjesto živog imena |

- **Zašto kopija, a ne FK:** `onDelete: SetNull` je ispravan za „živu vezu" (korisnik ne postoji → nema linka) i pogrešan za dokaz. Zato su oba: `actorUserId` ostaje live link, `actorSubject` je zapis.
- **Zašto čitanje pri upisu:** ime se čita jednom, u transakciji promjene, iz istog klijenta. Nema naknadnog join-a za prikaz, pa rename nema kuda da „uđe" u historiju.
- **Zašto `system` nije `NULL`:** red bez aktera i red sa akterom kojeg ne poznajemo nisu isto. `NULL` u `actorType` je rezervisan za redove prije ovog paketa — i read path ih prijavljuje kao `unknown`, ne kao `system`.

### 2.1 Zašto nema backfill-a

Backfill bi popunio `actorLabel` **današnjim** imenom, što je upravo tvrdnja koju ovaj paket ukida: ime danas nije ime tada. Zato stariji redovi ostaju bez snapshota, a read path za njih vraća `actorType: 'unknown'` i — da ne izgubi aktera kojeg još može razriješiti — prikazuje živo ime kroz join. To je jedina tačka gdje se staro ponašanje zadržava, i ona je eksplicitno označena, a ne prećutna.

### 2.2 Zadnja šansa pri brisanju naloga

`preserveChangeLogActorSubject` (pozvan iz `deleteUser` unutar iste transakcije, u imenovanoj maintenance sesiji) kopira `actorUserId` u `actorSubject` za redove koji snapshota nemaju. Kopira se **identifikator koji red već sadrži**, ne ime: `W2.47` je odlučio da se na delete putu ime ne čita, a ime „uhvaćeno" u trenutku brisanja bilo bi tvrdnja o danu promjene koju niko ne može potkrijepiti. Filter je `actorSubject: null`, pa kopija nikad ne pregazi snapshot nastao dok je nalog još postojao.

## 3. Atribucija je dio envelope-a (hash v2)

W3.72 je hashirao `actorUserId`. Da su `actorType`/`actorSubject`/`actorLabel` ostali izvan envelopea, red bi se mogao **re-atribuirati i dalje verifikovati** — zaštita bi pokrivala sve osim pitanja „ko je to uradio".

- `hashVersion = 2` dodaje tri polja u payload; `v1` payload ostaje netaknut (redovi napisani prije ovog paketa se provjeravaju envelopeom pod kojim su napisani).
- Verzija se **čita iz reda**, a ne zaključuje iz praznih kolona: v2 red bez imena (nalog obrisan prije upisa) mora se i dalje verifikovati kao v2.
- Nepoznata verzija je **prekid**, ne „nepoznato pa u redu": verifier koji ne zna kako da provjeri red ne smije ga proglasiti ispravnim.

## 4. Erasure: ime odlazi, subjekt ostaje

Anonimizacija je do sada čistila `reason`/`diff` redova koji imenuju subjekta. Sada čisti i `actorLabel` redova koje je subjekt **napisao** — to je njihovo ime, u svakom redu koji su ikad dodali. Marker je `[erased]`, `actorSubject` se ne dira.

To je granica koju dokument eksplicitno postavlja: **ime je lični podatak, činjenica da je isti akter napisao n redova je odgovornost.** Brisanje reda radi uklanjanja imena bilo bi pogrešno i tehnički (lanac bi pukao na svakom kasnijem redu) i semantički (istorija bi tvrdila da se promjena nije desila).

## 5. Površina

- **Schema/migracija:** tri kolone + `ChangeLog_actorSubject_idx`; migracija ne dira nijedan red (nema maintenance sesije, nema sealing-a).
- **Modul:** novi `change-log-actor.ts` (`changeLogActorSnapshot`, `readChangeLogActorSnapshot`, `describeChangeLogActor`) i `preserve-change-log-actor.ts`; `record-change-log.ts` čita snapshot i upisuje ga; `append-change-log-chain-entry.ts` hashira v2; `compute-change-log-hash.ts` dobija verziju kao parametar; `verify-change-log-chain.ts` bira envelope po `hashVersion`.
- **Read API:** `ChangeLogListEntry` + `actorType`, `actorSubject`, `actorDeleted`, `actorLabelErased`; `actorDisplayName` je sada snapshot (uz fallback za stare redove). Routing i SLA DTO-ovi prosljeđuju ista polja. Nijedan postojeći potrošač nije mijenjan — ticket history (`actorName`) automatski dobija zamrznuto ime.
- **Brisanje:** `deleteUser` → `preserveChangeLogActorSubject` (maintenance sesija).
- **Erasure:** `anonymization-executor` postavlja marker na `actorLabel` za redove subjekta.
- **CLI:** `change-log-integrity` čita nove kolone; `verify` time pokriva i atribuciju.

## 6. Dokaz

- **`change-log-actor.spec.ts` (12):** system/user snapshot, čitanje naloga jednom, sistemska akcija ne pita bazu, obrisan nalog → subjekt bez imena, dubl bez `user` delegate-a, i šest slučajeva read opisa (system, snapshot pobjeđuje živo ime, obrisan, izbrisano ime, `unknown` za stare redove, `unknown` bez aktera).
- **`preserve-change-log-actor.spec.ts` (5):** kopija id-a uz `actorSubject: null` filter, maintenance sesija (toggle literal + razlog kao parametar), nikad ne pregazi snapshot, sistemski red ne radi ništa.
- **`list-change-logs.spec.ts` (5):** read model — zamrznuto ime, obrisan nalog, `[erased]`, `system`, `unknown` za stare redove.
- **`compute-change-log-hash.spec.ts` (20, +6):** v2 mijenja hash za svako od tri polja, v1 envelope ne sadrži snapshot, `null` ≠ prazan label.
- **`append-change-log-chain-entry.spec.ts` (9, +2):** novi redovi su v2, snapshot ulazi u link, sistemska akcija se hashira kao `system`.
- **`verify-change-log-chain.spec.ts` (16, +5):** v1 red se verifikuje svojim envelopeom, v1 red *proglašen* v2 je prekid, izmijenjen `actorLabel` je `HASH_MISMATCH`, zamijenjen akter je `HASH_MISMATCH`, nepoznata verzija je prekid.
- **`record-change-log.chain.spec.ts` (7, +3):** snapshot se čita i upisuje pri upisu, obrisan nalog → subjekt bez imena, sistemska akcija bez lookupa.
- **`change-log-actor.integration.spec.ts` (4, PostgreSQL):** rename ne mijenja zapis, delete čuva subjekt i ime uz `actorDeleted`, legacy red dobija kopiju id-a bez izmišljenog imena, lanac se i dalje verifikuje.
- **`anonymization.integration.spec.ts` (+1, PostgreSQL):** erasure postavlja `[erased]`, subjekt ostaje, JSON reda ne sadrži ime.
- **`delete-user.spec.ts` (8 postojećih):** brisanje prolazi kroz maintenance sesiju i kopiju subjekta.
- **Lokalno:** pun backend `1075 suita / 6813 testova`; `nest build` i `eslint` čisti; `check-migration-policy` (145 migracija) zelen.

## 7. Ograničenja (zapisana)

1. **Redovi prije W3.73 nemaju snapshot.** Njihov `actorType` je `NULL`, prikaz koristi živo ime, a poslije brisanja naloga ostaje samo `actorSubject` (kopiran pri brisanju) — bez imena.
2. **Erasure uklanja ime, ne i subjekt.** To je namjerno: subjekt je ono što drži odgovornost. Ko subjekt poveže sa osobom je stvar `User` tabele koja se anonimizuje.
3. **Snapshot je ime, ne identitet.** Ako dvije osobe dijele ime, `actorLabel` ih ne razlikuje — `actorSubject` ih razlikuje. Prikaz koji tvrdi suprotno bio bi pogrešan.
4. **Brisanje naloga ne uklanja ime iz historije.** To radi anonimizacija (erasure), koja ima pravni osnov i prolazi kroz manifest; običan `deleteUser` je administrativna radnja i ne tvrdi da je erasure.
5. **`preserveChangeLogActorSubject` je i dalje unutar istog DB credentiala.** Kao i maintenance sesija iz W3.72, sprječava tiho prepisivanje i ostavlja trag, ne sprječava vlasnika credentiala.
