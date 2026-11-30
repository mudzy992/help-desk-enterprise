import {
  permissionCategoryIds,
  type PermissionCategoryId,
} from './permission-categories';
import { permissionKeys, type PermissionKey } from './authorization.constants';

export type { PermissionCategoryId };
export { permissionCategoryIds };

export type PermissionCatalogEntry = {
  /**
   * W2.55 (`BA-authorization-06`): the entry names a real catalog token, so a
   * renamed or removed permission breaks the build here instead of leaving a row
   * in the RBAC matrix that grants nothing.
   */
  readonly key: PermissionKey;
  readonly description: string;
  readonly categoryId: PermissionCategoryId;
};

const ticket = permissionCategoryIds.ticket;
const service = permissionCategoryIds.service;
const edge = permissionCategoryIds.edge;
const knowledge = permissionCategoryIds.knowledge;

export const permissionCatalogEntries: readonly PermissionCatalogEntry[] = [
  {
    key: permissionKeys.ticketForwardCrossOu,
    categoryId: ticket,
    description:
      'Forward a ticket to another organizational unit (OU-scoped and audited).',
  },
  {
    key: permissionKeys.ticketMerge,
    categoryId: ticket,
    description: 'Merge tickets into a parent ticket (single or bulk) and unmerge them.',
  },
  {
    key: permissionKeys.ticketPriorityOverride,
    categoryId: ticket,
    description:
      'Set the ticket priority manually, overriding the impact × urgency matrix (reason required, audited).',
  },
  {
    key: permissionKeys.ticketTimeManage,
    categoryId: ticket,
    description:
      "Correct or delete other people's time entries and see deleted entries (reason required, audited).",
  },
  {
    key: permissionKeys.ticketLinkManage,
    categoryId: ticket,
    description: 'Link related tickets and remove such links (package 2.4).',
  },
  {
    key: permissionKeys.ticketTemplatesUse,
    categoryId: ticket,
    description:
      'Insert response templates in the composer and work with the ticket playbook checklist.',
  },
  {
    key: permissionKeys.ticketTemplatesPersonal,
    categoryId: ticket,
    description: 'Create and edit personal response templates (visible only to their owner).',
  },
  {
    key: permissionKeys.ticketTemplatesManage,
    categoryId: ticket,
    description:
      'Manage shared response templates and playbooks (within the service scope, reason required, versioned).',
  },
  {
    key: permissionKeys.ticketBulkAssign,
    categoryId: ticket,
    description: 'Bulk-assign tickets to a group or user.',
  },
  {
    key: permissionKeys.ticketBulkStatusUpdate,
    categoryId: ticket,
    description:
      'Bulk-update ticket status (closing statuses may still be blocked).',
  },
  {
    key: permissionKeys.ticketBulkPriorityUpdate,
    categoryId: ticket,
    description: 'Bulk-update ticket priority.',
  },
  {
    key: permissionKeys.ticketBulkBroadcast,
    categoryId: ticket,
    description:
      'Send a structured broadcast message to multiple tickets at once.',
  },
  {
    key: permissionKeys.ticketAttachmentsUpload,
    categoryId: ticket,
    description: 'Upload or delete ticket attachments.',
  },
  {
    key: permissionKeys.ticketAttachmentsDownload,
    categoryId: ticket,
    description: 'List and download ticket attachments.',
  },
  {
    key: permissionKeys.serviceCatalogWrite,
    categoryId: service,
    description: 'Create and edit service catalog entries and onboarding steps.',
  },
  {
    key: permissionKeys.serviceFormsWrite,
    categoryId: service,
    description: 'Create and edit service request forms.',
  },
  {
    key: permissionKeys.serviceAvailabilityWrite,
    categoryId: service,
    description: 'Manage service availability windows and downtime.',
  },
  {
    key: permissionKeys.slaRead,
    categoryId: permissionCategoryIds.sla,
    description: 'View SLA configuration and change history within assigned scope.',
  },
  {
    key: permissionKeys.slaWrite,
    categoryId: permissionCategoryIds.sla,
    description:
      'Manage SLA calendars, profiles, rules, escalations, and the priority matrix.',
  },
  {
    key: permissionKeys.routingRead,
    categoryId: permissionCategoryIds.routing,
    description: 'View ticket routing rules, coverage, and change logs.',
  },
  {
    key: permissionKeys.routingWrite,
    categoryId: permissionCategoryIds.routing,
    description: 'Create and edit ticket routing rules.',
  },
  {
    key: permissionKeys.groupManage,
    categoryId: permissionCategoryIds.group,
    description: 'Create, edit, and delete groups and manage group members.',
  },
  {
    key: permissionKeys.organizationalUnitManage,
    categoryId: permissionCategoryIds.directory,
    description:
      'Create, rename, move and delete organizational units, and map users to them, inside the organizational units the role is assigned to (W2.9).',
  },
  {
    key: permissionKeys.settingsRead,
    categoryId: permissionCategoryIds.settings,
    description: 'View the global private settings registry and configuration projections.',
  },
  {
    key: permissionKeys.settingsWrite,
    categoryId: permissionCategoryIds.settings,
    description: 'Change system settings, policy packs, and config versions.',
  },
  {
    key: permissionKeys.configVersionRead,
    categoryId: permissionCategoryIds.settings,
    description: 'View global configuration versions, snapshots, and diffs.',
  },
  {
    key: permissionKeys.docsAgentRead,
    categoryId: permissionCategoryIds.settings,
    description: 'Read internal documentation intended for support agents.',
  },
  {
    key: permissionKeys.onCallRead,
    categoryId: permissionCategoryIds.settings,
    description: 'See on-call schedules, who is on call now, and request shift swaps (package 2.9).',
  },
  {
    key: permissionKeys.onCallManage,
    categoryId: permissionCategoryIds.settings,
    description: 'Manage on-call schedules: rotation, members and overrides (package 2.9).',
  },
  {
    key: permissionKeys.knowledgeCategoryManage,
    categoryId: permissionCategoryIds.settings,
    description: 'Manage knowledge portal categories (package 2.9).',
  },
  {
    key: permissionKeys.announcementManage,
    categoryId: permissionCategoryIds.settings,
    description: 'Create, publish, edit and withdraw announcements (package 2.9).',
  },
  {
    key: permissionKeys.announcementReportRead,
    categoryId: permissionCategoryIds.settings,
    description: 'See who acknowledged an announcement and remind the rest (package 2.9).',
  },
  {
    key: permissionKeys.configVersionImport,
    categoryId: permissionCategoryIds.settings,
    description:
      'Import a configuration package from another environment as a new draft version (package 2.9).',
  },
  {
    key: permissionKeys.integrationsQueueManage,
    categoryId: permissionCategoryIds.integrations,
    description: 'View and manage the integration job queue (retry, inspect).',
  },
  {
    key: permissionKeys.auditExport,
    categoryId: permissionCategoryIds.audit,
    description: 'Export audit log data (CSV/JSON) and related reports access.',
  },
  {
    key: permissionKeys.reportsExport,
    categoryId: permissionCategoryIds.reports,
    description: 'Access and export dashboard and KPI reports.',
  },
  {
    key: permissionKeys.reportsScheduleManage,
    categoryId: permissionCategoryIds.reports,
    description: 'Create, edit and send scheduled e-mail reports (package 2.5).',
  },
  {
    key: permissionKeys.privacyView,
    categoryId: permissionCategoryIds.privacy,
    description: 'View data subject requests, retention reports and the record of processing (package 2.6).',
  },
  {
    key: permissionKeys.privacyManage,
    categoryId: permissionCategoryIds.privacy,
    description: 'Handle data subject requests, personal data exports, retention and legal holds (package 2.6).',
  },
  {
    key: permissionKeys.privacyAnonymize,
    categoryId: permissionCategoryIds.privacy,
    description: 'Anonymize a former employee (irreversible, package 2.6).',
  },
  {
    key: permissionKeys.opsHealthView,
    categoryId: permissionCategoryIds.observability,
    description: 'View system health: components, scheduled jobs, queues and alarms (package 2.7).',
  },
  {
    key: permissionKeys.opsAlertsManage,
    categoryId: permissionCategoryIds.observability,
    description: 'Configure alarm thresholds and recipients, silence alarms and acknowledge the DLQ baseline (package 2.7).',
  },
  {
    key: permissionKeys.opsAlertsReceive,
    categoryId: permissionCategoryIds.observability,
    description: 'Receive operational alarms by e-mail and in the application (package 2.7).',
  },
  {
    key: permissionKeys.statusIncidentsManage,
    categoryId: permissionCategoryIds.service,
    description: 'Create and update incidents on the status page (package 2.7).',
  },
  {
    key: permissionKeys.supportBundleExport,
    categoryId: permissionCategoryIds.observability,
    description: 'Download a support diagnostics bundle for troubleshooting.',
  },
  {
    key: permissionKeys.confidentialBreakGlass,
    categoryId: permissionCategoryIds.confidential,
    description:
      'Break-glass access to confidential tickets (audited override).',
  },
  {
    key: permissionKeys.knowledgeArticleWrite,
    categoryId: knowledge,
    description: 'Create and edit knowledge base articles.',
  },
  {
    key: permissionKeys.knowledgeArticleReview,
    categoryId: knowledge,
    description: 'Review knowledge base articles awaiting approval.',
  },
  {
    key: permissionKeys.knowledgeArticlePublish,
    categoryId: knowledge,
    description: 'Publish knowledge base articles to end users.',
  },
  {
    key: permissionKeys.edgeConnect,
    categoryId: edge,
    description: 'Connect the Edge Extension client (bootstrap session).',
  },
  {
    key: permissionKeys.edgeNotifyReceive,
    categoryId: edge,
    description: 'Receive Edge Extension notifications and record receipts.',
  },
  {
    key: permissionKeys.ticketMessageSend,
    categoryId: edge,
    description: 'Send quick-reply chat messages from the Edge Extension.',
  },
  {
    key: permissionKeys.ticketRemoteOpenQuickAssist,
    categoryId: edge,
    description:
      'Acknowledge and open Quick Assist remote sessions from Edge.',
  },
  {
    key: permissionKeys.assetRead,
    categoryId: permissionCategoryIds.assets,
    description: 'View assets in the own organizational-unit scope (package 3.2).',
  },
  {
    key: permissionKeys.assetManage,
    categoryId: permissionCategoryIds.assets,
    description: 'Create and edit assets: assignment, status, relations and ticket links (package 3.2).',
  },
  {
    key: permissionKeys.assetImport,
    categoryId: permissionCategoryIds.assets,
    description: 'Import and export assets from Excel/CSV (package 3.2).',
  },
  {
    key: permissionKeys.assetLicenseManage,
    categoryId: permissionCategoryIds.assets,
    description: 'Manage software licences and reveal licence keys (package 3.2).',
  },
  {
    key: permissionKeys.assetContractManage,
    categoryId: permissionCategoryIds.assets,
    description: 'Manage warranties and contracts (package 3.2).',
  },
  {
    key: permissionKeys.assetTypeManage,
    categoryId: permissionCategoryIds.assets,
    description: 'Manage asset types, attributes and locations (package 3.2).',
  },
  {
    key: permissionKeys.assetReportRead,
    categoryId: permissionCategoryIds.assets,
    description: 'Read asset reports (package 3.2).',
  },
  {
    key: permissionKeys.problemRead,
    categoryId: permissionCategoryIds.ticket,
    description: 'View problems and the known-error register in the own organizational-unit scope (package 3.3).',
  },
  {
    key: permissionKeys.problemManage,
    categoryId: permissionCategoryIds.ticket,
    description: 'Run problems of the own problem group: owner, analysis, workaround, known error, status (package 3.3).',
  },
  {
    key: permissionKeys.problemReport,
    categoryId: permissionCategoryIds.ticket,
    description: 'Report a problem for a problem group and link or unlink tickets (package 3.3).',
  },
  {
    key: permissionKeys.problemClose,
    categoryId: permissionCategoryIds.ticket,
    description: 'Close, cancel and reopen problems and bulk-resolve their linked tickets (package 3.3).',
  },
  {
    key: permissionKeys.changeRead,
    categoryId: permissionCategoryIds.ticket,
    description: 'View changes and the change calendar in the own organizational-unit scope (package 3.4).',
  },
  {
    key: permissionKeys.changeRequest,
    categoryId: permissionCategoryIds.ticket,
    description: 'Request changes: create, edit own drafts and submit them (package 3.4).',
  },
  {
    key: permissionKeys.changeManage,
    categoryId: permissionCategoryIds.ticket,
    description: 'Assess, schedule, implement, review, close and cancel changes; manage standard templates (package 3.4).',
  },
  {
    key: permissionKeys.changeApprove,
    categoryId: permissionCategoryIds.ticket,
    description: 'Vote on changes as a member of their change advisory board (package 3.4).',
  },
  {
    key: permissionKeys.integrationsTeamsManage,
    categoryId: permissionCategoryIds.integrations,
    description: 'Configure the Microsoft Teams connector, check readiness, link channels and use the simulator (package 3.1).',
  },
  {
    key: permissionKeys.userDirectoryRead,
    categoryId: permissionCategoryIds.directory,
    description:
      'Search users of the directory inside the organizational units the role is assigned to (W7.55).',
  },
  {
    key: permissionKeys.userManage,
    categoryId: permissionCategoryIds.directory,
    description:
      'Create, edit, deactivate, delete users and grant or revoke their roles inside the organizational units the role is assigned to (W2.10).',
  },
  {
    key: permissionKeys.userSecurityManage,
    categoryId: permissionCategoryIds.directory,
    description:
      'Read an account security view, issue a temporary password, revoke sessions and reset MFA inside the organizational units the role is assigned to (W2.10).',
  },
];
