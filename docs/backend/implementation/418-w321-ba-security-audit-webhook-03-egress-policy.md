# W3.21 — `BA-security-audit-webhook-03`: cilj izvoza nije više proizvoljan

**Datum:** 2026-12-04
**Nalaz:** [`BA-security-audit-webhook-03`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-03--proizvoljan-https-cilj-omogućava-ssrf-i-plaintext-izvoz) (P1, `security-audit-webhook`)
**Veze:** audit 10 §5, §9 red 03; [`W3.20`](417-w320-ba-clog-04-central-redaction.md) (ista klasa problema: payload koji izlazi), `BA-security-audit-webhook-08` (batch budžet), `BA-security-audit-webhook-07` (entropy tajne)

## 1. Nalaz

Jedina provjera cilja bila je: `http` ili `https`, bez korisničkog imena i lozinke. Dokumentacija je **namjerno** dozvoljavala interne adrese i plaintext, a `isValidAuditWebhookUrl` je to i kodificirao.

Posljedica: SuperAdmin nalog (ili sesija) mogao je usmjeriti server-side `POST` sa **globalnim** sigurnosnim audit payloadom na:

- `http://127.0.0.1:9200/`, `http://[::1]:6379/` — loopback servise i control plane;
- `http://169.254.169.254/latest/meta-data/` — cloud metadata servis;
- internu mrežu (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`);
- bilo koju `http` adresu, pa je sadržaj putovao bez TLS-a.

HMAC potpisuje tijelo; ne sprječava da zahtjev **bude poslan** i ne čini plaintext povjerljivim. Redirect je bio odbijen (`redirect: 'error'`), ali to je bila jedina mrežna brana.

## 2. Politika: tri sloja, jedna odluka

Novi modul `security-audit-webhook.target-policy.ts` je čist (bez I/O), pa se cijela matrica testira bez socketa.

| sloj | pravilo | kod |
| --- | --- | --- |
| shema | `https` obavezno; `http` samo uz `allowInsecureHttp`; bez kredencijala | `INSECURE_HTTP`, `INVALID_URL` |
| klasa adrese | loopback, link-local (uključujući svaki metadata endpoint), unspecified, multicast — **nikad**; privatni rasponi i imena hostova — samo uz allowlistu | `BLOCKED_TARGET` |
| razrješenje | svi A/AAAA odgovori moraju proći; pobjednička adresa se **pinuje** | `BLOCKED_TARGET`, `DNS_FAILED` |

Dvije odluke su namjerne i zapisane ovdje da se ne „popravljaju" kasnije:

1. **Metadata i loopback su blokirani i preko allowliste.** Allowlista je operaterova izjava „ovuda smije"; metadata servis nije SIEM i nijedan `0.0.0.0/0` unos ne smije otvoriti `169.254.169.254` (`resolveAuditWebhookTarget` test to zaključava).
2. **HTTP nije zabranjen, nego uslovljen.** `allowInsecureHttp` je formalni riziko-izuzetak (izolovana mreža, dokumentovan rizik), podrazumijevano `false`. Zabrana bez izlaza bi na postojećim instalacijama tiho ugasila izvoz, a operater ne bi imao čime da ga vrati.

## 3. Zaštita od DNS rebindinga: pinovana adresa

`resolveAuditWebhookTarget` razriješi ime **jednom**, provjeri **svaki** odgovor i vrati adresu koja je prošla. Transport (`nodeAuditWebhookRequest`) tu adresu pinuje kroz `lookup` opciju `node:https` zahtjeva:

```ts
lookup: (_hostname, _options, callback) => callback(null, input.address, input.family)
```

Socket se više ne razrješava, pa drugi DNS odgovor ne može odvesti konekciju na drugu adresu. TLS identitet ostaje vezan za **ime** (`servername`), ne za IP — certifikat se i dalje provjerava protiv konfigurisanog hosta.

`fetch` je zamijenjen `node:https`/`node:http` transportom upravo zato što `fetch` ne dopušta pinovanje bez custom dispatcher-a. Redirect se i dalje ne prati: `3xx` je sada **eksplicitan** `REDIRECT_REFUSED` umjesto `NETWORK`, jer preusmjerenje vodi potpisani zahtjev na host koji politika nije vidjela.

Kodovi neuspjeha (u statusu kao `lastErrorCode`, nikad adresa): `INVALID_URL`, `INSECURE_HTTP`, `BLOCKED_TARGET`, `DNS_FAILED`, `REDIRECT_REFUSED`, `TIMEOUT`, `NETWORK`, `HTTP_<status>`.

## 4. Dvije nove postavke

| ključ | tip | podrazumijevano | validacija |
| --- | --- | --- | --- |
| `private.security.auditWebhook.allowedTargets` | tekst | prazno | imena hostova (tačno ili `*.domena`) ili CIDR blokovi; najviše 32 unosa; URL/port/`/33` se odbijaju |
| `private.security.auditWebhook.allowInsecureHttp` | logička | `false` | — |

Prazna allowlista znači „samo javne adrese", pa instalacija koja je radila sa javnim HTTPS prijemnikom nastavlja raditi bez izmjene. Interni prijemnik sada traži jedan unos u allowlisti — i to je cijela cijena uvođenja.

URL postavka ostaje **sintaksna** (`http`/`https`, bez kredencijala): egress odluka zavisi od DNS-a i allowliste, pa se ne može donijeti u validatoru jednog polja. Zato je odluka na mjestu slanja, a status pokazuje `INSECURE_HTTP`/`BLOCKED_TARGET` umjesto tihog neuspjeha.

## 5. Dokaz

| spec | šta dokazuje | testova |
| --- | --- | --- |
| `security-audit-webhook.target-policy.spec.ts` | 16 zabranjenih IPv4/IPv6 (uključujući `::ffff:` i NAT64 oblike metadata adrese), 10 privatnih, 6 javnih; shema i kredencijali; metadata/loopback i preko `0.0.0.0/0`; CIDR allowlist; rebinding (javna + privatna odgovor → odbijeno); DNS greška; smeće iz resolvera; validatori novih postavki | 42 |
| `security-audit-webhook.spec.ts` | pinovana adresa stiže u transport; potpis i timestamp; `REDIRECT_REFUSED`, `HTTP_500`, `NETWORK`, `TIMEOUT`, `INVALID_URL`, `INSECURE_HTTP`; politika se prenosi uz svaki batch; `BLOCKED_TARGET` je neuspjeh bez pomjeranja kursora | 30 |

Ukupno `jest src/modules` **1008 suite / 6297 testa**, `jest src/common` **51 / 313**, `tsc`, ESLint, `wiring:check` (99 kontrolera / 638 ruta) — zeleno. Nijedan postojeći test nije mijenjan osim poster bloka, koji je morao promijeniti transport.

## 6. Granica

- **Egress proxy / network policy van aplikacije** nije dio ovog paketa; aplikacija sada ne šalje na zabranjene adrese, ali mrežna politika (npr. egress firewall na nivou klastera) ostaje odbrana u dubini.
- **mTLS** nije uveden: TLS identitet prijemnika dokazuje se standardnom verifikacijom certifikata prema imenu hosta. mTLS bi bio nova postavka sa certifikatom/ključem i zaseban paket.
- **Batch budžet/redaction schema** je `BA-security-audit-webhook-08`; **entropy/rotacija tajne** je `-07`; **24h drop** je `-01`.
- Allowlista se ne validira prema DNS-u pri snimanju (host koji još ne postoji je legitiman prije setup-a); provjera je pri slanju, sa kodom u statusu.
