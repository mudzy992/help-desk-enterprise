import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  isStepUpPurpose,
  stepUpPurposeAllowedForRoles,
  stepUpPurposePolicy,
  stepUpPurposes,
  stepUpPurposesList,
} from './step-up-purposes';

/*
  W2.48 (`BA-security-04`). The purpose used to be whatever the client typed; it is now a closed,
  server-owned registry, and each privileged purpose names the role its action requires.
 */
describe('step-up purpose registry', () => {
  it('is closed: only registered purposes exist', () => {
    expect(stepUpPurposesList).toEqual([
      'identity-confirmation',
      'bulk-password-reset',
      'rate-limits-change',
      // W3.31 (`BA-config-versioning-07`): config package export.
      'config-export',
      // W3.65 (`BA-config-versioning-13`): accepting a package nothing here can verify.
      'config-import',
      'support-bundle-export-request',
      'support-bundle-export-approval',
      'support-bundle-export-download',
    ]);
    expect(isStepUpPurpose('identity-confirmation')).toBe(true);
    expect(isStepUpPurpose('bulk-password-reset')).toBe(true);
    expect(isStepUpPurpose('rate-limits-change')).toBe(true);
    expect(isStepUpPurpose('config-export')).toBe(true);
    expect(isStepUpPurpose('config-import')).toBe(true);
    expect(isStepUpPurpose('support-bundle-export-request')).toBe(true);
    expect(isStepUpPurpose('support-bundle-export-approval')).toBe(true);
    expect(isStepUpPurpose('support-bundle-export-download')).toBe(true);
    // The string the client used to be free to mint.
    expect(isStepUpPurpose('../../admin')).toBe(false);
    expect(isStepUpPurpose('identity-confirmation ')).toBe(false);
    expect(isStepUpPurpose('')).toBe(false);
    expect(isStepUpPurpose('bulk password reset')).toBe(false);
  });

  it('decides by the roles the consuming action requires', () => {
    expect(stepUpPurposeAllowedForRoles(stepUpPurposes.identity, [])).toBe(true);
    expect(stepUpPurposeAllowedForRoles(stepUpPurposes.identity, ['ADMIN'])).toBe(true);
    expect(stepUpPurposeAllowedForRoles(stepUpPurposes.bulkPasswordReset, [])).toBe(false);
    expect(stepUpPurposeAllowedForRoles(stepUpPurposes.bulkPasswordReset, ['ADMIN'])).toBe(false);
    expect(stepUpPurposeAllowedForRoles(stepUpPurposes.bulkPasswordReset, ['SUPER_ADMIN'])).toBe(true);
    expect(stepUpPurposeAllowedForRoles(stepUpPurposes.rateLimitsChange, ['SUPER_ADMIN'])).toBe(true);
    expect(stepUpPurposeAllowedForRoles(stepUpPurposes.rateLimitsChange, ['ADMIN'])).toBe(false);
  });

  it('declares a policy for every purpose and nothing else', () => {
    expect(Object.keys(stepUpPurposePolicy).sort()).toEqual([...stepUpPurposesList].sort());
    for (const purpose of stepUpPurposesList) {
      expect(stepUpPurposePolicy[purpose].description.length).toBeGreaterThan(10);
    }
    expect(stepUpPurposePolicy[stepUpPurposes.identity].requiredRoleKeys).toHaveLength(0);
    expect(stepUpPurposePolicy[stepUpPurposes.bulkPasswordReset].requiredRoleKeys).toEqual(['SUPER_ADMIN']);
  });

  it('requires a local SuperAdmin proof for each support-bundle phase', () => {
    for (const purpose of [
      stepUpPurposes.supportBundleRequest,
      stepUpPurposes.supportBundleApproval,
      stepUpPurposes.supportBundleDownload,
    ]) {
      expect(stepUpPurposePolicy[purpose].requiredRoleKeys).toEqual(['SUPER_ADMIN']);
      expect(stepUpPurposePolicy[purpose].requiresLocalSuperAdmin).toBe(true);
    }
  });

  it('agrees with the purposes the frontend sends', () => {
    const source = readFileSync(
      path.resolve(__dirname, '../../../../frontend/src/services/security-api.ts'),
      'utf8',
    );
    const block = /identityStepUpPurpose\s*=\s*\{([\s\S]*?)\}\s*as const/u.exec(source)?.[1] ?? '';
    const frontendValues = [...block.matchAll(/:\s*"([^"]+)"/gu)].map((match) => match[1]).sort();
    expect(frontendValues).toEqual([...stepUpPurposesList].sort());
  });
});
