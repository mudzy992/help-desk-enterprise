import { PrismaService } from '../../common/prisma/prisma.service';
import { createChangeLogCommand } from '../change-log/change-log-command';
import {
  changeLogActions,
  changeLogEntityTypes,
} from '../change-log/change-log.constants';
import type { ChangeLogAction } from '../change-log/change-log.types';
import { recordChangeLog } from '../change-log/record-change-log';
import { requireChangeReason } from '../change-log/require-change-reason';
import { KnowledgeBaseError } from './knowledge-base.error';
import type { KnowledgeArticleRecord } from './knowledge-base.types';
import { toKnowledgeArticleSnapshot } from './to-knowledge-article-response';
import { withChangeLog } from '../change-log/change-log-transaction';

export async function recordKnowledgeArticleChange(
  prisma: PrismaService,
  input: {
    readonly action: ChangeLogAction;
    readonly reason: string;
    readonly before: KnowledgeArticleRecord | null;
    /** `null` for a delete: after it the article does not exist. */
    readonly after: KnowledgeArticleRecord | null;
    readonly actorUserId: string | null;
  },
): Promise<void> {
  let reason: string;
  try {
    reason = requireChangeReason(input.reason);
  } catch {
    throw new KnowledgeBaseError('REASON_REQUIRED');
  }
  // A delete has no `after`; a create has no `before`. Either way the subject is
  // the article the entry is about, never an empty id (`BA-clog-03`).
  const subject = input.after ?? input.before;
  if (subject === null) {
    throw new Error('recordKnowledgeArticleChange needs a subject');
  }
  await withChangeLog(prisma, async (transaction) => {
    await recordChangeLog(
      transaction,
      createChangeLogCommand({
        entityType: changeLogEntityTypes.knowledgeArticle,
        entityId: subject.id,
        action: input.action,
        reason,
        before:
          input.before === null
            ? {}
            : toKnowledgeArticleSnapshot(input.before),
        after:
          input.after === null
            ? {}
            : toKnowledgeArticleSnapshot(input.after),
        actorUserId: input.actorUserId,
      }),
    );
  });
}

export { changeLogActions };
