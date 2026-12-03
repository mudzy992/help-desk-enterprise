import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import {
  bumpSettingsRevision,
  readSettingsRevision,
  settingsRevisionId,
  settingsRevisionInitialValue,
} from './settings-revision';

describe('settings revision (W3.25, BA-settings-02)', () => {
  it('starts at the initial value and increases monotonically', async () => {
    const memory = createInMemorySettingsPrisma();
    const client = memory.prisma;

    expect(await readSettingsRevision(client)).toBe(settingsRevisionInitialValue);
    // A missing row is created at the initial value, an existing one is incremented.
    expect(await bumpSettingsRevision(client)).toBe(settingsRevisionInitialValue);
    expect(await bumpSettingsRevision(client)).toBe(2n);
    expect(await readSettingsRevision(client)).toBe(2n);
    expect(memory.getRevision(settingsRevisionId)).toBe(2n);
  });

  it('reads the initial value when the row does not exist yet', async () => {
    const client = {
      configRevision: {
        findUnique: async () => null,
        upsert: async () => ({ revision: 1n }),
      },
    } as unknown as Parameters<typeof readSettingsRevision>[0];
    expect(await readSettingsRevision(client)).toBe(settingsRevisionInitialValue);
  });
});
