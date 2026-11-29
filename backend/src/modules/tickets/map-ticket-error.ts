import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { TicketsError } from './tickets.error';
import type { TicketsErrorCode } from './tickets.error';
import { ticketErrorMessages } from './ticket-error-messages';
import { translateTicketGroupReferenceError } from './ticket-group-reference-error';

const notFoundCodes: readonly TicketsErrorCode[] = [
  'NOT_FOUND',
  'ORIGIN_UNIT_NOT_FOUND',
  'SERVICE_NOT_FOUND',
  'FORM_VERSION_NOT_FOUND',
  'REQUESTER_NOT_FOUND',
  'PARTICIPANT_NOT_FOUND',
  'PARTICIPANT_USER_NOT_FOUND',
  'PARTICIPANT_GROUP_NOT_FOUND',
  'TIME_LOG_NOT_FOUND',
  'ATTACHMENT_NOT_FOUND',
  'APPROVAL_NOT_FOUND',
  'HANDLER_GROUP_NOT_FOUND',
  'SAVED_VIEW_NOT_FOUND',
  'LINK_NOT_FOUND',
  'LINK_TARGET_NOT_FOUND',
  'RESPONSE_TEMPLATE_NOT_FOUND',
];

const forbiddenCodes: readonly TicketsErrorCode[] = [
  'FORBIDDEN',
  'STATUS_CHANGE_FORBIDDEN',
  'GROUP_INBOX_DISABLED',
  'PARTICIPANTS_DISABLED',
  'CHAT_MESSAGE_TYPES_DISABLED',
  'MESSAGE_TYPE_NOT_ALLOWED',
  'PARTICIPANT_LOCKED',
  'ATTACHMENTS_DISABLED',
  'APPROVALS_DISABLED',
  'APPROVAL_SELF_FORBIDDEN',
  'REOPEN_DISABLED',
  'SPLIT_DISABLED',
  'SPLIT_NOT_ALLOWED',
  'BULK_DISABLED',
  'BULK_ACTION_NOT_ALLOWED',
  'BULK_CLOSE_FORBIDDEN',
  'BULK_SCOPE_MISMATCH',
  'SAVED_VIEWS_DISABLED',
  'CONFIDENTIAL_ACCESS_DENIED',
  'BREAK_GLASS_DISABLED',
  'CSAT_DISABLED',
  'TICKET_ARCHIVED_READ_ONLY',
  'REMOTE_DISABLED',
  'FORWARD_CROSS_OU_DISABLED',
  'FORWARD_CROSS_OU_FORBIDDEN',
  'TIME_LOG_EDIT_WINDOW_EXPIRED',
  'MANUAL_TIME_DISABLED',
  'MENTION_NO_ACCESS',
  'MENTIONS_DISABLED',
  'FOLLOWERS_DISABLED',
  'FOLLOW_NOT_ALLOWED',
  'LINKS_DISABLED',
];

const unavailableCodes: readonly TicketsErrorCode[] = [
  'ROUTING_UNAVAILABLE',
  'ASSIGNMENT_UNAVAILABLE',
  'ATTACHMENTS_STORAGE_UNAVAILABLE',
  'ATTACHMENT_SCAN_UNAVAILABLE',
  'APPROVALS_UNAVAILABLE',
  'WAITING_FOR_USER_UNAVAILABLE',
  'REOPEN_UNAVAILABLE',
  'SPLIT_UNAVAILABLE',
  'BULK_UNAVAILABLE',
  'SAVED_VIEWS_UNAVAILABLE',
  'CLOSE_CODES_UNAVAILABLE',
  'REQUIRED_FIELDS_UNAVAILABLE',
  'REDACTION_UNAVAILABLE',
  'CONFIDENTIAL_UNAVAILABLE',
  'GUARDRAILS_UNAVAILABLE',
  'CSAT_UNAVAILABLE',
  'ARCHIVE_UNAVAILABLE',
  'FORWARDING_UNAVAILABLE',
  'TIME_TRACKING_UNAVAILABLE',
];

export function mapTicketError(error: unknown): HttpException {
  /*
    W2.42 (`BA-groups-07`): a concurrent group delete closes the FK under an
    assignment, and the database answers P2003 on `assignedGroupId`. Only that
    constraint is translated (to 404 `HANDLER_GROUP_NOT_FOUND`); everything else is
    rethrown so a real bug is never disguised as „group not found“.
  */
  const dedicated =
    error instanceof TicketsError ? error : translateTicketGroupReferenceError(error);
  if (dedicated === null) {
    throw error;
  }
  const body =
    dedicated.details === undefined
      ? { code: dedicated.code, message: ticketErrorMessages[dedicated.code] }
      : {
          code: dedicated.code,
          message: ticketErrorMessages[dedicated.code],
          details: dedicated.details,
        };
  if (notFoundCodes.includes(dedicated.code)) {
    return new NotFoundException(body);
  }
  if (forbiddenCodes.includes(dedicated.code)) {
    return new ForbiddenException(body);
  }
  if (unavailableCodes.includes(dedicated.code)) {
    return new ServiceUnavailableException(body);
  }
  if (dedicated.code === 'REMOTE_RATE_LIMITED') {
    return new HttpException(body, HttpStatus.TOO_MANY_REQUESTS);
  }
  if (
    dedicated.code === 'OVERLAPPING_TIMER' ||
    dedicated.code === 'ACTIVE_TIMER_ELSEWHERE' ||
    dedicated.code === 'TIME_TRACKING_NOT_ALLOWED_IN_STATUS' ||
    dedicated.code === 'TIME_LOG_OVERLAP' ||
    dedicated.code === 'TIME_LOG_NOT_ACTIVE' ||
    dedicated.code === 'SAVED_VIEW_NAME_TAKEN' ||
    dedicated.code === 'DUPLICATE_TICKET_BLOCKED' ||
    dedicated.code === 'CSAT_ALREADY_SUBMITTED' ||
    dedicated.code === 'TICKET_NOT_CLAIMABLE' ||
    dedicated.code === 'FORWARD_NOT_ALLOWED_IN_STATUS' ||
    dedicated.code === 'TICKET_NOT_EDITABLE' ||
    dedicated.code === 'TICKET_MERGED' ||
    dedicated.code === 'TICKET_NOT_MERGED' ||
    dedicated.code === 'MERGE_PARENT_INVALID' ||
    dedicated.code === 'MERGE_CHILD_INVALID' ||
    dedicated.code === 'MERGE_CONFIDENTIAL_MISMATCH' ||
    dedicated.code === 'PLAYBOOK_REQUIRED_STEPS_OPEN' ||
    dedicated.code === 'FOLLOWER_LIMIT_REACHED' ||
    dedicated.code === 'LINK_DUPLICATE' ||
    dedicated.code === 'LINK_MERGED' ||
    dedicated.code === 'LINK_LIMIT_REACHED'
  ) {
    return new ConflictException(body);
  }
  return new BadRequestException(body);
}
