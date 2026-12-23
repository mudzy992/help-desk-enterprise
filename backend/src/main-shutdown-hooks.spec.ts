import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('API bootstrap lifecycle wiring', () => {
  it('registers Nest shutdown hooks exactly once after the readiness drain listener', () => {
    const source = readFileSync(join(__dirname, 'main.ts'), 'utf8');
    const registrations = source.match(/\.enableShutdownHooks\s*\(/g) ?? [];

    expect(registrations).toHaveLength(1);
    expect(source.indexOf('registerApiShutdownSignals(apiLifecycle)')).toBeLessThan(
      source.indexOf('application.enableShutdownHooks()'),
    );
  });

  it('marks the API ready only after the HTTP listener successfully starts', () => {
    const source = readFileSync(join(__dirname, 'main.ts'), 'utf8');
    const listen = source.indexOf('await application.listen(port)');
    const ready = source.indexOf('apiLifecycle.markReady()');

    expect(listen).toBeGreaterThanOrEqual(0);
    expect(ready).toBeGreaterThan(listen);
  });
});
