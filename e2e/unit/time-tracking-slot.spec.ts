import { expect, test } from '@playwright/test';
import {
  isTimeLogOverlap,
  manualSlotBounds,
  manualSlotForRun,
} from '../helpers/time-tracking';

/*
  Run 2026-12-11 (`14-time-tracking`, `TIME_LOG_OVERLAP`): the spec picked the manual
  entry's start from the wall clock, so every run asked for the same 30 minutes and a
  row left by the previous run made the server refuse it. These tests pin the
  replacement: the slot is a function of the **run** (so two runs differ), it stays
  inside the limits the API enforces, and an attempt only ever moves further back.
*/

const now = new Date('2026-12-11T12:08:18.000Z');
const minutesBack = (start: Date) => (now.getTime() - start.getTime()) / 60_000;

test.describe('manual time-tracking slot', () => {
  test('is deterministic for one run, so a retry asks for the same window', () => {
    const first = manualSlotForRun({ now, runId: '48779369322' });
    const again = manualSlotForRun({ now, runId: '48779369322' });

    expect(again.toISOString()).toBe(first.toISOString());
  });

  test('differs between runs, which is the whole point', () => {
    const slots = new Set(
      ['48779369322', '48791503591', '48753004148', '48786570471'].map((runId) =>
        manualSlotForRun({ now, runId }).toISOString(),
      ),
    );

    expect(slots.size).toBe(4);
  });

  test('stays at least 36 h back and below the 3-day limit the old spec needed', () => {
    for (let index = 0; index < 200; index += 1) {
      const slot = manualSlotForRun({ now, runId: `run-${index}`, attempt: index % 4 });
      const back = minutesBack(slot);

      // Away from "now": the report pack reads the last 24 h, and today belongs to
      // the timers this spec starts.
      expect(back).toBeGreaterThanOrEqual(manualSlotBounds.minimumMinutesBack);
      // Inside the window every stack already had to allow (the old spec used 3 days).
      expect(back).toBeLessThan(3 * 24 * 60);
    }
  });

  test('moves further back on each attempt, never towards now', () => {
    const base = manualSlotForRun({ now, runId: '48779369322', attempt: 0 });
    const steps = [1, 2, 3].map((attempt) =>
      manualSlotForRun({ now, runId: '48779369322', attempt }),
    );

    for (const [index, step] of steps.entries()) {
      const previous = index === 0 ? base : steps[index - 1];
      expect(step.getTime()).toBe(previous.getTime() - manualSlotBounds.stepMinutes * 60_000);
    }
  });

  test('clamps an out-of-range attempt instead of inventing a slot', () => {
    const last = manualSlotForRun({
      now,
      runId: 'x',
      attempt: manualSlotBounds.maximumAttempts - 1,
    });

    expect(manualSlotForRun({ now, runId: 'x', attempt: 99 }).toISOString()).toBe(
      last.toISOString(),
    );
    expect(manualSlotForRun({ now, runId: 'x', attempt: -5 }).toISOString()).toBe(
      manualSlotForRun({ now, runId: 'x', attempt: 0 }).toISOString(),
    );
  });

  test('drops seconds and milliseconds, because the form has minute precision', () => {
    const slot = manualSlotForRun({ now, runId: '48779369322' });

    expect(slot.getSeconds()).toBe(0);
    expect(slot.getMilliseconds()).toBe(0);
  });

  test('works without a run id (a laptop), still spread per minute', () => {
    const first = manualSlotForRun({ now, runId: null });
    const later = manualSlotForRun({ now: new Date(now.getTime() + 60_000), runId: null });

    expect(minutesBack(first)).toBeGreaterThanOrEqual(manualSlotBounds.minimumMinutesBack);
    expect(first.toISOString()).not.toBe(later.toISOString());
  });

  test('recognises the refusal it is allowed to move past, and only that one', () => {
    expect(isTimeLogOverlap('{"code":"TIME_LOG_OVERLAP"}')).toBe(true);
    expect(isTimeLogOverlap('{"code":"TIME_LOG_INVALID_RANGE"}')).toBe(false);
    expect(isTimeLogOverlap('')).toBe(false);
  });
});
