import { resolveCorsOrigin } from './resolve-cors-origin';

export function resolveHttpCorsOptions(
  options: { readonly preflightContinue?: boolean } = {},
): {
  readonly origin: string | string[] | false;
  readonly credentials: true;
  readonly methods: readonly string[];
  readonly allowedHeaders: readonly string[];
  readonly exposedHeaders: readonly string[];
  readonly preflightContinue: boolean;
  readonly optionsSuccessStatus: 204;
} {
  return {
    origin: resolveCorsOrigin(),
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Accept', 'Authorization', 'Content-Type', 'If-Match', 'X-Install-Token'],
    // Cross-origin deployments need these response metadata headers exposed to
    // browser code (download names and paginated user totals).
    exposedHeaders: ['Content-Disposition', 'X-Total-Count'],
    preflightContinue: options.preflightContinue ?? false,
    optionsSuccessStatus: 204,
  };
}
