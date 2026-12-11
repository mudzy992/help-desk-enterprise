import { expect, test } from '@playwright/test';
import { ApiClient } from '../helpers/api-client';
import { createTicketViaApi, loadSeedCatalog } from '../helpers/create-ticket';
import { readE2EEnvironment } from '../helpers/environment';
import {
  deleteTimeLogEntry,
  isTimeLogOverlap,
  manualSlotBounds,
  manualSlotForRun,
  stopRunningTimer,
} from '../helpers/time-tracking';
import { signIn } from '../helpers/sign-in';

type TicketView = { readonly id: string; readonly ticketNumber: string; readonly originUnitId: string };
type TimeLog = {
  readonly id: string;
  readonly userId: string;
  readonly source: 'TIMER' | 'MANUAL';
  readonly stopReason: string | null;
  readonly durationSeconds: number | null;
  readonly endedAt: string | null;
  readonly correctedAt: string | null;
};
type Preview = { readonly rows: Array<Record<string, unknown>> };

function localInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Package 1.3: one running timer per agent (switch dialog), header indicator,
 * manual entry, correction with a reason, a status change that stops the
 * timer, and the "logged time" report pack.
 */
test.describe('14 time tracking guard', () => {
  test('start → switch → manual → correction → resolve stops timer → report', async ({ page }) => {
    const env = readE2EEnvironment();
    const adminApi = new ApiClient();
    await adminApi.login(env.superAdminEmail, env.superAdminPassword);
    // Run 37353690845 (2026-10-05): the previous run failed with a timer running,
    // so this spec's first `time-start` only opened the switch dialog and the
    // header kept the old ticket number. Clear it here as well, so a retry of
    // *this* spec cannot inherit the timer its own failed attempt left behind.
    await stopRunningTimer(adminApi);
    const userApi = new ApiClient();
    await userApi.login(env.userEmail, env.userPassword);
    const catalog = await loadSeedCatalog(userApi);
    const stamp = Date.now();
    const create = (suffix: string) =>
      createTicketViaApi(userApi, {
        title: `E2E timer ${suffix} ${stamp}`,
        serviceId: catalog.serviceId,
        originUnitId: catalog.originUnitId,
        formVersionRef: catalog.formVersionRef,
      });
    const first = await create('A');
    const second = await create('B');
    const firstView = await adminApi.requestJson<TicketView>(`/tickets/${first.id}`);
    const secondView = await adminApi.requestJson<TicketView>(`/tickets/${second.id}`);

    await signIn(page, env.superAdminEmail, env.superAdminPassword);

    // T1 + T10: start on A; the header shows the running timer.
    await page.goto(`/tickets/${first.id}`);
    await page.getByTestId('tab-time').click();
    await page.getByTestId('time-start').click();
    await expect(page.getByTestId('active-timer-indicator')).toContainText(firstView.ticketNumber);

    // T1: starting on B asks to switch; confirming moves the timer.
    await page.goto(`/tickets/${second.id}`);
    await page.getByTestId('tab-time').click();
    await page.getByTestId('time-start').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(firstView.ticketNumber);
    // Run 2026-10-05: `getByRole('button').last()` clicked the dialog's X button,
    // because `ModalContent` renders it *after* the footer
    // (`frontend/src/components/ui/modal.tsx`). The dialog then just closed and
    // the timer stayed on the first ticket, so the next assertion saw the old
    // number. The confirm button has an explicit test id now.
    await dialog.getByTestId('confirm-dialog-confirm').click();
    await expect(page.getByTestId('active-timer-indicator')).toContainText(secondView.ticketNumber);
    const firstLogs = await adminApi.requestJson<TimeLog[]>(`/tickets/${first.id}/time-logs`);
    expect(firstLogs.every((log) => log.endedAt !== null)).toBe(true);
    await page.getByTestId('time-stop').click();
    await expect(page.getByTestId('active-timer-indicator')).toHaveCount(0);

    // T7: manual entry on A. The API rejects overlapping entries across every
    // ticket for this person — correctly, so the fixture must ask for a slot that is
    // free rather than hope the old one expired.
    //
    // Run 2026-12-11 (triage `specs=14`, `retries=0`): the slot was derived from the
    // clock alone (`now − 3 days`, shifted only by `testInfo.retry`), so every run of
    // this spec asked for the same 30 minutes — and the previous run's row was still
    // there. The server refused with `TIME_LOG_OVERLAP` in 37 s and nothing had gone
    // wrong in the product: two overlapping segments are a data error, and the dialog
    // shows the refusal as a controlled state (`tickets.timeTracking.errors.overlap`)
    // without closing. The fixture was the uncontrolled part.
    //
    // Now the slot comes from the run (`GITHUB_RUN_ID`, 36–60 h back, 24 h of spread),
    // and a refusal moves it one step further back — bounded, and it proves the UI
    // keeps the dialog usable after a controlled refusal instead of failing.
    const runId = process.env.GITHUB_RUN_ID ?? null;
    let manualStart = manualSlotForRun({ now: new Date(), runId });
    await page.goto(`/tickets/${first.id}`);
    await page.getByTestId('tab-time').click();
    await page.getByTestId('time-manual-open').click();
    await page.getByTestId('time-manual-minutes').fill('30');
    await page.getByTestId('time-manual-note').fill('E2E: telefonska podrška');
    const submitManual = async () => {
      await page.getByTestId('time-manual-start').fill(localInput(manualStart));
      const saved = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().includes(`/tickets/${first.id}/time-logs`),
      );
      await page.getByTestId('time-manual-save').click();
      return saved;
    };
    let manualResponse = await submitManual();
    let refusedBody = manualResponse.ok() ? '' : await manualResponse.text().catch(() => '');
    for (
      let attempt = 1;
      !manualResponse.ok() && attempt < manualSlotBounds.maximumAttempts;
      attempt += 1
    ) {
      if (!isTimeLogOverlap(refusedBody)) {
        break;
      }
      // The controlled state is visible, and the form still holds its values.
      await expect(page.getByRole('alert')).toBeVisible({ timeout: 10_000 });
      manualStart = manualSlotForRun({ now: new Date(), runId, attempt });
      manualResponse = await submitManual();
      refusedBody = manualResponse.ok() ? '' : await manualResponse.text().catch(() => '');
    }
    expect(
      manualResponse.ok(),
      `${refusedBody} (slot ${manualStart.toISOString()}: a leftover manual row from an ` +
        'earlier run blocks the window — delete it or widen manualSlotBounds)',
    ).toBeTruthy();
    // Nightly 2026-10-10 (live stack): the save can be refused by server
    // settings (backdate limits, working hours). Poll the API first so a
    // refusal fails with the server state instead of a bare "row not found".
    let logs: TimeLog[] = [];
    const manualLogCount = async (): Promise<number> => {
      logs = await adminApi.requestJson<TimeLog[]>(`/tickets/${first.id}/time-logs`);
      return logs.filter((log) => log.source === 'MANUAL').length;
    };
    try {
      await expect.poll(manualLogCount, { timeout: 15_000 }).toBeGreaterThan(0);
    } catch {
      throw new Error(
        `manual entry was never persisted; server time logs: ${JSON.stringify(logs)}`,
      );
    }
    await expect(
      page.getByTestId('time-log-row').filter({ hasText: 'E2E: telefonska podrška' }),
    ).toBeVisible({ timeout: 15_000 });
    logs = await adminApi.requestJson<TimeLog[]>(`/tickets/${first.id}/time-logs`);
    await expect
      .poll(
        async () => {
          logs = await adminApi.requestJson<TimeLog[]>(`/tickets/${first.id}/time-logs`);
          return logs.find((log) => log.source === 'MANUAL')?.durationSeconds ?? null;
        },
        {
          message:
            'ručni unos (MANUAL) na tiketu A — ako nikad ne stigne, provjeri TIME_LOG_OVERLAP ' +
            '(zaostali timer iz prethodnog runa) i da je manualEntryEnabled uključen u postavkama',
        },
      )
      .toBe(1800);
    const manual = logs.find((log) => log.source === 'MANUAL');
    expect(manual?.durationSeconds).toBe(1800);

    // T8: correction with a reason; the entry is marked as corrected.
    const manualRow = page.getByTestId('time-log-row').filter({ hasText: 'E2E: telefonska podrška' });
    await manualRow.getByTestId('time-log-edit').click();
    await page
      .getByTestId('time-edit-end')
      .fill(localInput(new Date(manualStart.getTime() + 20 * 60 * 1000)));
    await page.getByTestId('time-edit-reason').fill('E2E: kraći poziv');
    await page.getByTestId('time-edit-save').click();
    await expect.poll(async () => {
      logs = await adminApi.requestJson<TimeLog[]>(`/tickets/${first.id}/time-logs`);
      return logs.find((log) => log.id === manual?.id)?.durationSeconds;
    }).toBe(1200);
    expect(logs.find((log) => log.id === manual?.id)?.correctedAt).not.toBeNull();

    // Run 2026-12-11: the row that blocked the next run was a row like this one. The
    // spec removes its own entry (soft delete through the API, which also proves that
    // path) so a finished run leaves no occupied slot behind — a killed run can still
    // leave one, which is what the slot spread and the retry above are for.
    await deleteTimeLogEntry(adminApi, first.id, manual?.id ?? '', 'E2E cleanup');
    await expect
      .poll(async () => {
        const remaining = await adminApi.requestJson<TimeLog[]>(`/tickets/${first.id}/time-logs`);
        return remaining.some((log) => log.id === manual?.id);
      })
      .toBe(false);

    // T6: resolving the ticket stops its running timer.
    await adminApi.requestJson(`/tickets/${first.id}/time-logs/start`, {
      method: 'POST',
      body: JSON.stringify({ switchFromActive: true }),
    });
    await adminApi.requestJson(`/tickets/${first.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'IN_PROGRESS' }),
    });
    const detail = await adminApi.requestJson<{
      closePolicy?: { allowedCodes: Array<{ key: string }> };
    }>(`/tickets/${first.id}`);
    await adminApi.requestJson(`/tickets/${first.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        status: 'RESOLVED',
        closeCode: detail.closePolicy?.allowedCodes[0]?.key ?? 'other',
        resolutionNote: 'E2E resolved',
      }),
    });
    logs = await adminApi.requestJson<TimeLog[]>(`/tickets/${first.id}/time-logs`);
    expect(logs.some((log) => log.stopReason === 'AUTO_TICKET_CLOSED')).toBe(true);
    expect(logs.every((log) => log.endedAt !== null)).toBe(true);

    // T9: the report pack carries the agent's rows (when the pack is enabled).
    // `ReportsController` carries `@RequireOrganizationalUnitScope` for the whole
    // controller, so even the pack *list* needs a unit — without it the guard
    // answers `FORBIDDEN` (run 2026-10-05; specs 29/30 already pass it).
    const packs = await adminApi.requestJson<{ packs: Array<{ key: string }> }>(
      `/reports/packs?organizationalUnitId=${firstView.originUnitId}`,
    );
    test.skip(
      !packs.packs.some((pack) => pack.key === 'time_tracking'),
      'time_tracking nije uključen u private.reports.packsJson',
    );
    const scope = new URLSearchParams({
      organizationalUnitId: firstView.originUnitId,
      from: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      to: new Date(Date.now() + 60 * 1000).toISOString(),
    });
    const preview = await adminApi.requestJson<Preview>(
      `/reports/packs/time-tracking/preview?${scope.toString()}`,
    );
    expect(preview.rows.some((row) => row.rowType === 'agent_total')).toBe(true);
    expect(preview.rows.some((row) => row.rowType === 'total')).toBe(true);
  });
});
