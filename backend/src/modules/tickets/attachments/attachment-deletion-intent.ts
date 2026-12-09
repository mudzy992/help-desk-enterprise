import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { TicketAttachmentStorage } from './attachments.types';
import {
  describeStorageDeletionFailure,
  enqueueStorageDeletion,
  storageDeletionNamespaces,
} from '../../../common/storage-write/storage-deletion';

export const attachmentDeletionNamespace = storageDeletionNamespaces.attachment;

export async function createAttachmentDeletionIntent(
  prisma: PrismaService,
  input: { attachmentId: string; storagePath: string; sizeBytes: number },
): Promise<string> {
  // W3.48: the intent writer is shared now (privacy uses the same manifest), so
  // there is one definition of "delete a file after the row is gone".
  return enqueueStorageDeletion(prisma, {
    id: randomUUID(),
    namespace: attachmentDeletionNamespace,
    key: input.attachmentId,
    storageKey: input.storagePath,
    sizeBytes: input.sizeBytes,
  });
}

export async function promoteAttachmentDeletion(input: {
  prisma: PrismaService;
  storage: TicketAttachmentStorage;
  intentId: string;
}): Promise<boolean> {
  const intent = await input.prisma.storageWriteIntent.findUniqueOrThrow({ where: { id: input.intentId } });
  try {
    await input.storage.remove(intent.stagingKey);
    await input.prisma.storageWriteIntent.updateMany({
      where: { id: intent.id, status: { in: ['PENDING_PROMOTION', 'PROCESSING'] } },
      data: { status: 'READY', readyAt: new Date(), ownerToken: null, leaseExpiresAt: null, lastError: null },
    });
    return true;
  } catch (error) {
    await input.prisma.storageWriteIntent.updateMany({
      where: { id: intent.id, status: 'PENDING_PROMOTION' },
      data: { lastError: describeStorageDeletionFailure(error), nextAttemptAt: new Date() },
    });
    return false;
  }
}
