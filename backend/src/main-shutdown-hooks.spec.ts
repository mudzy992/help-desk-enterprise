import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('API bootstrap shutdown hooks', () => {
  it('registers Nest shutdown hooks exactly once', () => {
    const source = readFileSync(join(__dirname, 'main.ts'), 'utf8');
    const registrations = source.match(/\.enableShutdownHooks\s*\(/g) ?? [];

    expect(registrations).toHaveLength(1);
  });
});
