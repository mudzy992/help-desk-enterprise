/**
 * Paket 2.7 (§5): the fixed set of operational alarms. A key identifies one
 * condition; at most one non-resolved alarm exists per key (partial unique
 * index `OpsAlert_open_key_key`). Titles are rendered in the recipient's
 * language by the notifier; the runbook anchor points into ops/runbook.
 */
export const opsAlertKeys = {
  workerDown: 'worker.down',
  slaScanLate: 'sla.scan.late',
  schedulerLate: 'scheduler.late',
  diskUsage: 'disk.usage',
  clamavUnavailable: 'clamav.unavailable',
  queueDlq: 'queue.dlq',
  http5xx: 'http.5xx',
  databaseUnavailable: 'database.unavailable',
  redisUnavailable: 'redis.unavailable',
  apiEventLoopLag: 'api.eventloop.lag',
  ldapsCaExpiry: 'tls.ldapsCa.expiry',
  opsMonitorStale: 'ops.monitor.stale',
  websocketEmitsHigh: 'websocket.emits.high',
  // Package 5.4.0-f follow-up: the last open item of the 5.4 plan
  // (`docs/plans/modules/5.4-sigurnosni-hardening.md`, M2: "alarm ... kad satna
  // stopa 429 pređe prag (default 50)"). It watches the `login-429` metric of
  // 5.4.0-b/e, so the graph and the alarm read the same numbers.
  login429High: 'auth.login429.high',
  // Paket 5.4.2 (stavka 2): the captcha metrics, same source as the security tiles.
  captchaFailedHigh: 'auth.captchaFailed.high',
  captchaSkippedHigh: 'auth.captchaSkipped.high',
  // Paket 5.4.2 (stavka 4): the signed audit export has not delivered for a streak.
  auditWebhookStalled: 'security.auditWebhook.stalled',
  // Incident 2026-10-16: the mail provider refused sending (daily quota) and
  // nothing in the product said so — mail simply stopped going out.
  emailProviderBlocked: 'email.providerBlocked',
  // W7.18: durable asset workflow failures and file-integrity drift.
  assetImportStuck: 'asset.import.stuck',
  assetReminderDeliveryBacklog: 'asset.reminders.deliveryBacklog',
  assetTransferFileIntegrity: 'asset.transferFiles.integrity',
  assetAuditWriteFailures: 'asset.audit.writeFailures',
  // W7.32: the hourly problem sweep runs but its target reminders do not leave
  // (DEAD rows, overdue retries, claims of a crashed run).
  problemReminderStuck: 'problems.reminders.stuck',
  // W7.33: open problems whose recorded owner lost `problem.manage` for the
  // problem's unit (or left its group) and nobody has reassigned them yet.
  problemOwnerIneligible: 'problems.owner.ineligible',
  // W7.69: the change sweep produced a reminder, but the outbox abandoned it.
  changeReminderBacklog: 'changes.reminders.stuck',
  // W7.69: the service calendar no longer matches the planned downtime.
  changeDowntimeDrift: 'changes.downtime.drift',
} as const;

export type OpsAlertKey = (typeof opsAlertKeys)[keyof typeof opsAlertKeys];
export type OpsAlertSeverity = 'WARNING' | 'CRITICAL';

export type OpsAlertDefinition = {
  readonly key: OpsAlertKey;
  readonly title: { readonly bs: string; readonly en: string };
  /** What an operator does first; also shown on the health card. */
  readonly action: { readonly bs: string; readonly en: string };
  readonly runbook: string;
  /**
   * Consecutive positive checks (one per minute) before the alarm opens and
   * consecutive negative checks before it resolves - hysteresis against
   * flapping (§5.1: 2/2 unless the signal already debounces itself).
   */
  readonly openAfter: number;
  readonly resolveAfter: number;
};

const runbook = (anchor: string) => `ops/runbook/ALERTS.md#${anchor}`;

export const opsAlertCatalog: Readonly<Record<OpsAlertKey, OpsAlertDefinition>> = {
  [opsAlertKeys.workerDown]: {
    key: opsAlertKeys.workerDown,
    title: { bs: 'Worker ne radi', en: 'Worker is down' },
    action: {
      bs: 'Provjerite kontejner workera (logovi, restart). Dok ne radi, SLA, e-mail i zakazani poslovi stoje.',
      en: 'Check the worker container (logs, restart). While it is down SLA, e-mail and scheduled jobs stop.',
    },
    runbook: runbook('worker-down'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.emailProviderBlocked]: {
    key: opsAlertKeys.emailProviderBlocked,
    title: {
      bs: 'Izlazni e-mail je zaustavljen (limit provajdera)',
      en: 'Outbound e-mail is paused (provider limit)',
    },
    action: {
      bs: 'Provajder (npr. Gmail) odbija slanje jer je kvota potrošena. Aplikacija ne pokušava ponovo dok kvota ne prođe, a poruke čekaju u redu. Provjerite dnevni limit naloga, broj primalaca i da li treba drugi SMTP nalog.',
      en: 'The provider (e.g. Gmail) refuses sending because its quota is used up. The application stops retrying until the quota passes and queued mail waits. Check the account daily limit, the recipient count and whether a second SMTP account is needed.',
    },
    runbook: runbook('email-provider-blocked'),
    // The signal debounces itself: the breaker opens only on a refusal from the
    // provider, and closes on the first accepted message.
    openAfter: 1,
    resolveAfter: 1,
  },
  [opsAlertKeys.problemReminderStuck]: {
    key: opsAlertKeys.problemReminderStuck,
    title: {
      bs: 'Podsjetnici na rok problema ne izlaze',
      en: 'Problem target reminders are not being delivered',
    },
    action: {
      bs: 'Satna provjera problema radi, ali podsjetnici na ciljni rok ostaju neisporučeni (crkli red, istekao backoff ili preuzimanje od srušenog ciklusa). Provjerite karticu za broj i starost, pa u detalju problema pokrenite ponovni pokušaj (`Ponovi` na podsjetniku). Broj prekoračenih rokova u detalju pokazuje koliko je problema pogođeno.',
      en: 'The hourly problem sweep runs, but target reminders stay undelivered (dead row, elapsed backoff or a claim left by a crashed run). Check the card for the count and age, then retry the reminder from the problem detail (`Retry`). The breached-target count in the detail shows how many problems are affected.',
    },
    runbook: runbook('problem-reminders'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.problemOwnerIneligible]: {
    key: opsAlertKeys.problemOwnerIneligible,
    title: {
      bs: 'Problemi imaju vlasnika bez ovlasti',
      en: 'Problems have owners without authority',
    },
    action: {
      bs: 'Otvoreni problemi imaju evidentiranog vlasnika koji više nema `problem.manage` za organizacijsku jedinicu problema ili nije član grupe problema (promjena role, premještaj, deaktivacija). Problemi rade dalje i obavještenja o roku idu voditeljima grupe, ali vlasnik ih više ne dobija. Kartica prikazuje broj, razloge i da li je dostignut limit pregleda. U detalju problema kartica `Odgovornost` pokazuje razlog; dodijelite novog vlasnika kroz `Uredi`.',
      en: "Open problems still record an owner who no longer holds `problem.manage` for the problem's organizational unit, or who left the problem group (role change, transfer, deactivation). The problems keep working and target notices go to the group managers, but that owner no longer receives them. The card shows the count, the reasons and whether the scan hit its page limit. The problem detail's `Responsibility` card names the reason; assign a new owner through `Edit`.",
    },
    runbook: runbook('problem-owner-eligibility'),
    // Same hysteresis as the sweep alarm: one lonely problem after a role change
    // is expected; a streak means the reconciliation is being ignored.
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.changeReminderBacklog]: {
    key: opsAlertKeys.changeReminderBacklog,
    title: {
      bs: 'Podsjetnici na promjene ne izlaze',
      en: 'Change reminders are not being delivered',
    },
    action: {
      bs: 'Kvartalna provjera promjena radi, ali isporuka podsjetnika je stala: red je u dead-letteru ili čeka duže od 15 minuta. Provjerite karticu za broj i starost, pa u detalju promjene provjerite historiju (`reminder`) i notifikacijske politike primaoca. Promjena je označena kao podsjećena iako obavještenje nije otišlo — ponovni pokušaj ide kroz outbox, ne ručnim mijenjanjem reda.',
      en: 'The quarter-hourly change sweep runs, but reminder delivery stopped: the row is dead-lettered or waiting longer than 15 minutes. Check the card for the count and age, then the change history (`reminder`) and the recipient notification policies. The change is marked as reminded although the notice never left — retries go through the outbox, never by editing the row by hand.',
    },
    runbook: runbook('change-reminders'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.changeDowntimeDrift]: {
    key: opsAlertKeys.changeDowntimeDrift,
    title: {
      bs: 'Kalendar dostupnosti ne prati planirane prekide',
      en: 'The availability calendar does not match planned downtime',
    },
    action: {
      bs: 'Završeni prolaz reconcilera našao je promjene čiji downtime prozori ne odgovaraju planu (nedostaju, pomjereni ili nose stari naslov). Reconciler sam ponovo upućuje `change.downtime.sync`, pa ponavljanje alarma znači da se sync ne izvršava: provjerite karticu `Downtime sync` (dead-letter, starost), worker i dostupnost baze. Servisi preskočeni zbog tuđeg preklapanja se broje odvojeno — to je ishod plana, ne drift.',
      en: 'A completed reconciler pass found changes whose downtime windows do not match the plan (missing, moved, or carrying an old title). The reconciler re-enqueues `change.downtime.sync` itself, so a repeating alarm means the sync is not running: check the `Downtime sync` card (dead letter, age), the worker and the database. Services skipped because of a foreign overlap are counted separately — that is a plan outcome, not drift.',
    },
    runbook: runbook('change-downtime-drift'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.assetImportStuck]: {
    key: opsAlertKeys.assetImportStuck,
    title: { bs: 'Uvoz imovine ima zaglavljene primjene', en: 'Asset imports have stuck apply claims' },
    action: {
      bs: 'Pregledajte APPLYING poslove čiji je lease istekao prije više od 10 minuta. Provjerite trajni cursor i greške; koristite Resume/Discard kroz aplikaciju, ne mijenjajte red direktno u bazi.',
      en: 'Review APPLYING jobs whose lease expired more than 10 minutes ago. Check the durable cursor and row errors; use Resume/Discard in the application rather than editing the row directly in the database.',
    },
    runbook: runbook('asset-import-stuck'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.assetReminderDeliveryBacklog]: {
    key: opsAlertKeys.assetReminderDeliveryBacklog,
    title: { bs: 'Podsjetnici za imovinu imaju zastoj isporuke', en: 'Asset reminders have a delivery backlog' },
    action: {
      bs: 'Pregledajte neuspjele isporuke i CLAIMED zapise starije od 10 minuta. Provjerite SMTP/provajdera i dozvolite sljedeći zakazani pokušaj; evidencija ne sadrži adresu primaoca.',
      en: 'Review failed deliveries and CLAIMED rows older than 10 minutes. Check SMTP/the provider and allow the next scheduled retry; the metric contains no recipient address.',
    },
    runbook: runbook('asset-reminder-delivery'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.assetTransferFileIntegrity]: {
    key: opsAlertKeys.assetTransferFileIntegrity,
    title: { bs: 'Datoteke prenosnica nisu usklađene', en: 'Transfer files are inconsistent' },
    action: {
      bs: 'Provjerite stare zahtjeve za brisanje, nepovezane datoteke i nedostajuće datoteke koje baza još referencira. Skeniranje je samo za čitanje; prvo uskladite evidenciju i sigurnosnu kopiju, bez automatskog brisanja.',
      en: 'Review old purge requests, unreferenced files, and missing files still referenced by the database. The scan is read-only; reconcile the records and backup first—nothing is deleted automatically.',
    },
    runbook: runbook('asset-transfer-files'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.assetAuditWriteFailures]: {
    key: opsAlertKeys.assetAuditWriteFailures,
    title: { bs: 'Zapisi audita imovine nisu uspjeli', en: 'Asset audit writes are failing' },
    action: {
      bs: 'Provjerite backend logove, audit action-schema validaciju i dostupnost baze/Redis-a. Transakcijske izmjene ostaju fail-closed; nemojte isključivati audit da biste zaobišli grešku.',
      en: 'Check backend logs, audit action-schema validation, and database/Redis availability. Transactional mutations remain fail-closed; do not disable auditing to bypass the error.',
    },
    runbook: runbook('asset-audit-failure'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.slaScanLate]: {
    key: opsAlertKeys.slaScanLate,
    title: { bs: 'SLA provjera kasni', en: 'SLA scan is late' },
    action: {
      bs: 'SLA upozorenja i eskalacije se ne šalju. Provjerite worker i red sla-scan.',
      en: 'SLA warnings and escalations are not sent. Check the worker and the sla-scan queue.',
    },
    runbook: runbook('sla-scan-late'),
    openAfter: 1,
    resolveAfter: 2,
  },
  [opsAlertKeys.schedulerLate]: {
    key: opsAlertKeys.schedulerLate,
    title: { bs: 'Zakazani posao kasni', en: 'Scheduled job is late' },
    action: {
      bs: 'Jedan ili više zakazanih poslova nije odrađen na vrijeme. Pogledajte listu u kartici Zdravlje sistema.',
      en: 'One or more scheduled jobs did not run on time. See the list on the System health card.',
    },
    runbook: runbook('scheduler-late'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.diskUsage]: {
    key: opsAlertKeys.diskUsage,
    title: { bs: 'Disk za priloge se puni', en: 'Attachment disk is filling up' },
    action: {
      bs: 'Oslobodite prostor ili proširite volumen. Kad se disk napuni, upload priloga i e-mail ulaz prestaju raditi.',
      en: 'Free space or grow the volume. When the disk is full uploads and inbound e-mail stop working.',
    },
    runbook: runbook('disk-usage'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.clamavUnavailable]: {
    key: opsAlertKeys.clamavUnavailable,
    title: { bs: 'Antivirus (ClamAV) nije dostupan', en: 'Antivirus (ClamAV) is unavailable' },
    action: {
      bs: 'Prilozi čekaju skeniranje ili se odbijaju. Provjerite kontejner clamav.',
      en: 'Attachments wait for scanning or are rejected. Check the clamav container.',
    },
    runbook: runbook('clamav-unavailable'),
    // Streak is counted against the configurable threshold instead.
    openAfter: 1,
    resolveAfter: 2,
  },
  [opsAlertKeys.queueDlq]: {
    key: opsAlertKeys.queueDlq,
    title: { bs: 'Neuspjeli poslovi u redu (DLQ)', en: 'Failed jobs in the queue (DLQ)' },
    action: {
      bs: 'Pregledajte neuspjele poslove u kartici Integracije, ponovite ih ili potvrdite trenutno stanje.',
      en: 'Review the failed jobs on the Integrations card, retry them or acknowledge the current state.',
    },
    runbook: runbook('queue-dlq'),
    openAfter: 1,
    resolveAfter: 1,
  },
  [opsAlertKeys.http5xx]: {
    key: opsAlertKeys.http5xx,
    title: { bs: 'Povećan broj grešaka servera (5xx)', en: 'Elevated server errors (5xx)' },
    action: {
      bs: 'API vraća greške. Pogledajte logove backenda za posljednjih 5 minuta.',
      en: 'The API is returning errors. Check the backend logs for the last 5 minutes.',
    },
    runbook: runbook('http-5xx'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.databaseUnavailable]: {
    key: opsAlertKeys.databaseUnavailable,
    title: { bs: 'Baza podataka nije dostupna', en: 'Database is unavailable' },
    action: {
      bs: 'Aplikacija ne radi. Provjerite Postgres kontejner i disk baze.',
      en: 'The application is down. Check the Postgres container and its disk.',
    },
    runbook: runbook('database-unavailable'),
    openAfter: 2,
    resolveAfter: 1,
  },
  [opsAlertKeys.redisUnavailable]: {
    key: opsAlertKeys.redisUnavailable,
    title: { bs: 'Redis nije dostupan', en: 'Redis is unavailable' },
    action: {
      bs: 'Redovi, sesije i keš ne rade. Provjerite Redis kontejner.',
      en: 'Queues, sessions and cache are down. Check the Redis container.',
    },
    runbook: runbook('redis-unavailable'),
    openAfter: 2,
    resolveAfter: 1,
  },
  [opsAlertKeys.apiEventLoopLag]: {
    key: opsAlertKeys.apiEventLoopLag,
    title: { bs: 'API je preopterećen (event-loop lag)', en: 'API is overloaded (event-loop lag)' },
    action: {
      bs: 'API sporo odgovara. Provjerite CPU servera i logove backenda za spore zahtjeve.',
      en: 'The API responds slowly. Check the server CPU and the backend logs for slow requests.',
    },
    runbook: runbook('api-eventloop-lag'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.ldapsCaExpiry]: {
    key: opsAlertKeys.ldapsCaExpiry,
    title: { bs: 'Certifikat LDAPS CA uskoro ističe', en: 'LDAPS CA certificate expires soon' },
    action: {
      bs: 'Pribavite novi CA certifikat i zamijenite AD_LDAPS_CA_CERT_BASE64 prije isteka, inače sinhronizacija s AD-om staje.',
      en: 'Obtain the new CA certificate and replace AD_LDAPS_CA_CERT_BASE64 before it expires, otherwise AD sync stops.',
    },
    runbook: runbook('ldaps-ca-expiry'),
    openAfter: 1,
    resolveAfter: 1,
  },
  [opsAlertKeys.opsMonitorStale]: {
    key: opsAlertKeys.opsMonitorStale,
    title: { bs: 'Nadzor sistema ne radi', en: 'System monitoring is not running' },
    action: {
      bs: 'Worker radi, ali provjera zdravlja se ne izvršava, pa ostali alarmi ne stižu. Provjerite red ops-health i logove workera.',
      en: 'The worker is alive but the health check does not run, so other alarms cannot fire. Check the ops-health queue and worker logs.',
    },
    runbook: runbook('ops-monitor-stale'),
    // The first snapshot needs up to a minute after a deploy.
    openAfter: 3,
    resolveAfter: 1,
  },
  [opsAlertKeys.websocketEmitsHigh]: {
    key: opsAlertKeys.websocketEmitsHigh,
    title: { bs: 'WebSocket emitovi premašuju prag', en: 'WebSocket emit rate exceeds threshold' },
    action: {
      bs: 'Previše se emitova šalje klijentima kroz Socket.IO sobe — provjerite da nije ostao uključen legacy full-payload mod (`WS_GROUP_FEED_LEGACY_FULL_EMIT`) i da broadcast ne vrti petlju.',
      en: 'Too many Socket.IO room emits are being sent to clients — check that the legacy full-payload mode (`WS_GROUP_FEED_LEGACY_FULL_EMIT`) is off and that broadcasts are not looping.',
    },
    runbook: runbook('websocket-emits-high'),
    // Two consecutive minutes above threshold before firing (M11 B3
    // hysteresis/open-after); two quiet minutes to resolve.
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.login429High]: {
    key: opsAlertKeys.login429High,
    title: { bs: 'Blokirane prijave (429) prelaze prag', en: 'Blocked sign-ins (429) exceed the threshold' },
    action: {
      bs: 'IP adresa je privremeno blokirana zbog mnogo neuspjelih prijava. Provjerite metrike u Nadzoru, izvor u odgovoru 429 (Retry-After) i po potrebi podesite ipMaxFailures/ipWindowSeconds. Ako je izvor NAT/proxy, povećajte prag ili izuzmite izvor na mreži; ako je password spray, blokirajte izvor.',
      en: 'An IP address is temporarily blocked after many failed sign-ins. Check the metrics under Monitoring, the source in the 429 answer (Retry-After) and retune ipMaxFailures/ipWindowSeconds if needed. If the source is a NAT/proxy, raise the threshold or allow-list the source on the network; if it is a password spray, block the source.',
    },
    // The window itself is an hour; two consecutive minutes above the
    // threshold is the hysteresis (the same rule the other rate alarms use).
    runbook: runbook('login-429'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.captchaFailedHigh]: {
    key: opsAlertKeys.captchaFailedHigh,
    title: { bs: 'CAPTCHA provjere se često odbijaju', en: 'CAPTCHA challenges are often refused' },
    action: {
      bs: 'Klijent šalje rješenja koja Cloudflare ne prihvata: istekla rješenja, pogrešan site key ili automatizovani klijent. Pogledajte metapodatke prijava u sigurnosnom dnevniku i karticu Sigurnosne metrike. Ako raste bez stvarnih korisnika, to je automatizovani klijent; ne snižavajte prag bez analize.',
      en: 'A client sends solutions Cloudflare does not accept: expired solutions, a wrong site key or an automated client. Check the sign-in metadata in the security journal and the Security metrics card. If it grows without real users, it is an automated client; do not lower the threshold without analysis.',
    },
    runbook: runbook('captcha-failed'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.captchaSkippedHigh]: {
    key: opsAlertKeys.captchaSkippedHigh,
    title: { bs: 'CAPTCHA provjera se preskače (Cloudflare nedostupan)', en: 'CAPTCHA checks are skipped (Cloudflare unreachable)' },
    action: {
      bs: 'Server ne može da pita Cloudflare Turnstile (timeout, mreža ili neuspješan odgovor), pa se prijave propuštaju samo uz pragove limitera. Provjerite izlazni pristup servera prema Cloudflare-u; ako internet nije predviđen za ovu instalaciju, vratite provider na none.',
      en: 'The server cannot ask Cloudflare Turnstile (timeout, network or a failed answer), so sign-ins pass on the rate limiter alone. Check the server\'s outbound access to Cloudflare; if this installation has no internet access by design, switch the provider back to none.',
    },
    runbook: runbook('captcha-skipped'),
    openAfter: 2,
    resolveAfter: 2,
  },
  [opsAlertKeys.auditWebhookStalled]: {
    key: opsAlertKeys.auditWebhookStalled,
    title: { bs: 'Izvoz sigurnosnog dnevnika na webhook ne isporučuje', en: 'Security audit webhook export is not delivering' },
    action: {
      bs: 'Prijemnik ne prima događaje (odgovor nije 2xx, istekao je rok ili nema veze). Provjerite adresu i dostupnost prijemnika sa servera, pa pločicu Izvoz na webhook u kartici Sigurnosne metrike (zadnja greška). Događaji se ne gube: nakon 24 sata neuspjeha raspon se stavlja u karantenu (30 dana) i ponovo šalje kad prijemnik proradi; istekli raspon je kritičan alarm.',
      en: 'The receiver does not accept events (the answer is not 2xx, the deadline passed or there is no connection). Check the address and the receiver from the server, then the Security audit webhook tile on the Security metrics card (last error). Events are not lost: after 24 hours of failure the range is quarantined (30 days) and replayed when the receiver recovers; an expired range is a critical alarm.',
    },
    runbook: runbook('audit-webhook-stalled'),
    openAfter: 2,
    resolveAfter: 2,
  },
};

export function isOpsAlertKey(value: string): value is OpsAlertKey {
  return Object.prototype.hasOwnProperty.call(opsAlertCatalog, value);
}
