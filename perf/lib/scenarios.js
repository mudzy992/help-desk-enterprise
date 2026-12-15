import { check, sleep } from 'k6';
import http from 'k6/http';
import { authorizedHeaders, expectOk, login, pickToken } from './http-helpers.js';
import { performanceMetrics, recordHttpFailure, recordResponse } from './metrics.js';
import { openSocketSession } from './ws-client.js';
import { ticketMessageIdempotencyKey } from './ticket-message-idempotency-key.js';

/**
 * The four plan behaviours are shared by `smoke.js` and `full.js`. The smoke
 * additionally runs a BA-10 `/services` page against its 500-row fixture.
 */

/** Last message timestamp per virtual user, to honour "1 message / 30 s". */
const lastMessageAt = {};

export function setup(config) {
  const agentToken = login(config, config.credentials.agent);
  const requesterToken = login(config, config.credentials.requester);
  const tokens = [agentToken, requesterToken].filter((token) => token !== null);
  if (tokens.length === 0) {
    throw new Error(
      'No access token: set AGENT_EMAIL/AGENT_PASSWORD (and optionally REQUESTER_*) for a seeded environment.',
    );
  }
  // The agent flow opens tickets of the agent's groups; with the requester token
  // half of its VUs got 403 (staging 2026-09-25). It uses the agent only.
  return { tokens, agentTokens: agentToken === null ? tokens : [agentToken] };
}

/** 40%: read the dashboard the way a requester does. */
export function browserDashboard(config, data) {
  const headers = authorizedHeaders(pickToken(data.tokens, __VU));

  const tickets = http.get(`${config.baseUrl}${config.paths.tickets}`, {
    ...headers,
    tags: { endpoint: 'tickets.list' },
  });
  expectOk(tickets, 'tickets.list');
  recordResponse('tickets.list', tickets, config);

  const unread = http.get(`${config.baseUrl}${config.paths.unreadCount}`, {
    ...headers,
    tags: { endpoint: 'notifications.unreadCount' },
  });
  expectOk(unread, 'notifications.unreadCount');
  recordResponse('notifications.unreadCount', unread, config);

  // A Phase 2.4 endpoint that `PERF_BUDGETS.md` gives both a P95 and a payload budget.
  // Nothing called it, so `dashboard_summary_duration` and `dashboard_payload_kb` were
  // "ok" with p95 = 0 — a threshold that cannot fail is not a gate.
  const summary = http.get(`${config.baseUrl}${config.paths.dashboardSummary}`, {
    ...headers,
    tags: { endpoint: 'reports.dashboardSummary' },
  });
  expectOk(summary, 'reports.dashboardSummary');
  recordResponse('reports.dashboardSummary', summary, config);

  sleep(thinkTime(config));
}

/** 35%: list -> detail -> reply every 30 s. */
export function agentTicketFlow(config, data) {
  const token = pickToken(data.agentTokens || data.tokens, __VU);
  const headers = authorizedHeaders(token);

  const inbox = http.get(`${config.baseUrl}${config.paths.ticketInbox}`, {
    ...headers,
    tags: { endpoint: 'tickets.inbox' },
  });
  expectOk(inbox, 'tickets.inbox');

  // Assign a different seeded ticket to each VU when CI supplies the fixture IDs.
  // Otherwise cycle through the visible page instead of sending every agent to
  // its first row (which created an unrealistic hot-ticket write pile-up).
  const seededIds =
    config.behaviour.agentTicketIds?.length > 0
      ? config.behaviour.agentTicketIds
      : config.behaviour.ticketIds || [];
  const ticketIds = seededIds.length > 0 ? seededIds : readTicketIds(inbox);
  const ticketId =
    ticketIds.length === 0
      ? null
      : ticketIds[(Number(__VU) - 1) % ticketIds.length];
  if (ticketId === null) {
    sleep(thinkTime(config));
    return;
  }

  const detail = http.get(`${config.baseUrl}${config.paths.tickets}/${ticketId}`, {
    ...headers,
    tags: { endpoint: 'tickets.detail' },
  });
  expectOk(detail, 'tickets.detail');
  recordResponse('tickets.detail', detail, config);

  const now = Date.now();
  const previous = lastMessageAt[__VU] || 0;
  if (now - previous >= config.behaviour.messageEverySeconds * 1000) {
    lastMessageAt[__VU] = now;
    const message = http.post(
      `${config.baseUrl}${config.paths.tickets}/${ticketId}/messages`,
      JSON.stringify({
        // The DTO requires a UUID v4 idempotency key as well as the message type
        // and body; without it ValidationPipe returns 400 before the handler runs.
        idempotencyKey: ticketMessageIdempotencyKey(__VU, __ITER, now),
        type: 'AGENT_REPLY',
        body: `load test probe ${now}`,
      }),
      { ...headers, tags: { endpoint: 'tickets.message' } },
    );
    expectOk(message, 'tickets.message');
    recordResponse('tickets.message', message, config);
  }

  sleep(thinkTime(config));
}

/**
 * 10%: the search a user actually triggers.
 *
 * Phase 0 measures the CURRENT client behaviour (list + articles + directory
 * fan-out, see plan §1.2) so the after-Phase-1 run can prove the drop to one
 * request per input.
 */
export function searchHeavy(config, data) {
  const headers = authorizedHeaders(pickToken(data.tokens, __VU));
  const probe = `${config.behaviour.searchTerm}-${__VU}`;

    // `q`, not `search`: Phase 1.1 renamed the list parameter, and the old name now gets
    // a 400 from the validation pipe — which the smoke read as "the app is failing" while
    // it was the harness using a stale contract (20 failed requests per run).
    const tickets = http.get(
      `${config.baseUrl}${config.paths.tickets}?q=${encodeURIComponent(probe)}`,
      { ...headers, tags: { endpoint: 'search.listQuery' } },
    );
    expectOk(tickets, 'search.listQuery');

  const search = http.get(
    `${config.baseUrl}${config.paths.search}?q=${encodeURIComponent(probe)}&types=ticket,article,user`,
    {
      ...headers,
      tags: { endpoint: 'search.query' },
      responseCallback: http.expectedStatuses(200, 404),
    },
  );
  // Phase 1 adds /search; before that the endpoint legitimately 404s and must
  // not fail the run — it is reported, not asserted. Keep that expected 404 out
  // of the diagnostic counter too; all other non-2xx/network outcomes are listed.
  recordHttpFailure(search, 'search.query', [404]);
  if (search.status !== 404) {
    recordResponse('search.query', search, config);
  }

  sleep(config.behaviour.searchEverySeconds);
}

/** BA-10: exercise the bounded service-list envelope against a 500-row fixture. */
export function serviceCatalog(config, data) {
  const headers = authorizedHeaders(pickToken(data.tokens, __VU));
  const response = http.get(
    `${config.baseUrl}${config.paths.serviceCatalog}?take=100`,
    { ...headers, tags: { endpoint: 'services.catalog' } },
  );
  expectOk(response, 'services.catalog');

  const failures = [];
  let page = null;
  let parsedJson = false;
  try {
    page = response.json();
    parsedJson = true;
  } catch {
    failures.push('invalid_json');
  }
  if (response.status < 200 || response.status >= 300) {
    failures.push('non_2xx_status');
  }
  if (parsedJson) {
    if (!Array.isArray(page?.items)) {
      failures.push('items_not_array');
    } else if (page.items.length !== 100) {
      failures.push('item_count_not_100');
    }
    if (typeof page?.total !== 'number' || page.total < 500) {
      failures.push('total_below_500');
    }
    if (page?.take !== 100) failures.push('take_not_100');
    if (page?.hasMore !== true) failures.push('has_more_not_true');
    if (typeof page?.nextCursor !== 'string') failures.push('next_cursor_not_string');
    if (
      Array.isArray(page?.items) &&
      !page.items.every(
        (item) =>
          typeof item?.activeForm?.fieldCount === 'number' &&
          !Object.prototype.hasOwnProperty.call(item.activeForm, 'schema'),
      )
    ) {
      failures.push('active_form_projection_invalid');
    }
  }
  const validEnvelope = failures.length === 0;
  check(response, {
    'services.catalog returns a bounded page and summary projection': () => validEnvelope,
  });
  for (const reason of failures) {
    performanceMetrics.serviceCatalogContractFailureReasons.add(1, { reason });
  }
  performanceMetrics.serviceCatalogContractFailures.add(validEnvelope ? 0 : 1);
  recordResponse('services.catalog', response, config);
  sleep(config.behaviour.serviceCatalogIntervalSeconds);
}

/** 15%: hold a Socket.IO session and count inbound events. */
export function websocketClients(config, data) {
  const token = pickToken(data.tokens, __VU);
  const session = openSocketSession({
    config,
    token,
    ticketIds: config.behaviour.ticketIds,
  });

  sleep(holdSeconds(config));
  session.close();
}

function holdSeconds(config) {
  const [amount, unit] = parseDuration(config.load.duration);
  const seconds = unit === 'm' ? amount * 60 : amount;
  // Agents keep the socket open for most of the run instead of reconnecting.
  return Math.max(10, Math.round(seconds * (0.5 + Math.random() * 0.5)));
}

export function parseDuration(value) {
  const match = /^(\d+)([smh])$/.exec(String(value).trim());
  if (match === null) {
    return [30, 'm'];
  }
  return [Number(match[1]), match[2]];
}

export function thinkTime(config) {
  const { min, max } = config.load.thinkTimeSeconds;
  return min + Math.random() * (max - min);
}

function readTicketIds(response) {
  try {
    const body = response.json();
    const items = Array.isArray(body) ? body : body?.items;
    if (!Array.isArray(items)) {
      return [];
    }
    return items.flatMap((item) =>
      typeof item?.id === 'string' && item.id.length > 0 ? [item.id] : [],
    );
  } catch {
    return [];
  }
}
