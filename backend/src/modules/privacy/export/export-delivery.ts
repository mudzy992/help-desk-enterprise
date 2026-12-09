import { Transform, type Readable } from 'node:stream';

/**
 * W3.49 (`BA-privacy-06`): a download is two facts, not one.
 *
 * Until now `openDownload` incremented `downloadCount` and wrote
 * `privacy.export.downloaded` **before** a single byte left the process: a
 * missing file, a truncated ciphertext or a client that closed the tab in the
 * first millisecond all looked like a completed delivery. That is not just an
 * inaccurate counter - the audit trail claimed a transfer of personal data that
 * never happened (or hid one that partially did).
 *
 * This module watches the stream that is actually handed to the response and
 * settles exactly once:
 *  - `end` reached                       → delivered (bytes + duration);
 *  - `error` on the source or the cipher → failed (`decrypt_failed` / `read_failed`);
 *  - `close` without `end`               → failed (`client_aborted`).
 */
export type ExportDeliveryReason = 'client_aborted' | 'decrypt_failed' | 'read_failed' | 'file_missing';

export type ExportDeliveryResult = {
  readonly delivered: boolean;
  readonly bytes: number;
  readonly durationMs: number;
  readonly reason: ExportDeliveryReason | null;
};

export type ExportDeliverySink = {
  settle(result: ExportDeliveryResult): Promise<void> | void;
};

export type ExportDeliveryLogger = { warn(message: string): void };

/** Cipher failures name themselves; anything else came from the file or the socket. */
export function classifyDeliveryError(error: unknown): ExportDeliveryReason {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (message.startsWith('export_') || message.includes('authenticate') || message.includes('unsupported state')) {
    return 'decrypt_failed';
  }
  return 'read_failed';
}

/**
 * Wraps the decrypted stream, counts the plaintext bytes that actually go out and
 * reports the outcome to `sink`. The returned stream is the one to hand to the
 * client; the settlement never throws into it (a failed audit write must not
 * corrupt a download that is already streaming).
 */
export type TrackedExportDelivery = {
  /** Hand this to the HTTP response; it is the decrypted, byte-counted stream. */
  readonly stream: Readable;
  /**
   * Resolves once the settlement is durable (or once its failure has been logged).
   * The caller never has to await it to serve the download, but a test or an
   * operator can - that is the difference between "the audit says delivered" and
   * "the audit will probably say delivered".
   */
  whenSettled(): Promise<void>;
};

export function trackExportDelivery(input: {
  readonly stream: Readable;
  readonly sink: ExportDeliverySink;
  readonly startedAt?: number;
  readonly logger?: ExportDeliveryLogger;
  readonly now?: () => number;
}): TrackedExportDelivery {
  const now = input.now ?? (() => Date.now());
  const startedAt = input.startedAt ?? now();
  let bytes = 0;
  let settled = false;
  let resolveSettled: () => void = () => undefined;
  const settledPromise = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });

  const settle = (delivered: boolean, reason: ExportDeliveryReason | null): void => {
    if (settled) return;
    settled = true;
    const result: ExportDeliveryResult = { delivered, bytes, durationMs: Math.max(0, now() - startedAt), reason };
    try {
      void Promise.resolve(input.sink.settle(result))
        .catch((error: unknown) => {
          input.logger?.warn(
            `export_delivery_settle_failed delivered=${delivered} reason=${reason ?? 'none'} error=${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        })
        .finally(resolveSettled);
    } catch (error) {
      input.logger?.warn(`export_delivery_settle_threw error=${error instanceof Error ? error.message : String(error)}`);
      resolveSettled();
    }
  };

  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      callback(null, chunk);
    },
  });

  input.stream.once('error', (error: unknown) => {
    settle(false, classifyDeliveryError(error));
    counter.destroy(error instanceof Error ? error : new Error(String(error)));
  });
  input.stream.once('end', () => settle(true, null));
  counter.once('end', () => settle(true, null));
  counter.once('close', () => {
    // A reader that goes away mid-stream closes the pipe without an `end`; that is
    // a partial delivery, not a successful one and not a silent nothing.
    if (!settled) settle(false, 'client_aborted');
  });

  input.stream.pipe(counter);
  return { stream: counter, whenSettled: () => settledPromise };
}
