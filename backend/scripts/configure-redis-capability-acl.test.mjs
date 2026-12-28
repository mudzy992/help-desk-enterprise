/* global URL */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { buildRedisCapabilityAclCommand } from './configure-redis-capability-acl.mjs';

const repositoryAcl = await readFile(new URL('../../ops/redis-acl.line', import.meta.url), 'utf8');
const testUsername = 'health_capability_test';
const testPassword = 'ci-only-capability-password';

test('test user copies the repository ACL policy and replaces the source identity/password', () => {
  const command = buildRedisCapabilityAclCommand(repositoryAcl, testUsername, testPassword);
  assert.deepEqual(command.slice(0, 5), [
    'ACL',
    'SETUSER',
    testUsername,
    'reset',
    'on',
  ]);
  assert.ok(command.includes(`>${testPassword}`));
  assert.ok(!command.includes('>change-me'));
  assert.ok(command.includes('-@all'));
  assert.ok(command.includes('+@string'));
  assert.ok(command.includes('+@pubsub'));
  assert.ok(command.includes('&integration-queue:*'));
  assert.ok(command.includes('&socket.io#/#*'));
  assert.ok(command.includes('&socket.io-request#*'));
  assert.ok(command.includes('&socket.io-response#*'));
});

test('W9.18 support-bundle approval keys and Lua operations fit the restricted ACL', () => {
  const rules = repositoryAcl.trim().split(/\s+/u).slice(3);
  // The Redis client prefixes these app keys with `servicedesk:` locally and
  // `<deployment>:servicedesk:` in production. Both are covered without adding
  // a support-bundle-specific key glob or broadening the Redis account.
  assert.ok(rules.includes('~servicedesk:*'));
  assert.ok(rules.includes('~*servicedesk:*'));
  assert.ok(rules.includes('-@all'));
  assert.ok(rules.includes('-@dangerous'));
  for (const permission of [
    '+eval',
    '+@read',
    '+@write',
    '+@keyspace',
    '+@string',
    '+@sortedset',
  ]) {
    assert.ok(rules.includes(permission), `ACL does not grant ${permission}`);
  }
});

test('rejects incomplete or malformed ACL identities and source policy', () => {
  assert.throws(() => buildRedisCapabilityAclCommand(repositoryAcl, '', testPassword), /username/u);
  assert.throws(() => buildRedisCapabilityAclCommand(repositoryAcl, testUsername, ''), /password/iu);
  assert.throws(() => buildRedisCapabilityAclCommand(repositoryAcl, testUsername, 'has spaces'), /whitespace/u);
  assert.throws(() => buildRedisCapabilityAclCommand('ACL SETUSER another on >secret', testUsername, testPassword), /servicedesk/u);
  assert.throws(
    () => buildRedisCapabilityAclCommand(repositoryAcl.replace('&socket.io#/#* ', ''), testUsername, testPassword),
    /channel pattern/u,
  );
});
