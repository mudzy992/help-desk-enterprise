/**
 * W3.49 (`BA-privacy-06`): the difference between "someone asked for the file"
 * and "the file reached the client" is a stream, not a counter. These tests drive
 * the stream to every terminal state and check that exactly one settlement is
 * written, with the right outcome.
 */
import { Readable } from 'node:stream';
import { classifyDeliveryError, trackExportDelivery, type ExportDeliveryResult } from './export-delivery';

const sink = () => {
  const results: ExportDeliveryResult[] = [];
  return {
    results,
    sink: {
      settle: async (result: ExportDeliveryResult) => {
        results.push(result);
      },
    },
  };
};

const consume = (stream: Readable): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => parts.push(chunk));
    stream.once('end', () => resolve(Buffer.concat(parts)));
    stream.once('error', reject);
  });

describe('W3.49 export delivery tracking', () => {
  it('reports a delivery only after the consumer reached the end', async () => {
    const { results, sink: target } = sink();
    const delivery = trackExportDelivery({ stream: Readable.from([Buffer.from('a'), Buffer.from('bc')]), sink: target });
    const body = await consume(delivery.stream);
    await delivery.whenSettled();
    expect(body.toString()).toBe('abc');
    expect(results).toEqual([{ delivered: true, bytes: 3, durationMs: expect.any(Number), reason: null }]);
  });

  it('reports a read failure and hands the error to the consumer', async () => {
    const { results, sink: target } = sink();
    const source = new Readable({
      read() {
        this.push(Buffer.from('abc'));
        this.destroy(new Error('EIO: read failed'));
      },
    });
    const delivery = trackExportDelivery({ stream: source, sink: target });
    await expect(consume(delivery.stream)).rejects.toThrow('EIO');
    await delivery.whenSettled();
    expect(results).toEqual([{ delivered: false, bytes: 3, durationMs: expect.any(Number), reason: 'read_failed' }]);
  });

  it('names a cipher failure as a decryption failure', async () => {
    const { results, sink: target } = sink();
    const source = new Readable({
      read() {
        this.push(Buffer.from('tampered'));
        this.destroy(new Error('export_truncated'));
      },
    });
    const delivery = trackExportDelivery({ stream: source, sink: target });
    await expect(consume(delivery.stream)).rejects.toThrow('export_truncated');
    await delivery.whenSettled();
    expect(results[0]).toMatchObject({ delivered: false, reason: 'decrypt_failed' });
  });

  it('does not count a client that disconnects mid-stream', async () => {
    const { results, sink: target } = sink();
    const delivery = trackExportDelivery({
      stream: Readable.from([Buffer.from('abc'), Buffer.from('def')]),
      sink: target,
    });
    await new Promise<void>((resolve) => {
      delivery.stream.once('data', () => {
        delivery.stream.destroy();
        resolve();
      });
      delivery.stream.once('close', resolve);
    });
    await delivery.whenSettled();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ delivered: false, reason: 'client_aborted' });
  });

  it('settles once even when end and close both fire', async () => {
    const { results, sink: target } = sink();
    const delivery = trackExportDelivery({ stream: Readable.from([Buffer.from('x')]), sink: target });
    await consume(delivery.stream);
    await new Promise((resolve) => setImmediate(resolve));
    await delivery.whenSettled();
    expect(results).toHaveLength(1);
  });

  it('never lets a failed audit write break the download', async () => {
    const warnings: string[] = [];
    const delivery = trackExportDelivery({
      stream: Readable.from([Buffer.from('body')]),
      sink: {
        settle: () => {
          throw new Error('audit_down');
        },
      },
      logger: { warn: (message: string) => warnings.push(message) },
    });
    await expect(consume(delivery.stream)).resolves.toEqual(Buffer.from('body'));
    await delivery.whenSettled();
    expect(warnings[0]).toContain('audit_down');
  });

  it('classifies cipher errors apart from file errors', () => {
    expect(classifyDeliveryError(new Error('export_format_invalid'))).toBe('decrypt_failed');
    expect(classifyDeliveryError(new Error('Unsupported state or unable to authenticate data'))).toBe('decrypt_failed');
    expect(classifyDeliveryError(new Error('ENOENT: no such file or directory'))).toBe('read_failed');
  });
});
