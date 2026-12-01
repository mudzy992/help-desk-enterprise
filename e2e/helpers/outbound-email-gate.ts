import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ApiClient } from './api-client';

/*
  2026-11-27: the browser gate used to be silent about outbound mail. Specs
  01/02/03 create tickets through the UI, and the stack then sends its own
  notification e-mail through the configured provider, so every pull-request
  smoke run — and every re-run after a stack outage — spent the provider's daily
  quota. `E2E_ALLOW_EMAIL_SEND` only guards the explicit send inside spec 18, so
  it never covered those runs.

  The suite therefore closes the notification-e-mail channel for a pull request
  run and restores it afterwards, exactly the way an administrator would toggle it
  in Admin → E-mail. Nothing is mocked: in-app notifications, templates, delivery
  rows and the health panel keep working, they simply record `email_channel_disabled`
  instead of handing a message to SMTP. The nightly run leaves the channel open,
  so e-mail sending keeps its full coverage there.

  The journal exists because a cancelled run must not leave the stack with mail
  switched off: setup restores an interrupted journal before it touches anything,
  and teardown restores the original value.
*/
const emailChannelKey = 'private.notifications.email.enabled';

const journalPath = (): string => {
  const path = process.env.E2E_EMAIL_GATE_JOURNAL;
  if (!path) throw new Error('E2E e-mail gate journal was not initialized by global setup');
  return path;
};

const reason = 'E2E pull-request smoke run: close the notification e-mail channel';

/**
 * A small note under the Playwright output directory, which the job uploads with
 * the report. The channel is a stack-side setting, so without this the only trace
 * of the gate is a log line; the note makes the decision (and the restore) part of
 * the run's artifacts.
 */
type GateNote = {
  readonly requested: boolean;
  readonly channelBefore: boolean | null;
  readonly channelClosed: boolean;
  readonly restoredTo: boolean | null;
  /**
   * 2026-12-02: set to `true` when a nightly run found the channel closed and
   * reopened it. The journal lives on the *runner*, so a cancelled pull-request run
   * cannot restore the stack itself and nothing else remembers the value — the
   * nightly used to start from that leftover, and `04-realtime-notifications`
   * (which needs a real notification e-mail to produce its queue job) went red
   * every night until someone toggled the setting by hand.
   */
  readonly repairedTo?: boolean | null;
  readonly at: string;
};

const notePath = (): string =>
  process.env.E2E_EMAIL_GATE_NOTE ?? path.join('test-results', 'outbound-email-gate.json');

/**
 * The same decision is logged and written to the note file; the workflow step
 * "Report the outbound e-mail gate" turns the file into a check-run annotation, so
 * the record survives even when the job log is not readable.
 */
function announce(note: GateNote): void {
  const closed = note.channelClosed ? 'closed' : 'open';
  console.log(
    `[e2e] outbound e-mail gate requested=${note.requested} ` +
      `channelBefore=${String(note.channelBefore)} channel=${closed} ` +
      `restoredTo=${String(note.restoredTo)}`,
  );
}

function writeNote(note: GateNote): void {
  announce(note);
  try {
    const target = notePath();
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(note, null, 2)}\n`);
  } catch (error) {
    // The note must never decide whether a run passes.
    console.warn(`[e2e] could not write the e-mail gate note: ${String(error)}`);
  }
}

type Entry = { readonly key: string; readonly value: unknown };
type Journal = { readonly key: string; readonly value: boolean };

async function readChannelEnabled(api: ApiClient): Promise<boolean> {
  const entries = await api.requestJson<Entry[]>('/settings');
  const entry = entries.find((item) => item.key === emailChannelKey);
  if (typeof entry?.value !== 'boolean') {
    throw new Error(`Cannot safely read ${emailChannelKey}: expected boolean`);
  }
  return entry.value;
}

async function writeChannelEnabled(api: ApiClient, value: boolean): Promise<void> {
  await api.requestJson('/settings/batch', {
    method: 'PUT',
    body: JSON.stringify({
      entries: [{ key: emailChannelKey, value }],
      reason,
    }),
  });
}

/** `true` when this run asked for the channel to be closed. */
export function emailGateRequested(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return environment.E2E_DISABLE_EMAIL_CHANNEL === '1';
}

/**
 * Closes the channel for this run. Restores an interrupted journal first, so a
 * cancelled run cannot leave the value behind: whatever the journal recorded is
 * the value this run starts from.
 */
export async function applyOutboundEmailGate(api: ApiClient): Promise<void> {
  if (existsSync(journalPath())) await restoreOutboundEmailGate(api);
  if (!emailGateRequested()) {
    /*
      2026-12-02 (nightly 46697564948): "left as the stack has it" was not a
      statement about this run, it was a statement about the *previous* one. A
      cancelled pull-request run leaves the channel closed and its journal dies
      with the runner, so the nightly inherited a stack with notification e-mail
      switched off — and `04-realtime-notifications` cannot see an EMAIL job when
      there is no e-mail to queue. The nightly therefore reads the value it is
      starting from and reopens a leftover closure, out loud and in the note.
    */
    let before: boolean | null = null;
    try {
      before = await readChannelEnabled(api);
    } catch (error) {
      console.warn(`[e2e] could not read ${emailChannelKey}: ${String(error)}`);
    }
    if (before === false) {
      await writeChannelEnabled(api, true);
      const after = await readChannelEnabled(api);
      if (after !== true) {
        throw new Error(`E2E could not reopen ${emailChannelKey}; the nightly run would lose e-mail coverage`);
      }
      console.warn(
        `[e2e] ${emailChannelKey} was closed when this run started (a cancelled pull-request run cannot restore it) — reopened for the nightly`,
      );
      writeNote({
        requested: false,
        channelBefore: false,
        channelClosed: false,
        restoredTo: null,
        repairedTo: true,
        at: new Date().toISOString(),
      });
      return;
    }
    console.log(
      `[e2e] outbound e-mail channel left as the stack has it (nightly/dispatch run, enabled: ${String(before)})`,
    );
    writeNote({
      requested: false,
      channelBefore: before,
      channelClosed: false,
      restoredTo: null,
      repairedTo: null,
      at: new Date().toISOString(),
    });
    return;
  }
  const value = await readChannelEnabled(api);
  writeFileSync(journalPath(), JSON.stringify({ key: emailChannelKey, value }), {
    flag: 'wx',
    mode: 0o600,
  });
  if (!value) {
    console.log('[e2e] outbound e-mail channel was already closed; nothing to change');
    writeNote({
      requested: true,
      channelBefore: false,
      channelClosed: false,
      restoredTo: null,
      at: new Date().toISOString(),
    });
    return;
  }
  await writeChannelEnabled(api, false);
  if (await readChannelEnabled(api)) {
    throw new Error(`E2E could not close ${emailChannelKey}; the smoke run would send real e-mail`);
  }
  writeNote({
    requested: true,
    channelBefore: true,
    channelClosed: true,
    restoredTo: null,
    at: new Date().toISOString(),
  });
  console.log('[e2e] outbound e-mail channel closed for this pull-request run (restored in teardown)');
}

/** Puts the recorded value back; never claims success without a read-back. */
export async function restoreOutboundEmailGate(api: ApiClient): Promise<void> {
  const path = journalPath();
  if (!existsSync(path)) return;
  const record = JSON.parse(readFileSync(path, 'utf8')) as { key?: unknown; value?: unknown };
  if (record.key !== emailChannelKey || typeof record.value !== 'boolean') {
    throw new Error('Invalid e-mail gate journal');
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      if ((await readChannelEnabled(api)) !== record.value) {
        await writeChannelEnabled(api, record.value);
      }
      if ((await readChannelEnabled(api)) !== record.value) {
        throw new Error('E-mail channel read-back mismatch');
      }
      unlinkSync(path);
      writeNote({
        requested: emailGateRequested(),
        channelBefore: record.value,
        channelClosed: false,
        restoredTo: record.value,
        at: new Date().toISOString(),
      });
      console.log(`[e2e] outbound e-mail channel restored (enabled: ${record.value})`);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  throw new Error(
    `E2E could not restore ${emailChannelKey}; an operator must check the e-mail channel`,
    { cause: lastError },
  );
}
