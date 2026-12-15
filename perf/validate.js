/**
 * Sanity check for the load-test package without k6.
 *
 *   node perf/validate.js
 *
 * It validates the parts that can be checked offline: parameter derivation,
 * Socket.IO packet encoding/decoding and the report renderer. Run it after any
 * change to perf/ — a broken helper would otherwise only show up as a failed
 * load run in the middle of a 30-minute window.
 */

import { readFileSync } from 'node:fs';
import { perfConfig, fullThresholds, ciThresholds, smokeThresholds, scenarioVus } from './config.js';
import { ticketMessageIdempotencyKey } from './lib/ticket-message-idempotency-key.js';
import { buildScenarioLoadShape } from './lib/load-shape.js';
import {
  buildSocketUrl,
  encodeConnectPacket,
  encodeEventPacket,
  encodePongPacket,
  isConnectErrorPacket,
  isOpenPacket,
  isPingPacket,
  parseEventPacket,
} from './lib/socket-io-packets.js';
import { renderMarkdown } from './report.js';

let failures = 0;

function check(description, condition, detail) {
  if (condition) {
    console.log(`  ok   ${description}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL ${description}${detail === undefined ? '' : ` — ${detail}`}`);
}

function section(title) {
  console.log(`\n${title}`);
}

section('config');
const vus = scenarioVus(perfConfig);
check(
  'active pool matches virtualUsers * activeRatio',
  vus.active === Math.round(2800 * 0.7),
  `active=${vus.active}`,
);
check(
  'behaviour mix covers the whole pool',
  vus.browserDashboard + vus.agentTicketFlow + vus.searchHeavy + vus.websocketClients ===
    vus.active,
  `${vus.browserDashboard}+${vus.agentTicketFlow}+${vus.searchHeavy}+${vus.websocketClients} != ${vus.active}`,
);
check('budgets come from the plan (§4.2)', perfConfig.budgets.readP95Ms === 200);
check(
  'thresholds reference the custom trends',
  Object.keys(fullThresholds(perfConfig)).includes('tickets_list_duration'),
);
const catalogThresholds = ciThresholds(perfConfig);
check(
  'CI gates /services with the existing read p95 budget',
  catalogThresholds.service_catalog_duration?.[0] ===
    `p(95)<${perfConfig.budgets.readP95Ms * 2.5}`,
);
check(
  'CI gates the service-list payload at its 1 MiB response cap',
  catalogThresholds.service_catalog_payload_kb?.[0] ===
    `p(95)<=${perfConfig.budgets.serviceCatalogPayloadKb}`,
);
check(
  'CI fails if the BA-10 catalog envelope contract is invalid',
  catalogThresholds.service_catalog_contract_failures?.[0] === 'count<1',
);
check(
  'CI search and message p95 gates remain unchanged',
  catalogThresholds.search_duration?.[0] === 'p(95)<500' &&
    catalogThresholds.ticket_message_duration?.[0] === 'p(95)<1000',
);
const localSmokeThresholds = smokeThresholds({ ...perfConfig, profile: 'full' });
check(
  'non-CI smoke still gates the service catalog at the SLO read budget',
  localSmokeThresholds.service_catalog_duration?.[0] ===
    `p(95)<${perfConfig.budgets.readP95Ms}`,
);

section('k6 load shape');
const rampedSmoke = buildScenarioLoadShape({
  exec: 'searchHeavy',
  vus: 20,
  duration: '5m',
  behaviour: 'search_heavy',
  rampUp: '30s',
});
check(
  'smoke ramp spreads VU startup and holds the target for five minutes',
  rampedSmoke.executor === 'ramping-vus' &&
    rampedSmoke.startVUs === 0 &&
    JSON.stringify(rampedSmoke.stages) ===
      JSON.stringify([
        { duration: '30s', target: 20 },
        { duration: '5m', target: 20 },
      ]) &&
    rampedSmoke.gracefulRampDown === '30s',
);
const constantSmoke = buildScenarioLoadShape({
  exec: 'searchHeavy',
  vus: 20,
  duration: '5m',
  behaviour: 'search_heavy',
  rampUp: 'constant',
});
check(
  'constant-VU profile remains available for explicit comparisons',
  constantSmoke.executor === 'constant-vus' &&
    constantSmoke.vus === 20 &&
    constantSmoke.duration === '5m',
);
const fullWithoutRamp = buildScenarioLoadShape({
  exec: 'browserDashboard',
  vus: 784,
  duration: '30m',
  behaviour: 'browser_dashboard',
});
check(
  'full profile keeps its previous constant shape when RAMP_UP is unset',
  fullWithoutRamp.executor === 'constant-vus' &&
    fullWithoutRamp.vus === 784 &&
    fullWithoutRamp.duration === '30m',
);
const smokeSourceForLoadShape = readFileSync('perf/smoke.js', 'utf8');
check(
  'smoke defaults to a 30-second ramp and uses the tested shape builder',
  /const rampUp = __ENV\\.RAMP_UP \\|\\| '30s'/.test(smokeSourceForLoadShape) &&
    /buildScenarioLoadShape/.test(smokeSourceForLoadShape),
);
const perfWorkflowSource = readFileSync('.github/workflows/perf-smoke.yml', 'utf8');
check(
  'CI explicitly runs the smoke with the 30-second ramp',
  /RAMP_UP: 30s/.test(perfWorkflowSource),
);
const perfRateLimitSecret =
  /GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET:\s*"base64:([^"]+)"/.exec(perfWorkflowSource)?.[1] ?? '';
check(
  'CI keeps the Redis-backed ingress limiter enabled with a test-only high-volume budget',
  /GLOBAL_HTTP_RATE_LIMIT_ENABLED:\s*"true"/.test(perfWorkflowSource) &&
    /GLOBAL_HTTP_RATE_LIMIT_REQUESTS_PER_WINDOW:\s*"100000"/.test(perfWorkflowSource) &&
    Buffer.from(perfRateLimitSecret, 'base64').length === 32,
);

section('ticket message idempotency');
const messageKeyA = ticketMessageIdempotencyKey(81, 0, 1_798_000_000_000);
const messageKeyB = ticketMessageIdempotencyKey(81, 1, 1_798_000_000_000);
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/;
check('message idempotency keys satisfy the DTO UUID v4 contract', uuidV4.test(messageKeyA), messageKeyA);
check('message idempotency key changes per VU iteration', messageKeyA !== messageKeyB);
check(
  'message idempotency key changes between smoke runs',
  messageKeyA !== ticketMessageIdempotencyKey(81, 0, 1_798_000_000_001),
);

section('k6 scenario contract');

/**
 * k6 calls a scenario's `exec` function with the `setup()` return value as its only
 * argument. Behaviours take `(config, data)` so they can be exercised outside k6, so the
 * entry file must export a one-argument wrapper per scenario — passing the behaviour
 * directly cost a 35-minute CI job that burned 10 million failed iterations
 * (`TypeError: Cannot read property 'tokens' of undefined`). The check is static because
 * `k6/*` is not importable from Node.
 */
for (const entry of ['perf/smoke.js', 'perf/full.js']) {
  const source = readFileSync(entry, 'utf8');
  const execNames = [...new Set([...source.matchAll(/exec: '([A-Za-z0-9_]+)'/g)].map((m) => m[1]))];
  check(`${entry} declares scenarios`, execNames.length > 0, `names=${execNames.join(',')}`);
  for (const name of execNames) {
    const wrapper = new RegExp(`export function ${name}\\(([^)]*)\\)`);
    const match = wrapper.exec(source);
    const params = (match?.[1] ?? '').split(',').map((p) => p.trim()).filter(Boolean);
    check(
      `${entry}: ${name} is exported with exactly the setup data parameter`,
      match !== null && params.length === 1,
      match === null ? 'not exported' : `parameters=[${params.join(', ')}]`,
    );
  }
  check(
    `${entry} declares a setup()`,
    /export function setup\(/.test(source),
  );
}

const scenariosSource = readFileSync('perf/lib/scenarios.js', 'utf8');
check(
  'legacy /search 404 responses are expected rather than counted as transport failures',
  /responseCallback:\s*http\.expectedStatuses\(200,\s*404\)/.test(scenariosSource),
);
check(
  'service-catalog failures identify the exact envelope field that failed',
  /serviceCatalogContractFailureReasons\.add\(1,\s*\{\s*reason\s*\}\)/.test(scenariosSource) &&
    /invalid_json/.test(scenariosSource) &&
    /active_form_projection_invalid/.test(scenariosSource),
);
check(
  'agent reply includes a server-required idempotency key',
  /idempotencyKey:\s*ticketMessageIdempotencyKey\(__VU,\s*__ITER,\s*now\)/.test(scenariosSource),
);
check(
  'agent flow distributes requests across all available ticket fixtures',
  /readTicketIds\(inbox\)/.test(scenariosSource) && /config\.behaviour\.agentTicketIds/.test(scenariosSource),
);
const configSource = readFileSync('perf/config.js', 'utf8');
check(
  'agent fixtures are separate from websocket room subscriptions',
  /AGENT_TICKET_IDS/.test(configSource) && /env\.TICKET_IDS/.test(configSource),
);

section('socket.io packets');
const connect = encodeConnectPacket('/', { token: 'jwt-token' });
check('connect packet carries the token', connect === '40/{"token":"jwt-token"}', connect);
check('open frame detected', isOpenPacket('0{"sid":"abc","upgrades":[]}'));
check('ping frame detected', isPingPacket('2'));
check('pong frame built', encodePongPacket() === '3');
const join = encodeEventPacket('ticket.join', { ticketId: 'ticket-1' });
check('event packet shape', join === '42["ticket.join",{"ticketId":"ticket-1"}]', join);
check(
  'event packet decoded',
  JSON.stringify(parseEventPacket(join)) ===
    JSON.stringify({ event: 'ticket.join', payload: { ticketId: 'ticket-1' } }),
);
check(
  'namespaced event decoded',
  parseEventPacket('42/admin,["notificationCreated",{"id":"n-1"}]')?.event ===
    'notificationCreated',
);
check('heartbeat is not an event', parseEventPacket('2') === null);
check('connect error frame detected', isConnectErrorPacket('44{"message":"Unauthorized"}'));
check(
  'socket url keeps the transport parameters',
  buildSocketUrl('ws://localhost:10001', '/socket.io/') ===
    'ws://localhost:10001/socket.io/?EIO=4&transport=websocket',
);

section('report renderer');
const synthetic = {
  state: { testRunDurationMs: 60_000 },
  metrics: {
    tickets_list_duration: {
      values: { 'p(50)': 120, 'p(95)': 260, 'p(99)': 500, max: 900 },
      thresholds: { 'p(95)<200': { ok: false } },
    },
    http_reqs: { values: { count: 1000 } },
    'http_failure_responses{endpoint:services.catalog,status:0,error_code:11001}': {
      values: { count: 2 },
    },
    'service_catalog_contract_failure_reasons{reason:invalid_json}': {
      values: { count: 1 },
    },
  },
};
const markdown = renderMarkdown(synthetic, {
  ...perfConfig,
  reportLabel: 'synthetic',
});
check('markdown has a title', markdown.startsWith('# Load test — synthetic'));
check('markdown lists the endpoint table row', markdown.includes('GET /tickets'));
check('markdown reports a failed threshold', markdown.includes('p(95)<200 | FAILED'));
check('markdown lists the plan budgets', markdown.includes('P95 read endpoint'));
check(
  'markdown exposes tagged HTTP/network failure status and error-code diagnostics',
  markdown.includes('http_failure_responses{endpoint:services.catalog,status:0,error_code:11001}') &&
    markdown.includes('| 2.00 |'),
);
check(
  'markdown exposes the catalog contract failure reason',
  markdown.includes('service_catalog_contract_failure_reasons{reason:invalid_json}'),
);

console.log('');
if (failures > 0) {
  console.log(`perf/validate: ${failures} check(s) failed`);
  process.exit(1);
}
console.log('perf/validate: all checks passed');
