# Odgovor e-mailom (dolazna pošta) — uputstvo za IT i admina

> Paket 2.3. Dizajn: `docs/plans/modules/2.3-odgovor-emailom.md`.

Korisnik ili agent odgovori na obavijest o tiketu u svom mail klijentu. Odgovor stiže u zajednički sandučić podrške (npr. `helpdesk@example.com`). Worker svakih 60 s čita sandučić, prepozna tiket i doda poruku na tiket u ime pošiljaoca. Poruka dobija oznaku „Putem e-maila”. Ostali učesnici dobijaju obavijest kao i za poruku napisanu u aplikaciji.

## 1. Preduslovi

1. **Način odgovora B.** U Postavke → E-mail treba postaviti „zajednički sandučić” (`shared_mailbox`) i Reply-To adresu sandučića. Bez toga korisnici nemaju kome odgovoriti, a kartica „Dolazna pošta” to prikazuje kao upozorenje.
2. **Tajna tokena.** Obavijesti nose potpisani `Message-ID` (`<r.<tiket>.<primalac>.<nonce>.<potpis>@domena>`). Po njemu se odgovor pouzdano veže za tiket i primaoca.
   - Tajna je `INBOUND_EMAIL_TOKEN_SECRET` (≥16 znakova) u okruženju backenda **i** workera.
   - Ako je prazna, izvodi se iz `MFA_ENCRYPTION_KEY` (HKDF).
   - Bez obje vrijednosti prepoznaje se samo `[T-000123]` u naslovu i stari thread `<ticket-…@…>` iz 1.5.
   - Promjena tajne poništava tokene u već poslanim mailovima. Ti odgovori se i dalje prepoznaju po broju u naslovu.
3. **Migracije.** Osnovni ugovor je `20261015090000_inbound_email`. Crash-safe replay iz ovog paketa zahtijeva i `20271031200000_inbound_email_crash_safe_recovery`; release migrator primjenjuje sve preostale migracije redom po ID-u prije restarta backenda/workera. Ne pokretati ručno SQL niti migraciju nad ciljnom bazom.

## 2. Office 365 — Microsoft Graph (preporučeno)

Radi IT klijenta, jednom:

1. Entra ID → App registrations → New registration, npr. „Help Desk – dolazna pošta”, single tenant.
2. API permissions → Microsoft Graph → **Application** → `Mail.ReadWrite`, zatim **Grant admin consent**.
3. Certificates & secrets → New client secret. Vrijednost se kopira odmah; zapisati i datum isteka.
4. **Ograničiti aplikaciju samo na sandučić podrške.** Bez ovoga aplikacija vidi sve sandučiće u tenantu. Postoje dvije opcije:
   - preporučeno, RBAC for Applications (Exchange Online PowerShell):
     ```powershell
     New-ServicePrincipal -AppId <client-id> -ObjectId <enterprise-app-object-id> -DisplayName "Help Desk inbound"
     New-ManagementScope -Name "HelpDeskMailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'helpdesk@example.com'"
     New-ManagementRoleAssignment -App <client-id> -Role "Application Mail.ReadWrite" -CustomResourceScope "HelpDeskMailbox"
     ```
     U tom slučaju se Graph dozvola iz koraka 2 može ukloniti (RBAC je dovoljan).
   - stariji način, Application Access Policy:
     ```powershell
     New-DistributionGroup -Name "HelpDesk-App-Scope" -Type Security -Members helpdesk@example.com
     New-ApplicationAccessPolicy -AppId <client-id> -PolicyScopeGroupId HelpDesk-App-Scope -AccessRight RestrictAccess -Description "Help Desk inbound"
     Test-ApplicationAccessPolicy -AppId <client-id> -Identity helpdesk@example.com   # AccessCheckResult: Granted
     ```
5. U aplikaciji (Postavke → Dolazna pošta) postaviti:
   - `provider = graph`;
   - `address = helpdesk@example.com`;
   - `graph.tenantId`, `graph.clientId`, `graph.clientSecret`.
6. Kliknuti „Testiraj konekciju” na kartici „Dolazna pošta (odgovor e-mailom)”, pa uključiti `private.inbound.enabled`.

Folderi `HelpDesk/Obradjeno` i `HelpDesk/Odbijeno` se kreiraju sami pod Inboxom.

**Istek tajne:** kartica pokazuje grešku `ENTRA_TOKEN_FAILED 401 invalid_client`. Nakon 3 uzastopne greške admini dobijaju in-app obavijest (jednom). Rješenje je nova tajna u postavkama.

## 3. IMAP (Gmail, drugi serveri, O365 preko IMAP-a)

| Server | host / port / TLS | Prijava |
|---|---|---|
| Gmail / Google Workspace | `imap.gmail.com` / 993 / da | app password (2FA uključen na nalogu) → `imap.password`, `authMethod = password` |
| Office 365 | `outlook.office365.com` / 993 / da | `authMethod = oauth2_entra` + Entra aplikacija iz §2 s dozvolom **Office 365 Exchange Online → IMAP.AccessAsApp** i `Add-MailboxPermission -Identity helpdesk@example.com -User <service-principal-id> -AccessRights FullAccess` |
| Ostali | po dokumentaciji servera | lozinka |

Port 993 koristi implicitni TLS, a ostali portovi STARTTLS kad je `imap.tls = da`.

### 3.1 Gmail — brzo podešavanje

Koristi se isti Gmail nalog i isti app password kao za SMTP. U Gmailu mora biti uključen IMAP (Settings → See all settings → Forwarding and POP/IMAP → Enable IMAP; na novijim nalozima je uvijek uključen).

```sh
# Preview only; set OPS_CONFIRM on a second run after reviewing the printed target and phrase.
OPS_TARGET_ENVIRONMENT=staging bash ops/inbound/apply-gmail-imap.sh
OPS_TARGET_ENVIRONMENT=staging OPS_OPERATOR=admin@firma.ba \
  OPS_CONFIRM='apply-settings@staging:<fingerprint>' bash ops/inbound/apply-gmail-imap.sh
```

Skripta pita samo adresu i app password, prvo radi preview, a apply zahtijeva tačnu target-bound frazu i aktivnog admina. Payload/password ide na stdin u zasebni non-root `operator` image, ne u API runtime ni argv. Postavlja provider `imap`, `imap.gmail.com:993` s TLS-om, korisnika = adresu i `requireAuthPass = da` (Gmail dodaje `Authentication-Results`). Folderi `HelpDesk/Obradjeno` i `HelpDesk/Odbijeno` se u Gmailu pojavljuju kao labele. U e-mail postavkama treba izabrati „zajednički sandučić” s Reply-To = ta ista adresa.

## 4. Pravila obrade (sažetak)

| Situacija | Ishod |
|---|---|
| Odgovor podnosioca | javna poruka (USER_REPLY); ako je tiket bio „čeka korisnika”, vraća se u obradu |
| Odgovor agenta | javni odgovor (AGENT_REPLY); interna bilješka e-mailom **nije moguća** |
| Tiket RESOLVED | ponovo se otvara, a tekst je komentar ponovnog otvaranja |
| Tiket CLOSED/ARCHIVED | poruka se ne dodaje; pošiljalac dobija kratak mail „tiket je zatvoren” (najviše 1 dnevno po tiketu) |
| Redakcija `block` | poruka se ne dodaje; pošiljalac dobija obavještenje bez citiranja sadržaja |
| Nepoznat, neaktivan ili eksterni pošiljalac, DMARC fail | odbijeno, bez odgovora |
| Autoresponder, bounce, lista, naša adresa | ignorisano, bez odgovora |
| >20 poruka na sat od istog pošiljaoca | odbijeno (zaštita od petlje) |
| Nedozvoljen ili zaražen prilog | ne prilaže se; na tiketu ostaje sistemska napomena |
| Novi mail bez broja tiketa | odbijeno; ili novi tiket na zadanom servisu ako je `createTickets` uključen |

- Obrađeni mailovi idu u `HelpDesk/Obradjeno`, a odbijeni i ignorisani u `HelpDesk/Odbijeno`. Ništa se ne briše.
- Original (`.eml.gz`) čuva se 30 dana u `<UPLOAD_ROOT>/inbound-raw/<yyyy-mm>/`. Dnevnik (bez tijela poruke) čuva se 180 dana.
- Ista poruka se nikad ne obrađuje dvaput (`InboundEmail` unique po sandučiću i ID-u poruke).
- Ako worker padne usred obrade, mail ostaje u Inboxu dok se lease ne istekne. Novi worker ga sigurno ponavlja pomoću owner-token fencing-a i stabilnih idempotency ključeva; ne parkirati ga kao `INTERRUPTED` samo zato što je status `PROCESSING`.

## 5. Test bez tenanta — GreenMail na Coolify serveru

```sh
cd ops/dev/greenmail
docker compose up -d
cd ../../..
OPS_TARGET_ENVIRONMENT=development sh ops/dev/greenmail/apply-settings.sh  # preview-only
# zatim ponovi sa OPS_OPERATOR i OPS_CONFIRM iz preview izlaza; production target je odbijen
# u aplikaciji: kartica „Dolazna pošta” → Testiraj konekciju (0 poruka)
./send-reply.sh T-000123 <email-postojećeg-korisnika> "Printer radi, hvala."
# nakon ≤60 s: poruka na tiketu T-000123 s oznakom „Putem e-maila”, citat uklonjen
./send-reply.sh T-000123 <email> "Van ureda" "Auto-Submitted: auto-replied"   # → Ignorisano
./send-reply.sh T-000123 nepoznat@example.com "x"                                  # → Odbijeno: nepoznat pošiljalac
./send-reply.sh - <email> "Novi laptop" "Subject: Trebam novi laptop"          # → Odbijeno (ili novi tiket uz createTickets)
```

Checklista:

| # | Provjera | Očekivano |
|---|---|---|
| I1 | Testiraj konekciju | zeleno, broj poruka |
| I2 | Odgovor podnosioca | poruka + oznaka, drugi dobijaju obavijest |
| I3 | Odgovor agenta | javni odgovor |
| I4 | Tiket WAITING_FOR_USER | nakon odgovora ide u obradu |
| I5 | Tiket RESOLVED | ponovo otvoren |
| I6 | Tiket CLOSED | nema poruke; informativni mail (ako je SMTP podešen) |
| I7 | Autoresponder | Ignorisano |
| I8 | Nepoznat pošiljalac | Odbijeno |
| I9 | 21 poruka za sat | 21. odbijena (RATE_LIMITED) |
| I10 | Restart workera usred rada | nema duplih poruka |
| I11 | Dnevnik na kartici | status, razlog, link na tiket; bez tijela poruke |

Kad je SMTP podešen na isti GreenMail (`greenmail.test:3025`, bez TLS-a), odgovor se može napraviti i na pravu obavijest s potpisanim tokenom. Tada treba zadržati `In-Reply-To` iz poslane obavijesti.

## 6. Nadzor

- Kartica **Postavke → Dolazna pošta (odgovor e-mailom)** prikazuje stanje, zadnju uspješnu provjeru, brojeve za 24 h, zadnju grešku, upozorenja o konfiguraciji i dnevnik zadnjih 50 poruka.
- Logovi workera: `inbound_email_processed=… rejected=… ignored=… failed=…`, `inbound_email_run_failed`, `inbound_email_message_failed`.
- Kad konektor ne radi, pokušaji se prorjeđuju eksponencijalno (najviše 30 min između pokušaja). Prva uspješna provjera vraća normalan ritam.

## 7. Crash-safe replay i legacy reconciliation (W6.38)

Nova šema uvodi `processingPhase`, `processingOwnerToken` i `processingLeaseExpiresAt`. Worker claimuje poruku atomskim conditional update-om; heartbeat obnavlja lease, a checkpoint, failure i završni status prihvataju samo aktuelni token dok lease još važi. Poruka koja ima aktivan lease se preskače; nakon isteka je može preuzeti tačno jedan worker. Stari owner ne može finalizirati ni checkpoint-ati nakon preuzimanja.

Side effect-i imaju stabilan dedupe dokaz: novi tiket nosi unique `sourceInboundEmailId`; reply/reopen događaji koriste ključeve po inbound redu; prilog koristi ključ po redu i indeks, SHA-256 payload hash i jedinstveni `(ticketId, idempotencyKey)`. Disk storage putanja priloga je deterministička po ključu i hash-u sadržaja, a write se promoviše iz staging fajla atomskim rename-om. Zato pad nakon blob write-a, a prije DB metadata zapisa, pri replay-u ponovo koristi isti blob umjesto da napravi drugi vidljivi fajl. Metadata/unique constraint je autoritativna veza blob-a i tiketa.

Ako se pronađe već kreiran tiket prije završetka inbound reda, nastavak ne preskače post-create rad: za običan novi tiket ponovo se pozivaju auto-assignment, SLA sync i auto-attach playbook intent; za novi tiket nastao reopen-om ponavlja se assignment. Assignment je no-op nakon uspješnog zapisa, SLA sync je zaključan/idempotentan, a playbook intent ima dedupe ključ po tiketu i durable outbox. Obični reply i reopen na istom tiketu upisuju poruku i SLA/effect namjere transakcijski s idempotency ključem; reopen u novi tiket koristi unique source ID i stabilne ključeve za reopen/comment događaje. Realtime emit poslije DB commita ima best-effort fast path, ali PostgreSQL trigger u istoj transakciji upisuje `ticket.message.delivery` outbox za svaki novi `TicketMessage`. Reconciler čeka prihvat API/Redis bridge-a prije acknowledgement-a i ponavlja neuspjele dostave (do 10 pokušaja, zatim dead-letter).

Delivery je at-least-once: pad poslije prihvaćenog publish-a, a prije outbox acknowledgement-a, može ponoviti isti message ID. UI upsert-uje timeline poruke po tom stabilnom ID-u, pa dupli websocket emit ne pravi dupli zapis; ovo nije exactly-once websocket garancija. Inbound replay ne pravi novi message/event zapis i ne zamjenjuje outbox retry.

Retry politika ostaje: tehnička greška prije faze `TICKET_MUTATION` se pokušava najviše tri puta, a zatim se mail parkira u „Odbijeno”. Ako je mutation faza već započela, replay ostaje dozvoljen i nakon tog limita jer prethodni side effect može biti commit-ovan; idempotency ključevi/unique constrainti omogućavaju siguran nastavak. Odbijeni/nevalidni poslovni ishodi i dalje se finalizuju kao ranije.

### Legacy redovi bez lease/phase

Redovi koji su već bili `PROCESSING` ili `FAILED` prije ove migracije imaju `processingPhase IS NULL` i `processingLeaseExpiresAt IS NULL`. Kod ih namjerno ne claimuje i ne pomjera; u logu se pojavljuje `inbound_email_legacy_attempt_requires_reconciliation`. To stanje **ne dokazuje** da tiket write nije commit-ovan, jer stari protokol nije zapisivao idempotency ključ prije side effect-a.

Kontrolisana procedura prije uključivanja novog worker-a:

1. Pauzirati inbound poller, napraviti DB/storage snapshot i sačuvati worker logove. Ne pokretati masovni update koji prebacuje sve stare `PROCESSING` redove u `FAILED`.
2. Read-only izdvojiti redove i povezane ID-eve:
   ```sql
   SELECT "id", "mailboxKey", "providerMessageId", "messageIdHeader", "fromAddress",
          "subject", "status", "processingPhase", "processingLeaseExpiresAt", "createdAt",
          "attempts", "ticketId", "ticketMessageId", "createdTicketId"
   FROM "InboundEmail"
   WHERE "status" IN ('PROCESSING', 'FAILED')
     AND "processingPhase" IS NULL
     AND "processingLeaseExpiresAt" IS NULL
   ORDER BY "createdAt";
   ```
3. Za svaki red pojedinačno pregledati provider poruku i sačuvani `.eml.gz` ako postoji; provjeriti ticket poruke/evente, tikete kreirane u odgovarajućem vremenu i postojeće attachment metadata/blob-ove. `ticketId`/message kolone koje su NULL nisu dokaz da side effect nije izvršen.
4. Ako je side effect potvrđeno završen, uz odobrenu, auditovanu DB proceduru ručno postaviti konačni `PROCESSED` ishod i poznate ticket/message ID-eve; po nastavku pollinga worker će samo premjestiti poruku. Ako je potvrđeno da side effect nije nastao, uz isto odobrenje postaviti `status='FAILED'`, `processingPhase='CLAIMED'` i `attempts=0`, kako bi novi idempotentni proces imao retry budžet. Neizvjesne slučajeve ostaviti na čekanju za ručnu odluku — automatski replay može duplicirati legacy reply/attachment.
5. Nastaviti polling tek nakon što su svi legacy redovi razriješeni i zabilježeni u change/audit evidenciji.

Ova procedura je samo runbook; migracija ni reconciliation SQL nisu pokrenuti ovim paketom. Novi `PROCESSING` redovi već imaju lease/phase i prolaze kroz automatski stale-claim recovery.
