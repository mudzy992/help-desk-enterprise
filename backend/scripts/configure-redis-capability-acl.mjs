#!/usr/bin/env node
/* global console, process, URL */
import { readFile } from 'node:fs/promises';
import Redis from 'ioredis';
import { pathToFileURL } from 'node:url';

/**
 * Builds an isolated CI user from the repository's restricted ACL policy in
 * ops/redis-acl.line. This is a test contract, not a live production ACL export.
 * The integration job keeps the default user untouched for other suites; only
 * W9.7 opts into this account through REDIS_CAPABILITY_*.
 */
export function buildRedisCapabilityAclCommand(definition, username, password) {
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/u.test(username)) {
    throw new Error('REDIS_CAPABILITY_USERNAME must be a safe ACL username');
  }
  if (typeof password !== 'string' || password.length === 0 || /\s/u.test(password)) {
    throw new Error('REDIS_CAPABILITY_PASSWORD must be non-empty and contain no whitespace');
  }

  const tokens = definition.trim().split(/\s+/u);
  if (tokens[0] !== 'ACL' || tokens[1] !== 'SETUSER' || tokens[2] !== 'servicedesk') {
    throw new Error('ops/redis-acl.line must begin with ACL SETUSER servicedesk');
  }
  const rules = tokens.slice(3);
  const passwordRules = rules.filter((rule) => rule.startsWith('>'));
  if (passwordRules.length !== 1) {
    throw new Error('ops/redis-acl.line must define exactly one password rule');
  }
  const requiredApplicationChannelPatterns = [
    '&integration-queue:*',
    '&socket.io#/#*',
    '&socket.io-request#*',
    '&socket.io-response#*',
  ];
  if (!requiredApplicationChannelPatterns.every((pattern) => rules.includes(pattern))) {
    throw new Error('ops/redis-acl.line is missing a required application Pub/Sub channel pattern');
  }
  if (!rules.includes('-@all') || !rules.includes('+@pubsub') || !rules.includes('+@string')) {
    throw new Error('ops/redis-acl.line is missing required least-privilege Redis command rules');
  }

  return [
    'ACL',
    'SETUSER',
    username,
    'reset',
    ...rules.map((rule) => (rule.startsWith('>') ? `>${password}` : rule)),
  ];
}

export async function configureRedisCapabilityAcl(environment = process.env) {
  const host = environment.REDIS_HOST?.trim();
  const port = Number(environment.REDIS_PORT ?? 6379);
  const username = environment.REDIS_CAPABILITY_USERNAME?.trim();
  const password = environment.REDIS_CAPABILITY_PASSWORD;
  if (!host) throw new Error('REDIS_HOST is required');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('REDIS_PORT must be a valid TCP port');
  }

  const definition = await readFile(new URL('../../ops/redis-acl.line', import.meta.url), 'utf8');
  const command = buildRedisCapabilityAclCommand(definition, username, password);
  const client = new Redis({ host, port, lazyConnect: true, connectTimeout: 3_000, maxRetriesPerRequest: 0 });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.call(...command);
    const user = await client.call('ACL', 'GETUSER', username);
    if (user === null || user === undefined) {
      throw new Error('Redis did not retain the capability ACL user');
    }
  } finally {
    client.disconnect();
  }
}

async function main() {
  await configureRedisCapabilityAcl();
  process.stdout.write('✓ disposable Redis capability user loaded from ops/redis-acl.line\n');
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    const reason = error instanceof Error ? error.message : 'unknown error';
    console.error(`Redis capability ACL fixture failed: ${reason}`);
    process.exitCode = 1;
  });
}
