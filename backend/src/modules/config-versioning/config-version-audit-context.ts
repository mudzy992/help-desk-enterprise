import { createHash } from 'node:crypto';
import type { HttpException } from '@nestjs/common';

/**
 * W3.92 (`BA-config-versioning-19`): what a refusal row needs to say "which operation,
 * over which object, and why" without the caller having to build the entry itself.
 */
export type RefusalContext = {
  readonly operation: string;
  readonly actorUserId: string | null;
  /** The version the request named, when it named one. */
  readonly versionId?: string | undefined;
  /** The uploaded package, for the routes that take a file. */
  readonly packageFile?: { readonly buffer: Buffer } | undefined;
};

/**
 * The identity of a package that may not even parse.
 *
 * A refused import has no version row to point at and the file's own `packageId` is
 * inside the manifest - which is exactly what a malformed file does not have. The
 * digest of the bytes always exists, is stable across retries of the same file, and
 * reveals nothing about the content. When the manifest did load, its anti-replay id is
 * the better identity and is used instead.
 */
export function packageEntityIdOf(
  file: { readonly buffer: Buffer } | undefined,
  packageId: string | null,
): string {
  if (typeof packageId === 'string' && packageId.length > 0) return packageId;
  if (file === undefined || file.buffer.length === 0) return 'unknown';
  return `sha256:${createHash('sha256').update(file.buffer).digest('hex')}`;
}

/**
 * The code the caller was given. The audit row and the response body name one event,
 * so an investigator matches them without guessing.
 */
export function readErrorCode(error: HttpException): string {
  const body = error.getResponse();
  if (typeof body === 'object' && body !== null) {
    const code = (body as { readonly code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return `http_${error.getStatus()}`;
}
