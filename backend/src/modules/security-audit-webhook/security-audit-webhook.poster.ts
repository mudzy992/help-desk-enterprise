import * as http from 'node:http';
import * as https from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { securityAuditWebhookHeaders, securityAuditWebhookTimeoutMilliseconds } from './security-audit-webhook.constants';
import { signAuditWebhookBody } from './security-audit-webhook.batch';
import { auditWebhookKeyId } from './security-audit-webhook.key';
import {
  isValidAuditWebhookUrl,
  nodeAuditWebhookResolver,
  resolveAuditWebhookTarget,
  type AuditWebhookResolver,
  type AuditWebhookTargetPolicy,
} from './security-audit-webhook.target-policy';

/**
 * Syntax-only check (scheme and credentials), kept for callers that validate a
 * settings value without knowing the egress policy. The decision that a target
 * may be *sent* is `evaluateAuditWebhookUrl`/`resolveAuditWebhookTarget`.
 */
export { isValidAuditWebhookUrl };

export type AuditWebhookPostResult = { readonly ok: true } | { readonly ok: false; readonly code: string };

export type AuditWebhookPoster = (input: {
  readonly url: string;
  readonly secret: string;
  readonly body: string;
  readonly now: Date;
  readonly targetPolicy: AuditWebhookTargetPolicy;
}) => Promise<AuditWebhookPostResult>;

export type AuditWebhookRequestInput = {
  readonly url: URL;
  /** The validated address the socket is pinned to. */
  readonly address: string;
  readonly family: 4 | 6;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
};

export type AuditWebhookRequest = (
  input: AuditWebhookRequestInput,
) => Promise<{ readonly status: number }>;

export type AuditWebhookPosterDependencies = {
  readonly resolve?: AuditWebhookResolver;
  readonly request?: AuditWebhookRequest;
  readonly timeoutMs?: number;
};

/**
 * W3.21 (`BA-security-audit-webhook-03`): posts one signed batch to a target the
 * policy allowed.
 *
 * The address is validated **and pinned** before the request: the transport
 * connects to the exact address that passed the policy, so a DNS answer that
 * changes between validation and connect (rebinding) never reaches the socket.
 * Failures are reduced to a short code — the URL, the address, the secret and
 * the response body are never logged or stored.
 */
export function createAuditWebhookPoster(
  dependencies: AuditWebhookPosterDependencies = {},
): AuditWebhookPoster {
  const resolve = dependencies.resolve ?? nodeAuditWebhookResolver;
  const request = dependencies.request ?? nodeAuditWebhookRequest;
  const timeoutMs = dependencies.timeoutMs ?? securityAuditWebhookTimeoutMilliseconds;

  return async ({ url, secret, body, now, targetPolicy }) => {
    const target = await resolveAuditWebhookTarget({ url, policy: targetPolicy, resolve });
    if (!target.ok) return { ok: false, code: target.code };

    const timestampSeconds = Math.floor(now.getTime() / 1000);
    try {
      const response = await request({
        url: target.url,
        address: target.address,
        family: target.family,
        timeoutMs,
        headers: {
          'content-type': 'application/json',
          [securityAuditWebhookHeaders.timestamp]: String(timestampSeconds),
          [securityAuditWebhookHeaders.signature]: `sha256=${signAuditWebhookBody(secret, timestampSeconds, body)}`,
          // W3.45: the receiver picks the key by this id instead of guessing
          // which secret is current. A fingerprint, not the secret.
          [securityAuditWebhookHeaders.keyId]: auditWebhookKeyId(secret),
        },
        body,
      });
      if (response.status >= 300 && response.status < 400) {
        // A redirect would bounce the signed request to a host the policy never
        // saw, so it is a failure with its own code, not a followable answer.
        return { ok: false, code: 'REDIRECT_REFUSED' };
      }
      if (response.status >= 200 && response.status < 300) return { ok: true };
      return { ok: false, code: `HTTP_${response.status}` };
    } catch (error) {
      return {
        ok: false,
        code: error instanceof Error && error.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK',
      };
    }
  };
}

/**
 * The real transport. `lookup` is pinned to the validated address and `servername`
 * keeps the certificate check on the hostname, so TLS identity is still proven
 * against the name the operator configured.
 */
export function nodeAuditWebhookRequest(
  input: AuditWebhookRequestInput,
): Promise<{ readonly status: number }> {
  return new Promise((resolve, reject) => {
    const isSecure = input.url.protocol === 'https:';
    const transport: Pick<typeof http, 'request'> = isSecure ? https : http;
    const hostWithoutBrackets = input.url.hostname.replace(/^\[/u, '').replace(/\]$/u, '');
    const request: ClientRequest = transport.request(
      {
        protocol: input.url.protocol,
        hostname: hostWithoutBrackets,
        port: input.url.port === '' ? undefined : Number(input.url.port),
        path: `${input.url.pathname}${input.url.search}`,
        method: 'POST',
        headers: {
          ...input.headers,
          'content-length': Buffer.byteLength(input.body),
        },
        // Pin: the socket can never be re-resolved after validation.
        lookup: (_hostname, options, callback) => {
          // Node's net layer requests all lookup answers so it can select an
          // address family. Honor that callback contract while still returning
          // only the address that passed the egress policy (the pin).
          if (options.all) {
            (
              callback as unknown as (
                error: NodeJS.ErrnoException | null,
                addresses: { address: string; family: number }[],
              ) => void
            )(null, [{ address: input.address, family: input.family }]);
            return;
          }
          (
            callback as unknown as (
              error: NodeJS.ErrnoException | null,
              address: string,
              family: number,
            ) => void
          )(null, input.address, input.family);
        },
        ...(isSecure ? { servername: hostWithoutBrackets } : {}),
        agent: false,
        timeout: input.timeoutMs,
      },
      (response: IncomingMessage) => {
        response.resume();
        resolve({ status: response.statusCode ?? 0 });
      },
    );
    request.on('timeout', () => {
      const error = new Error('audit webhook request timed out');
      error.name = 'AbortError';
      request.destroy(error);
    });
    request.on('error', reject);
    request.end(input.body);
  });
}
