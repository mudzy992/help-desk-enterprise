import { test } from '@playwright/test';

/*
  A spec that keeps the run alive far longer than the wrapper's bounds. It asserts
  nothing on purpose: the subject of the test is the wrapper, and the only way to
  see whether it ends the run is to give it a run that would not end by itself.
*/
test('a spec that outlives the stack', async () => {
  await new Promise((resolve) => setTimeout(resolve, 110_000));
});
