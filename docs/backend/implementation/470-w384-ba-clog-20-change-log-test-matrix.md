# W3.84 — `BA-clog-20`: matrica tokova umjesto rečenice „2/2 suitea"

**Datum:** 2026-12-11
**Nalaz:** [`BA-clog-20`](../audits/43-change-log.md#16-registar-nalaza) (Samo 2 testa; recorder/list/schema/redaction/transaction/tamper tokovi nisu direktno testirani, P3)
**Veze:** [`W3.79`](447-w379-ba-clog-15-mutation-coverage.md) (guard koji je uzor), [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (lanac i checkpoint), [`W3.73`](441-w373-ba-clog-09-actor-snapshot.md) (akter), [`W3.74`](442-w374-ba-clog-10-bounded-history-reads.md) (čitanje), [`W3.76`](444-w376-ba-clog-12-change-log-retention.md) (retention), [`W3.78`](446-w378-ba-clog-14-change-log-correlation.md) (korelacija), [`W3.80`](466-w380-ba-clog-16-change-log-diff-budget.md) (budžet), [`W3.81`](467-w381-ba-clog-17-canonical-json-order.md) (kanonski red), [`W3.82`](468-w382-ba-clog-18-actor-kinds.md) (vrste aktera), [`W3.83`](469-w383-ba-clog-19-read-order-tie-break.md) (tie-break)
**Migracija:** **nema** — paket ne dira šemu, upite ni hash.

## 1. Defekt

§14 audita je tvrdio dvije stvari istovremeno:

```text
Pokrenuta oba direktna suitea … Rezultat: 2/2 suitea prošla; 2/2 testa prošla.
Nisu dokazani: missing/null, empty object/array, … cross-module mutation coverage.
```

Obje su bile **tačne u trenutku pisanja** i obje su bile **beskorisne kasnije**. Do `W3.83` modul je imao **45 spec fajlova i 395 testova** (372 aktivna, 23 integraciona koja traže Postgres), pa:

- niko nije mogao iz dokumenta saznati **koji** spec dokazuje koji tok — mapa je postojala samo u glavi onoga koji je paket pisao;
- niko nije mogao saznati da je neki dokaz **nestao**: preimenovan `it(...)` ili obrisan spec ne obara nijedan test, jer nijedan test ne zna da je taj dokaz bio obećan.

Prava rupa koju je matrica našla nije bila „nedostaje 20 testova" — nego **jedan kod greške bez ijednog testa koji ga imenuje**. `CHANGE_LOG_CHAIN_RECORD_INVALID` (`change-log.constants.ts`) emituje `readChangeLogCheckpointHeads`, a tri refusala u `change-log-checkpoint.spec.ts` provjeravala su samo `toThrow(ChangeLogError)`:

```ts
expect(() => readChangeLogCheckpointHeads({ setting: { ...heads.setting, hash: 'nope' } }))
  .toThrow(ChangeLogError);            // prolazi i ako kod postane DRUGI kod
```

Kod je mogao biti preimenovan, spojen sa drugim ili izbačen — bez ijednog crvenog testa. To je tačno klasa koju nalaz opisuje: *dokaz postoji, ali ne tvrdi ono što audit misli da tvrdi*.

## 2. Rješenje

### 2.1 `change-log-test-matrix.ts` — tabela umjesto rečenice

| izvoz | šta je |
| --- | --- |
| `changeLogAuditFlows` | **16** fraza iz §14 („Nisu dokazani: …") razbijenih u `id` + `phrase`; svaka mora biti pokrivena redom |
| `changeLogTestMatrix` | **18** redova: `id`, `claim` (jedna rečenica šta tok obećava), `auditFlows` (koje fraze ispunjava), `evidence` (`{ spec, test }`, tačan naslov testa) |
| `checkChangeLogTestMatrix(sources, matrix?, auditFlows?)` | čista funkcija: vraća `unknownSpecs`, `unknownTests`, `orphanSpecs`, `unmappedAuditFlows`, `emptyRows`, `duplicateIds`, `covered` |
| `parseChangeLogTestTitles(source)` | čita `it(...)`/`test(...)` naslove, uključujući `it.each([...])('…')`, `test.skip`, i **odmotava** `\uXXXX` i `\'` |
| `unprovenChangeLogErrorCodes(sources, codes?)` | kodovi iz `changeLogErrorCodes` koje **nijedan** spec ne imenuje (ni simbolom ni literalom) |

Redovi (18), sa brojem spec fajlova koje dokazuju:

| red | obećanje | fajlova |
| --- | --- | ---: |
| `diff-op-model` | odsutno / `null` / prazno su tri različite činjenice; create/delete zadržavaju smjer | 4 |
| `diff-arrays` | promijenjena lista je **jedna** zamjena, ne pomjeranje svakog elementa | 1 |
| `diff-pointer-paths` | ključ koji liči na put ostaje ključ (RFC 6901 escaping) | 3 |
| `diff-canonical-order` | red ključeva je red kodnih tačaka, totalan, bez ICU-a (`W3.81`) | 1 |
| `diff-compaction` | upisani diff nosi operaciju i put; čitač svake verzije ga razriješi | 3 |
| `diff-budget` | ne-JSON, preduboko, preširoko i preveliko se odbija **prije** upisa (`W3.80`) | 2 |
| `recorder-invariants` | rekorder odbija protivrječan red: prazan razlog, nepoznata akcija, tuđi resurs | 3 |
| `recorder-transaction` | izmjena i njen red se commit-uju ili vraćaju zajedno; root klijent je odbijen (`W3.16`) | 2 |
| `recorder-redaction` | tajna nikad ne stiže u red; marker i put stižu, za svaki tip entiteta (`W3.20`) | 3 |
| `recorder-chain` | svaki red je vezan za glavu particije i hashiran sa akterom i korelacijom (`W3.72`, `W3.78`) | 3 |
| `chain-verification` | prepisan, obrisan ili presložen red verifikator **imenuje** (`W3.72`) | 3 |
| `append-only-guard` | tabela odbija update/delete/truncate van imenovane sesije; skidanje aktera ide kroz ta vrata | 3 |
| `actor-attribution` | red čuva ko je djelovao kao činjenicu tog trenutka (`W3.73`, `W3.82`) | 2 |
| `correlation-idempotency` | red se može spojiti sa zahtjevom; replay se odbija, ne upisuje dvaput (`W3.78`) | 3 |
| `history-reads` | čitanje je ograničeno i scoped; red ima jedno mjesto sa `id` tie-breakom (`W3.74`, `W3.83`) | 4 |
| `retention-storage` | retention pečati prije brisanja, ne prelazi legal hold, ne briše bez checkpointa (`W3.76`) | 2 |
| `mutation-coverage` | svaka izmjena logovane tabele stiže do pisca ili ima napisan razlog (`W3.79`) | 2 |
| `proof-matrix` | **ova tabela se provjerava** — svaki red pokazuje na test koji postoji, nijedan spec nije siroče (`W3.84`) | 1 |

Ukupno: **45 spec fajlova**, **122 naslova testova**, **16/16** fraza audita.

### 2.2 `change-log-test-matrix.spec.ts` — guard koji pada na pet načina

Guard **čita fajlove modula sa diska** (`readdirSync(__dirname)`), pa ne može „saglasiti se" sa preimenovanjem koje nije vidio. Crven je kada:

1. red imenuje **naslov testa** kojeg u fajlu nema (dokaz je preimenovan);
2. red imenuje **spec fajl** kojeg nema (dokaz je obrisan);
3. postoji **spec fajl koji nijedan red ne pominje** (tabela je zaboravila tok, ili je fajl mrtav);
4. **fraza audita** nema red (rečenica koju tabela zamjenjuje);
5. **kod greške** nije imenovan ni u jednom specu (odbijanje koje niko ne traži po imenu).

Uz to: dupli `id`, red bez dokaza i red bez `claim`-a. Šest testova hrani checker **sintetičkim** redovima — guard koji se ne može zacrveniti ne dokazuje ništa o onome što gleda.

### 2.3 Popunjena rupa: kod odbijanja koji se čita

`change-log-checkpoint.spec.ts` sada traži kod, ne samo tip greške:

```ts
function expectChainRecordRefusal(run: () => unknown): void {
  let refusal: unknown;
  try { run(); } catch (error) { refusal = error; }
  expect(refusal).toBeInstanceOf(ChangeLogError);
  expect((refusal as ChangeLogError).code).toBe(changeLogErrorCodes.chainRecordInvalid);
}
```

Tri refusala (glava koja nije digest, granica bez timestamp-a ili `id`-ja, checkpoint koji nije mapa) sada tvrde `CHANGE_LOG_CHAIN_RECORD_INVALID`. **Dokaz da je bilo crveno:** privremeni spec je nad `git show HEAD` verzijom tog fajla vratio `unprovenChangeLogErrorCodes(...) ⇒ ['chainRecordInvalid']`; nakon izmjene vraća `[]`.

## 3. Dokaz

| provjera | rezultat |
| --- | --- |
| `npx jest src/modules/change-log/change-log-test-matrix.spec.ts` | **12/12** |
| `npx jest src/modules/change-log/change-log-checkpoint.spec.ts` | **20/20** (tri refusala sada sa kodom) |
| `npx jest src/modules/change-log` | **45 suita**: 40 prošlo, 5 preskočeno (integracioni, bez Postgresa); **372 testa prošla**, 23 preskočena |
| `npm run build` (`nest build`, heap 3072, `rm -rf dist`) | prolazi |
| `npm run lint` | **0 grešaka**, 13 upozorenja (sva izvan modula, zatečena) |
| `npm run audit:traceability` | v. izvještaj paketa |
| CI `Backend build + test` | v. izvještaj paketa (pun `npm test` je tamo, ne lokalno) |

## 4. Šta ovaj paket ne tvrdi

- **Ne mjeri pokrivenost.** Matrica tvrdi da *za svaki obećani tok postoji test koji ga imenuje*, ne da je svaka grana izvršena. To je mjera koju bi coverage alat dao, a ovdje bi bila lažna precizija.
- **Ne dokazuje raw SQL.** Ograničenje iz `W3.79` ostaje: skeniranje gleda Prisma delegate pozive; `$executeRaw*` nad logovanom tabelom mora pregledati čovjek.
- **Ne zamjenjuje integracione suite.** Pet integracionih suita (append-only trigger, transakcija, invarijante, akter, korelacija) traži Postgres i ovdje su preskočena; matrica ih **imenuje**, ali njihov dokaz daje `Backend PostgreSQL + Redis integration`.
- **Red je dobar koliko i naslov koji imenuje.** Ako neko preimenuje test i **istovremeno** popravi tabelu, guard je zelen — to je namjerno: tabela je izvor tvrdnje, a ne historija.
