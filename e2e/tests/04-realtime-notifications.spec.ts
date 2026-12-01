import { expect, test } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createTicketViaApi, loadSeedCatalog } from '../helpers/create-ticket';
import { readE2EEnvironment } from '../helpers/environment';
import { signIn } from '../helpers/sign-in';
import {
  describeFanOutPreconditions,
  describeQueueState,
  hasFanOutJob,
  queueAdminStatuses,
  type QueueJobRow,
  type SettingEntry,
} from '../helpers/queue-fan-out';

test.describe('04 realtime / queue', () => {
  test('create fan-out leaves EMAIL and/or EDGE_EVENT integration jobs', async ({
    page,
  }) => {
    const env = readE2EEnvironment();
    const api = new ApiClient();
    await api.login(env.superAdminEmail, env.superAdminPassword);
    const catalog = await loadSeedCatalog(api);
    // The assertion is about *this* ticket: a job from last night's run proves
    // nothing (nightly 46697564948 spent 30 s waiting while page one of three
    // statuses was full of older rows).
    const startedAt = new Date().toISOString();
    const created = await createTicketViaApi(api, {
      title: `E2E queue ${Date.now()}`,
      serviceId: catalog.serviceId,
      originUnitId: catalog.originUnitId,
      formVersionRef: catalog.formVersionRef,
    });

    let observed: readonly QueueJobRow[] = [];
    const readQueue = async (): Promise<readonly QueueJobRow[]> => {
      const jobs: QueueJobRow[] = [];
      for (const status of queueAdminStatuses) {
        const page = await api.requestJson<{
          items: QueueJobRow[];
          nextCursor: string | null;
        }>(`/integration-jobs?status=${status}`);
        jobs.push(
          ...page.items.map((item) => ({ type: item.type, status, createdAt: item.createdAt })),
        );
      }
      observed = jobs;
      return jobs;
    };

    try {
      await expect
        .poll(async () => hasFanOutJob(await readQueue(), startedAt), { timeout: 30_000 })
        .toBe(true);
    } catch {
      // A failed or skipped delivery still proves the fan-out; a missing job does
      // not. Either way the failure names the state instead of leaving "expected
      // true, received false" in the nightly annotation.
      const worker = await api
        .requestJson<{ status?: string }>('/integration-jobs/worker-status')
        .catch(() => ({ status: 'unreadable' }));
      // A fan-out job needs the queue to handle the type *and* something to deliver
      // (an open e-mail channel or the edge add-on).
      const settings = await api
        .requestJson<SettingEntry[]>('/settings')
        .catch(() => [] as SettingEntry[]);
      throw new Error(
        `No EMAIL/EDGE_EVENT job was created for ticket ${created.id} since ${startedAt}. ` +
          `Queue state: ${describeQueueState(observed, startedAt)}. ` +
          `Worker status: ${worker.status ?? 'unknown'}. ` +
          `Preconditions: ${describeFanOutPreconditions(settings)}.`,
      );
    }

    await signIn(page, env.superAdminEmail, env.superAdminPassword);
    await page.goto(`/tickets/${created.id}`);
    await expect(page.getByText(created.title)).toBeVisible();
  });
});
