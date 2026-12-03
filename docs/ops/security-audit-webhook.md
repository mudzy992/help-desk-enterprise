# Webhook izvoz sigurnosnog dnevnika

> Paket 5.4.2 (stavka 3). Izvoz šalje događaje **autentikacije i sigurnosti** iz
> revizijskog dnevnika na HTTP adresu koju operator odredi (SIEM kolektor, log
> pipeline ili prijemnik). Isporuka je **najmanje jednom** (at-least-once); prijemnik
> treba da odbaci duplikate po `events[].id`.

## Šta se šalje

- Samo redovi čija akcija počinje sa `auth.` ili `security.` (isti skup koji vidi
  sigurnosni dnevnik). Ostali revizijski redovi se ne šalju.
- **Samo događaji zapisani nakon uključivanja.** Nema naknadnog slanja historije.
  Trenutak uključivanja je onaj u kojem je promjena `enabled` **sačuvana**, ne
  trenutak prvog izvoza: događaji zapisani između potvrde prekidača i prvog
  ciklusa (ili restarta radnika) se šalju. Dok je izvoz isključen, kursor prati
  najnoviji red, pa se događaji iz perioda isključenosti ne šalju naknadno —
  ponovno uključivanje može izvesti najviše jedan interval iz tog perioda.
  Duplikat prijemnik odbacuje po `events[].id`; propušten sigurnosni događaj
  nije prihvatljiv.
- Metapodaci reda se šalju onako kako su upisani u dnevnik (već pseudonimizovani
  tamo gdje je to propisano). Lozinke, hešovi i tajne se nikada ne upisuju u dnevnik.

## Postavke

Sve postavke su u kategoriji `private.security` (ključevi `private.security.auditWebhook.*`):

| Ključ | Tip | Podrazumijevano | Napomena |
|---|---|---|---|
| `enabled` | logička vrijednost | `false` | Može se uključiti tek kad su adresa i tajna popunjeni. |
| `url` | tekst | prazno | Bez korisničkog imena i lozinke; najviše 2048 znakova. `https` je obavezan osim uz uključen `allowInsecureHttp`. |
| `secret` | tajna | nije postavljena | HMAC-SHA256 ključ. Vrijednost se nakon snimanja ne prikazuje. |
| `allowedTargets` | tekst | prazno | Eksplicitna egress allowlista: imena hostova (tačno ili `*.domena`) ili CIDR blokovi, odvojeni zarezom; najviše 32 unosa. Prazno = samo javne adrese. |
| `allowInsecureHttp` | logička vrijednost | `false` | Formalni sigurnosni izuzetak: dozvoljava plaintext `http`. Uključuje se svjesno, uz dokumentovan rizik. |

### Mrežna politika (W3.21)

Cilj se validira **prije** svakog slanja, a adresa se potom **pinuje** za konekciju
(`lookup` vraća upravo provjerenu adresu), pa odgovor DNS-a koji se promijeni između
provjere i spajanja ne stiže do socketa:

1. `https` bez izuzetka; URL bez korisničkog imena i lozinke.
2. Loopback (`127.0.0.0/8`, `::1`), link-local (`169.254.0.0/16`, `fe80::/10`) — uključujući
   svaki cloud metadata endpoint (`169.254.169.254`) — nedostupno (unspecified) i multicast
   su **uvijek blokirani**, čak i kad bi ih allowlista pokrila.
3. Privatni rasponi (RFC 1918, CGNAT `100.64.0.0/10`, `fc00::/7`, …) i imena hostova prolaze
   samo ako su na allowlisti (tačno ime, `*.domena` ili CIDR koji pokriva adresu).
4. Svi A/AAAA odgovori moraju proći; jedan zabranjen odgovor odbija cijeli cilj.
5. Redirect se ne prati — `3xx` je neuspjeh (`REDIRECT_REFUSED`), jer bi preusmjerenje
   odvelo potpisani zahtjev na host koji politika nije vidjela.

Kodovi neuspjeha u statusu: `INVALID_URL`, `INSECURE_HTTP`, `BLOCKED_TARGET`, `DNS_FAILED`,
`REDIRECT_REFUSED`, `TIMEOUT`, `NETWORK`, `HTTP_<status>`. Adresa se nikada ne loguje.

Redoslijed: prvo `url` i `secret`, pa `enabled`. Za promjenu adrese prvo isključite
izvoz. Postavke se unose na ekranu **Administracija → Sigurnost → Sigurnosne postavke**, red
„Izvoz revizijskog dnevnika na webhook“ (od `b030755a`; samo SUPER_ADMIN). Isti ključevi se mogu unijeti i kroz API
postavki (`PUT /settings` ili `PUT /settings/batch`). Korisnički opis je u `docs/user-guide/webhook-izvoz-dnevnika.md`.

## Zahtjev i potpis

Svaki batch je `POST` sa `Content-Type: application/json` i zaglavljima:

- `x-helpdesk-timestamp` — Unix vrijeme u sekundama;
- `x-helpdesk-signature` — `sha256=` + heks HMAC-SHA256 nad `timestamp + "." + tijelo`
  (tijelo je tačan niz bajtova koji je poslan).

Tijelo:

```json
{
  "schemaVersion": 1,
  "source": "help-desk-enterprise",
  "sentAt": "2026-10-12T10:00:00.000Z",
  "events": [
    {
      "id": "cm...",
      "occurredAt": "2026-10-12T09:59:12.341Z",
      "action": "auth.login_failed",
      "entityType": "User",
      "entityId": "…",
      "actorUserId": null,
      "requestId": "…",
      "metadata": {}
    }
  ]
}
```

Provjera na prijemniku (Node.js, `rawBody` mora biti neizmijenjen tekst):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';
function verify(rawBody, timestamp, signature, secret) {
  const expected = 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
```

Prijemnik treba odbiti zahtjev sa zastarjelim `timestamp` (npr. starijim od 5 minuta), što sprječava ponavljanje.

## Ponašanje kod grešaka

- Worker pokušava svake minute; razmak ne raste (fiksni ritam ponavljanja).
- Zahtjev ima rok od 5 sekundi. Preusmjeravanja se odbijaju.
- Uspjeh je samo odgovor 2xx. Svaki drugi ishod (`HTTP_<status>`, `TIMEOUT`, `NETWORK`,
  `INVALID_URL`) znači da kursor ostaje i isti batch se šalje ponovo.
- Ako neuspjeh traje duže od **24 sata**, sve čekajuće redove odbacuje se. Broj
  odbačenih se dodaje u brojač; kursor skače na najnoviji red.
- Redovi mlađi od 10 sekundi se ne šalju, da kasno upisani red ne bi bio preskočen.

## Praćenje

- Logovi workera: `security_audit_webhook_sent=<n>` i
  `security_audit_webhook_failed code=<kod> dropped=<n> pending_since=<vrijeme>`.
  Adresa, tajna i tijelo odgovora se nikada ne loguju.
- Brojači (poslano, neuspjesi, odbačeno, zadnji uspjeh, zadnji kod) su u tabeli
  `SecurityAuditWebhookState`.
- Pločica **Izvoz na webhook** (kartica Sigurnosne metrike, samo SUPER_ADMIN) čita ta stanja preko
  `GET /security/metrics/audit-webhook` (`Cache-Control: no-store`; bez adrese, tajne i tijela odgovora).
- Alarm `security.auditWebhook.stalled` (slug `security_auditWebhook_stalled`): UPOZORENJE kad je prvi neuspjeh
  bez uspješne isporuke stariji od 15 min, KRITIČNO od 60 min. Pragovi su fiksni; 2 / 2 provjere. Uputstvo:
  [`#audit-webhook-stalled`](../../ops/runbook/ALERTS.md#audit-webhook-stalled).

## Karantena i ponovno slanje (W3.21+)

Prije W3.22 duga neisporuka je **trajno brisala** backlog: nakon 24 sata cursor je preskakao redove,
a jedini trag je bio brojač `droppedTotal`. Sada se preskočeni raspon zapisuje kao
`SecurityAuditWebhookDeadLetter`:

| polje | značenje |
|---|---|
| `from*`/`to*` | granice kursora (createdAt + id) preskočenog raspona |
| `eventCount`, `firstEventId`, `lastEventId` | koliko je događaja preskočeno i koji su prvi/zadnji |
| `reason`, `lastErrorCode` | zašto (`GIVE_UP`) i zadnja greška koja je dovela do toga |
| `expiresAt` | granica čuvanja: **30 dana** |

Ponašanje:

1. Nakon 24 sata neuspjeha raspon ide u karantenu **prije** nego što se cursor pomjeri — prekid
   između ta dva koraka ostavlja ili stari cursor (ponovni pokušaj) ili karantenu, nikad tihi preskok.
2. Novi događaji nastavljaju da teku (izvoz se ne blokira zauvijek na mrtvom prijemniku).
3. U prvom **zdravom** ticku izvoz ponovo šalje do 2 raspona po ticku, najstarije prvo; prekid na
   prvom neuspjehu zaustavlja replay, a raspon ostaje `PENDING` sa `replayAttempts + 1`.
4. Kada raspon pređe 30 dana ili audit redovi više ne postoje, prelazi u `EXPIRED` sa `missingEvents`
   — to je dokumentovan terminalni quarantin, ne „isporučeno".
5. Pločica prikazuje `quarantine.pending`, `quarantine.expired` i trajne brojače; alarm
   `security.auditWebhook.stalled` je UPOZORENJE dok nešto čeka, KRITIČNO kad nešto istekne.

Redoslijed na prijemniku: replay stiže **poslije** novijih događaja (cursor je već naprijed). Svaki
događaj nosi svoj `createdAt`, pa prijemnik slaže po vremenu događaja, a ne po vremenu prijema.

## Poznata ograničenja

- Pločica i alarm pokazuju stanje isporuke, a ne sadržaj događaja; pojedinačne događaje provjeravate na prijemniku.
- `http` adresa šalje tijelo bez enkripcije; radi samo uz uključen `allowInsecureHttp` i ostaje
  formalni rizik izvan izolovane mreže. Za sve ostalo koristite `https`.
- Red sa vremenom nastanka starijim od kursora za više od 10 sekundi (kasni upis) bi bio preskočen. Ovo je rijetko i prihvaćeno.
