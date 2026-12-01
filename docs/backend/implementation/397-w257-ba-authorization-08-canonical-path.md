# W2.57 — `BA-authorization-08`: kanonska normalizacija putanje u read-only režimu

**Datum:** 2026-12-01
**Nalaz:** [`BA-authorization-08`](../audits/02-authorization.md#ba-authorization-08--exact-path-normalizacija) (P3, `authorization`)
**Veze:** [`W2.27`/361](361-w227-ba-authorization-03-read-only-route-census.md) (registry po handleru), [`W2.56`/395](395-w256-ba-authorization-07-single-policy-guard.md) (isti sloj), [`W2.56a`/396](396-w256a-e2e-spec-selector-census.md) (mapa specova)

## 1. Šta je nalaz tvrdio i šta je izmjereno

Audit je zapisao: *„read-only izuzeci koriste exact string set poslije uklanjanja queryja, ali ne normalizuju
završni `/`; `/directory-sync/read` i `/directory-sync/read/` klasifikuju se različito."*

Prvi dio te rečenice **više nije tačan** i to je važno reći prije popravke: od `W2.27` izuzeci ne putuju s
putanjom — klasifikacija je prvo `Controller.method` iz registryja, a putanja se koristi samo kao **fallback**
kada handler nije katalogizovan. Završni `/` na tom fallbacku nikada nije ni pravio razliku, jer prefiks
rezolver poredi `normalized === prefix || normalized.startsWith(prefix + '/')`.

Izmjereno (2026-12-01, `resolveAdminReadOnlyModule` + `classify(..., POST)`):

| Putanja | `resolve` prije | `POST` prije | `resolve` poslije |
| --- | --- | --- | --- |
| `/settings` | `settings` | mutacija | `settings` |
| `/settings/` | `settings` | mutacija | `settings` |
| `/settings//nested` | `settings` | mutacija | `settings` |
| `/settings/?flag=1` | `settings` | mutacija | `settings` |
| **`//settings`** | **`null`** | **`null` → režim se ne primjenjuje** | `settings` |
| **`/SETTINGS`** | **`null`** | **`null` → režim se ne primjenjuje** | `settings` |

Dakle prava divergencija nije bila završni `/`, nego **velika slova** (i, u teoriji, dupli `/`).

## 2. Šta router stvarno radi (izmjereno na Expressu iz ovog repoa)

Skript pokrenut nad `backend/node_modules/express`, ruta `POST /settings/rules`:

| Zahtjev | Odgovor | `req.path` koji vidi interceptor |
| --- | --- | --- |
| `/settings/rules` | 200 | `/settings/rules` |
| `/Settings/Rules/` | **200** | `/Settings/Rules/` |
| `/SETTINGS/RULES` | **200** | `/SETTINGS/RULES` |
| `/settings/rules/` | 200 | `/settings/rules/` |
| `//settings/rules` | **404** | — |

Dvije posljedice:

1. **Case-insensitive routing je stvaran.** `POST /SETTINGS/security` stiže do handlera, a klasifikator je prije
   vraćao `null` — read-only režim se uopšte nije primjenjivao. To je bila jedina mjerljiva rupa, i to fail-open.
2. **Dupli `/` se ne rutira** (404), pa je kolabiranje odbrambena mjera prema proxyju koji prepisuje putanju, ne
   drugi ulaz.

## 3. Korekcija

`normalizeHttpPath` sada vraća kanonski oblik, sa svakim korakom vezanim za izmjereno ponašanje routera:

```ts
const pathOnly = (raw.split('?')[0] ?? '').split('#')[0] ?? '';   // query/fragment ne ulaze u routing
const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
const collapsed = withLeadingSlash.replace(/\/{2,}/g, '/').replace(/\/+$/, ''); // dupli i završni '/'
return (collapsed.length === 0 ? '/' : collapsed).toLowerCase();  // Express: caseSensitive=false
```

Pravac je **fail-closed**: putanja sada pogađa **više** prefiksa nego prije, nikad manje. Hijerarhija
autoriteta je nepromijenjena — registrovani handler i dalje pobjeđuje putanju, pa izuzeci ostaju vezani za
`Controller.method`, a ne za URL.

Dodatno, test čuva **kanonski oblik samog registryja**: svaka registrovana ruta i svaki prefiks modula moraju
biti jednaki svojoj normalizaciji (uz zamjenu `:param` placeholdersima, jer parametri zadržavaju camelCase ime).
Time nova registracija u nestandardnom obliku ne može tiho unijeti istu klasu greške.

## 4. Dokaz da test nije prazan

Novi testovi su pušteni i nad **starom** implementacijom (`git checkout -- classify-admin-read-only-request.ts`):

| Implementacija | Rezultat speca |
| --- | --- |
| stara (`normalizeHttpPath` bez kanonizacije) | **14 failed**, 8 passed |
| nova | **22 passed** |

To je razlika između „test prolazi" i „test mjeri ovo".

## 5. Ostale provjere

| Provjera | Rezultat |
| --- | --- |
| `npx jest src/modules/authorization` | **30 suite / 201 test** prolazi (2 skipped) |
| `npm run build` | ✓ |
| `npx eslint` (oba fajla) | ✓ |
| `npm run wiring:check` | 99 controllera / **637 ruta** (nepromijenjeno) |
| `node scripts/check-route-test-coverage.mjs` | **142/350** (nepomaknuto) |

## 6. Granica

- **Nema browser dokaza.** Nijedan `e2e/tests` spec ne uključuje read-only režim; mapa selektora za
  `authorization/**` vozi `01,38` (RBAC ekrani), što ovu klasifikaciju ne dira. Garant je unit nivo — i tako je
  zapisan, ne kao „prošlo je E2E".
- Dupli `/` nije rutabilan na Expressu, pa je ta polovina popravke odbrambena, a ne dokazana kao ranjivost.
- Normalizacija ne dekodira `%2F`/`%73`: Express ruta ne matcha percent-encoded literal, pa takav zahtjev završi
  kao 404 prije interceptora. Ako se ikad uvede dekodiranje na ulazu, ovo je mjesto koje treba ponovo izmjeriti.
- Case-insensitive ponašanje zavisi od Express opcije `caseSensitive` (default `false`). Ako se router ikad
  prekonfiguriše na case-sensitive, klasifikator bi bio **stroži** od routera — i dalje fail-closed, ali tada
  normalizacija treba da prati novu opciju.

## 7. Reference

- Kod: `backend/src/modules/authorization/classify-admin-read-only-request.ts`
- Test: `backend/src/modules/authorization/classify-admin-read-only-request.spec.ts` (22 testa, 14 novih)
- Registry: `backend/src/modules/authorization/admin-read-only-route-registry.ts`
- Nalaz: [`02-authorization.md` §10](../audits/02-authorization.md#ba-authorization-08--exact-path-normalizacija)
