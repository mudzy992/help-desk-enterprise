import {
  adminConfigRealtimeChannel,
  adminConfigRealtimeInstanceId,
  buildAdminConfigRealtimeMessage,
  encodeAdminConfigRealtimeMessage,
  parseAdminConfigRealtimeMessage,
  publishAdminConfigRealtime,
  readAdminConfigRealtimeMetrics,
  resetAdminConfigRealtimeMetricsForTests,
} from './admin-config-realtime.bridge';
import { adminConfigDomains, type AdminConfigUpdatedPayload } from './admin-config-realtime.types';

const payload = (
  overrides: Partial<AdminConfigUpdatedPayload> = {},
): AdminConfigUpdatedPayload => ({
  domain: 'routing',
  action: 'update',
  actorUserId: 'admin-1',
  actorName: 'Emir H.',
  occurredAt: '2026-12-14T12:00:00.000Z',
  ...overrides,
});

describe('admin config realtime bridge (W1.12, BA-xcut-16)', () => {
  beforeEach(() => resetAdminConfigRealtimeMetricsForTests());

  it('round-trip: poruka koju jedna instanca posalje druga razumije', () => {
    const message = buildAdminConfigRealtimeMessage([payload(), payload({ domain: 'sla' })]);
    expect(parseAdminConfigRealtimeMessage(encodeAdminConfigRealtimeMessage(message))).toEqual(message);
  });

  it('poruka nosi originId i tacan broj domaina', () => {
    const message = buildAdminConfigRealtimeMessage([
      payload({ domain: 'routing' }),
      payload({ domain: 'sla' }),
      payload({ domain: 'groups' }),
    ]);
    // Jedan interceptor poziv moze doticati vise domena; svaki je zaseban payload
    // jer svaki admin ekran slusa svoj domain.
    expect(message.entries).toHaveLength(3);
    expect(message.originId).toBe(adminConfigRealtimeInstanceId);
    expect(message.version).toBe(1);
  });

  it('vlastita poruka se prepoznaje po originId — publisher ne rebroadcastuje sebe', () => {
    const message = buildAdminConfigRealtimeMessage([payload()]);
    // Ovo je pravilo koje sprecava da instanca A dvaput emituje isti dogadjaj svojim
    // socketima: jednom lokalno iz interceptora, jednom iz sopstvene poruke.
    expect(message.originId).toBe(adminConfigRealtimeInstanceId);
  });

  it('prihvata sve domene iz javnog ugovora (allowlista ne smije driftati)', () => {
    for (const domain of adminConfigDomains) {
      const message = buildAdminConfigRealtimeMessage([payload({ domain })]);
      expect(parseAdminConfigRealtimeMessage(encodeAdminConfigRealtimeMessage(message))).toEqual(
        message,
      );
    }
  });

  it('nepoznat domain se odbija, ne nagadja', () => {
    const raw = encodeAdminConfigRealtimeMessage({
      version: 1,
      originId: 'druga-instanca',
      entries: [{ ...payload(), domain: 'buduci-domain' as never }],
    });
    expect(parseAdminConfigRealtimeMessage(raw)).toBeNull();
  });

  it('nepoznata akcija i nevazeci tipovi se odbijaju', () => {
    const base = { version: 1, originId: 'x', entries: [payload()] };
    expect(parseAdminConfigRealtimeMessage(JSON.stringify({ ...base, version: 2 }))).toBeNull();
    expect(parseAdminConfigRealtimeMessage(JSON.stringify({ ...base, originId: '' }))).toBeNull();
    expect(parseAdminConfigRealtimeMessage(JSON.stringify({ ...base, entries: 'nije-niz' }))).toBeNull();
    expect(
      parseAdminConfigRealtimeMessage(
        JSON.stringify({ ...base, entries: [{ ...payload(), action: 'rename' }] }),
      ),
    ).toBeNull();
    expect(parseAdminConfigRealtimeMessage('nije json')).toBeNull();
    expect(parseAdminConfigRealtimeMessage('null')).toBeNull();
  });

  it('actor moze biti null (system promjena) — to je validna poruka', () => {
    const message = buildAdminConfigRealtimeMessage([
      payload({ actorUserId: null, actorName: null }),
    ]);
    expect(parseAdminConfigRealtimeMessage(encodeAdminConfigRealtimeMessage(message))).toEqual(
      message,
    );
  });

  it('publish preskace kad Redis nije spreman i ne baca', async () => {
    const publisher = { status: 'reconnecting', publish: jest.fn() };
    await expect(publishAdminConfigRealtime(publisher, buildAdminConfigRealtimeMessage([payload()]))).resolves.toBe(false);
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(readAdminConfigRealtimeMetrics().publishSkipped).toBe(1);
  });

  it('publish je fail-open: greska brokera ne izlazi iz funkcije', async () => {
    /*
      Admin mutacija je vec commitovana kad se ovo zove. Redis koji odbije publish ne
      smije uciniti da zahtjev padne — ista granica kao `W3.25` za postavke.
    */
    const publisher = {
      status: 'ready',
      publish: jest.fn(async () => {
        throw new Error('ECONNRESET');
      }),
    };
    await expect(
      publishAdminConfigRealtime(publisher, buildAdminConfigRealtimeMessage([payload()])),
    ).resolves.toBe(false);
    expect(readAdminConfigRealtimeMetrics().publishAttempts).toBe(1);
  });

  it('publish salje na admin-config kanal, ne na settings kanal', async () => {
    const publisher = { status: 'ready', publish: jest.fn(async () => 1) };
    await publishAdminConfigRealtime(publisher, buildAdminConfigRealtimeMessage([payload()]));
    expect(publisher.publish).toHaveBeenCalledWith(
      adminConfigRealtimeChannel,
      expect.any(String),
    );
    expect(adminConfigRealtimeChannel).not.toContain('settings');
  });

  it('publish bez klijenta (worker, test) je tih i vraca false', async () => {
    await expect(publishAdminConfigRealtime(undefined, buildAdminConfigRealtimeMessage([payload()]))).resolves.toBe(false);
    await expect(publishAdminConfigRealtime(null, buildAdminConfigRealtimeMessage([payload()]))).resolves.toBe(false);
  });
});
