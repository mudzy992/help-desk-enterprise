import type { Prisma } from '../../generated/prisma/client';
import { mapVisibilityToPersistence } from '../settings/settings.persistence-map';
import type { SettingsRegistry } from '../settings/settings.types';
import { computeCatalogStateHash, stableJsonStringify } from './catalog-state-hash';
import {
  configApplyDomains,
  type ConfigApplyDomain,
} from './config-apply-contract';
import { isConfigApplyDomainInScope } from './config-versioning-scopes';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import type { ConfigSnapshot } from './config-versioning.types';

/**
 * W3.28 (`BA-config-versioning-05`): ACTIVE has to mean "the live state is what
 * the snapshot says", not "the apply function returned without throwing".
 *
 * The check runs **inside the activation transaction**, right after the domains
 * were applied and before the candidate is promoted, and it reads back through
 * the same client — so it sees exactly what will commit. Anything that does not
 * match rolls the whole transaction back and answers
 * `409 CONFIG_APPLY_PARITY_MISMATCH` with the offending paths. A version cannot
 * become ACTIVE while the database disagrees with it.
 *
 * What is compared, and why that is enough (see `config-apply-contract.ts`):
 * - settings — every key the apply would write, field by field;
 * - routing  — the whole rule set, because the phase replaces it;
 * - sla      — calendars (with holidays), profiles, rules, escalations and the
 *              priority matrix, field by field for the rows the snapshot names,
 *              plus "nothing else survives" for the replaced tables;
 * - catalog  — the state hash over the Service/FormVersion row set;
 * - templates — the identity set and the toggles that decide whether a template
 *              is usable (a template body is already guarded by its own writer).
 */
export type ConfigParityIssue = {
  readonly domain: ConfigApplyDomain;
  readonly path: string;
  readonly expected: string;
  readonly actual: string;
};

export type ConfigParityInput = {
  readonly snapshot: ConfigSnapshot;
  readonly registry: SettingsRegistry;
  /**
   * W3.29 (`BA-config-versioning-06`): only the domains the apply actually touched
   * are verified. Demanding parity for a domain the activation deliberately did not
   * write would refuse a correct activation.
   */
  readonly domains?: readonly ConfigApplyDomain[];
};

export async function verifyAppliedConfigSnapshot(
  transaction: Prisma.TransactionClient,
  input: ConfigParityInput,
): Promise<void> {
  const domains = input.domains ?? configApplyDomains;
  const inScope = (domain: ConfigApplyDomain): boolean =>
    isConfigApplyDomainInScope(domains, domain);
  const issues: ConfigParityIssue[] = [
    ...(inScope('settings') ? await verifySettings(transaction, input) : []),
    ...(inScope('routing') ? await verifyRouting(transaction, input) : []),
    ...(inScope('sla') ? await verifySla(transaction, input) : []),
    ...(inScope('catalog') ? await verifyCatalog(transaction, input) : []),
    ...(inScope('templates') ? await verifyTemplates(transaction, input) : []),
  ];
  if (issues.length === 0) {
    return;
  }
  throw new ConfigVersioningError(
    configVersioningErrorCodes.applyParityMismatch,
    issues.slice(0, 50).map((entry) => ({
      code: `PARITY_${entry.domain.toUpperCase()}`,
      path: `${entry.domain}.${entry.path}`,
      message: `expected ${entry.expected}, stored ${entry.actual}`,
    })),
    { domainCount: new Set(issues.map((entry) => entry.domain)).size },
  );
}

function issue(
  domain: ConfigApplyDomain,
  path: string,
  expected: unknown,
  actual: unknown,
): ConfigParityIssue {
  return {
    domain,
    path,
    expected: describeValue(expected),
    actual: describeValue(actual),
  };
}

function describeValue(value: unknown): string {
  if (value === undefined) {
    return 'absent';
  }
  const text = stableJsonStringify(value);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

async function verifySettings(
  transaction: Prisma.TransactionClient,
  input: ConfigParityInput,
): Promise<ConfigParityIssue[]> {
  const expected = Object.entries(input.snapshot.settings).filter(([key]) => {
    const definition = input.registry.getDefinition(key);
    return definition !== undefined && definition.visibility !== 'secret';
  });
  if (expected.length === 0) {
    return [];
  }
  const rows = await transaction.appSetting.findMany({
    where: { key: { in: expected.map(([key]) => key) } },
    select: { key: true, value: true, scope: true, isSecret: true },
  });
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const issues: ConfigParityIssue[] = [];
  for (const [key, value] of expected) {
    const definition = input.registry.getDefinition(key);
    if (definition === undefined) {
      continue;
    }
    const persistence = mapVisibilityToPersistence(definition.visibility);
    const row = byKey.get(key);
    if (row === undefined) {
      issues.push(issue('settings', key, value, undefined));
      continue;
    }
    if (stableJsonStringify(row.value) !== stableJsonStringify(value)) {
      issues.push(issue('settings', key, value, row.value));
    }
    if (row.scope !== persistence.scope || row.isSecret !== persistence.isSecret) {
      issues.push(
        issue(
          'settings',
          `${key}.visibility`,
          { scope: persistence.scope, isSecret: persistence.isSecret },
          { scope: row.scope, isSecret: row.isSecret },
        ),
      );
    }
  }
  return issues;
}

async function verifyRouting(
  transaction: Prisma.TransactionClient,
  input: ConfigParityInput,
): Promise<ConfigParityIssue[]> {
  const rows = await transaction.routingRule.findMany({
    select: { id: true, originUnitId: true, serviceId: true, groupId: true },
  });
  const expected = input.snapshot.routing.rules
    .map((rule) => ({
      id: rule.id,
      originUnitId: rule.originUnitId,
      serviceId: rule.serviceId,
      groupId: rule.groupId,
    }))
    .sort(byId);
  const actual = rows
    .map((row) => ({
      id: row.id,
      originUnitId: row.originUnitId,
      serviceId: row.serviceId,
      groupId: row.groupId,
    }))
    .sort(byId);
  return compareCollections('routing', 'routing.rules', expected, actual, true);
}

async function verifySla(
  transaction: Prisma.TransactionClient,
  input: ConfigParityInput,
): Promise<ConfigParityIssue[]> {
  const [calendarRows, profileRows, ruleRows, escalationRows, matrixRows] =
    await Promise.all([
      transaction.businessHoursCalendar.findMany({
        include: { holidays: { orderBy: { date: 'asc' } } },
      }),
      transaction.slaProfile.findMany(),
      transaction.slaRule.findMany(),
      transaction.slaEscalationRule.findMany(),
      transaction.priorityMatrixRule.findMany(),
    ]);

  const expectedCalendars = input.snapshot.sla.calendars.map((calendar) => ({
    id: calendar.id,
    key: calendar.key,
    name: calendar.name,
    timezone: calendar.timezone,
    isActive: calendar.isActive,
    holidays: calendar.holidays.map((holiday) => holiday.date).sort(),
  })).sort(byId);
  const actualCalendars = calendarRows.map((calendar) => ({
    id: calendar.id,
    key: calendar.key,
    name: calendar.name,
    timezone: calendar.timezone,
    isActive: calendar.isActive,
    holidays: calendar.holidays.map((holiday) => toIsoDate(holiday.date)).sort(),
  })).sort(byId);

  const expectedProfiles = input.snapshot.sla.profiles.map((profile) => ({
    id: profile.id,
    key: profile.key,
    name: profile.name,
    calendarId: profile.calendarId,
    isActive: profile.isActive,
  })).sort(byId);
  const actualProfiles = profileRows.map((profile) => ({
    id: profile.id,
    key: profile.key,
    name: profile.name,
    calendarId: profile.calendarId,
    isActive: profile.isActive,
  })).sort(byId);

  const expectedRules = input.snapshot.sla.rules.map((rule) => ({
    id: rule.id,
    slaProfileId: rule.slaProfileId,
    priority: rule.priority,
    evaluationOrder: rule.evaluationOrder,
  })).sort(byId);
  const actualRules = ruleRows.map((rule) => ({
    id: rule.id,
    slaProfileId: rule.slaProfileId,
    priority: rule.priority,
    evaluationOrder: rule.evaluationOrder,
  })).sort(byId);

  const expectedEscalations = input.snapshot.sla.escalations.map((rule) => ({
    id: rule.id,
    slaProfileId: rule.slaProfileId,
    triggerOffsetMinutes: rule.triggerOffsetMinutes,
    targetGroupId: rule.targetGroupId,
  })).sort(byId);
  const actualEscalations = escalationRows.map((rule) => ({
    id: rule.id,
    slaProfileId: rule.slaProfileId,
    triggerOffsetMinutes: rule.triggerOffsetMinutes,
    targetGroupId: rule.targetGroupId,
  })).sort(byId);

  // The matrix is upserted by its natural key (`impact`+`urgency`), not by id: a
  // row that already existed keeps its own id, so comparing ids would refuse a
  // perfectly correct apply after an import with remapped identifiers. The key is
  // what the apply promises, so the key is what parity compares.
  const expectedMatrix = input.snapshot.sla.priorityMatrix.map((rule) => ({
    id: `${rule.impact}:${rule.urgency}`,
    priority: rule.priority,
  })).sort(byId);
  const actualMatrix = matrixRows.map((rule) => ({
    id: `${rule.impact}:${rule.urgency}`,
    priority: rule.priority,
  })).sort(byId);

  // `strict` follows the apply, not the domain: only the tables the phase really
  // replaces (`delete notIn`) may be compared for "nothing else survives".
  // Calendars, profiles and matrix rows are upserted and never deleted, so an
  // extra live row is not a parity failure there.
  return [
    ...compareCollections('sla', 'sla.calendars', expectedCalendars, actualCalendars, false),
    ...compareCollections('sla', 'sla.profiles', expectedProfiles, actualProfiles, false),
    ...compareCollections('sla', 'sla.rules', expectedRules, actualRules, true),
    ...compareCollections('sla', 'sla.escalations', expectedEscalations, actualEscalations, true),
    ...compareCollections('sla', 'sla.priorityMatrix', expectedMatrix, actualMatrix, false),
  ];
}

async function verifyCatalog(
  transaction: Prisma.TransactionClient,
  input: ConfigParityInput,
): Promise<ConfigParityIssue[]> {
  const expectedHash = input.snapshot.catalogStateHash;
  if (expectedHash === undefined) {
    // Legacy snapshot without the precondition: nothing to compare against, and
    // inventing a hash from today's rows would compare the state with itself.
    return [];
  }
  const [services, forms] = await Promise.all([
    transaction.service.findMany(),
    transaction.formVersion.findMany(),
  ]);
  const actualHash = computeCatalogStateHash(services, forms);
  return actualHash === expectedHash
    ? []
    : [issue('catalog', 'catalog.stateHash', expectedHash, actualHash)];
}

async function verifyTemplates(
  transaction: Prisma.TransactionClient,
  input: ConfigParityInput,
): Promise<ConfigParityIssue[]> {
  const section = input.snapshot.templates;
  if (section === undefined) {
    return [];
  }
  const templateIds = section.responseTemplates.map((template) => template.id);
  const playbookIds = section.playbooks.map((playbook) => playbook.id);
  const [templateRows, playbookRows] = await Promise.all([
    templateIds.length === 0
      ? Promise.resolve([])
      : transaction.responseTemplate.findMany({
          where: { id: { in: templateIds }, ownerUserId: null },
          select: { id: true, isActive: true },
        }),
    playbookIds.length === 0
      ? Promise.resolve([])
      : transaction.playbook.findMany({
          where: { id: { in: playbookIds } },
          select: { id: true, isActive: true },
        }),
  ]);
  const issues: ConfigParityIssue[] = [];
  const templateById = new Map(templateRows.map((row) => [row.id, row]));
  for (const template of section.responseTemplates) {
    const row = templateById.get(template.id);
    if (row === undefined) {
      issues.push(issue('templates', `templates.responseTemplates.${template.id}`, 'present', 'absent'));
    } else if (row.isActive !== template.isActive) {
      issues.push(issue('templates', `templates.responseTemplates.${template.id}.isActive`, template.isActive, row.isActive));
    }
  }
  const playbookById = new Map(playbookRows.map((row) => [row.id, row]));
  for (const playbook of section.playbooks) {
    const row = playbookById.get(playbook.id);
    if (row === undefined) {
      issues.push(issue('templates', `templates.playbooks.${playbook.id}`, 'present', 'absent'));
    } else if (row.isActive !== playbook.isActive) {
      issues.push(issue('templates', `templates.playbooks.${playbook.id}.isActive`, playbook.isActive, row.isActive));
    }
  }
  return issues;
}

function compareCollections(
  domain: ConfigApplyDomain,
  path: string,
  expected: readonly { readonly id: string }[],
  actual: readonly { readonly id: string }[],
  strict: boolean,
): ConfigParityIssue[] {
  const expectedById = new Map(expected.map((row) => [row.id, row]));
  const actualById = new Map(actual.map((row) => [row.id, row]));
  const issues: ConfigParityIssue[] = [];
  for (const [id, row] of expectedById) {
    const stored = actualById.get(id);
    if (stored === undefined) {
      issues.push(issue(domain, `${path}.${id}`, row, 'absent'));
    } else if (stableJsonStringify(stored) !== stableJsonStringify(row)) {
      issues.push(issue(domain, `${path}.${id}`, row, stored));
    }
  }
  if (strict) {
    for (const [id, row] of actualById) {
      if (!expectedById.has(id)) {
        issues.push(issue(domain, `${path}.${id}`, 'absent', row));
      }
    }
  }
  return issues;
}

function byId(left: { readonly id: string }, right: { readonly id: string }): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function toIsoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}
