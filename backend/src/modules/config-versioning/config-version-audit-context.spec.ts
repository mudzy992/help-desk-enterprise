import { BadRequestException, ConflictException } from '@nestjs/common';
import { packageEntityIdOf, readErrorCode } from './config-version-audit-context';

/*
  W3.92 (`BA-config-versioning-19`): the identity and the reason a refusal row is
  written with. Both have to work for a request that never reached the service —
  a malformed file, a blocked import, a version name that does not exist.
*/
describe('config version audit context (W3.92)', () => {
  it('prefers the package id the manifest declared', () => {
    expect(packageEntityIdOf({ buffer: Buffer.from('x') }, 'pkg-1')).toBe('pkg-1');
  });

  it('falls back to a content-free digest that is stable across retries', () => {
    const file = { buffer: Buffer.from('package-bytes') };
    const first = packageEntityIdOf(file, null);
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(packageEntityIdOf({ buffer: Buffer.from('package-bytes') }, null)).toBe(first);
    expect(packageEntityIdOf({ buffer: Buffer.from('other-bytes') }, null)).not.toBe(first);
  });

  it('says `unknown` when there is no file and no id, instead of inventing one', () => {
    expect(packageEntityIdOf(undefined, null)).toBe('unknown');
    expect(packageEntityIdOf({ buffer: Buffer.alloc(0) }, '')).toBe('unknown');
  });

  it('reads the code the caller was given', () => {
    expect(readErrorCode(new ConflictException({ code: 'PACKAGE_REPLAYED' }))).toBe(
      'PACKAGE_REPLAYED',
    );
  });

  it('still names something when the response carries no code', () => {
    expect(readErrorCode(new BadRequestException('package file is required'))).toBe('http_400');
  });
});
