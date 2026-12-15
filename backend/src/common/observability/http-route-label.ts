import {
  metricCardinalityBudget,
  metricLabelValues,
  type HttpMetricMethod,
  type HttpMetricStatusClass,
} from './metric-cardinality.contract';

export type HttpRouteLabelRequest = {
  readonly originalUrl?: string;
  readonly url?: string;
  readonly route?: { readonly path?: unknown };
  /**
   * Deliberately not used: Express `baseUrl` can contain runtime mount values.
   * Nest registers controller routes with their complete route template.
   */
  readonly baseUrl?: string;
};

/**
 * Bounds the set of route labels admitted by this process. The fallback label
 * is reserved, so even a dynamically-registered route cannot exceed the
 * central budget.
 */
export class HttpRouteLabelNormalizer {
  private readonly admittedTemplates = new Set<string>();
  private readonly maximumTemplates: number;
  private readonly fallback: string;

  constructor(
    maximumLabels: number = metricCardinalityBudget.httpRouteLabels,
    fallback: string = metricCardinalityBudget.unmatchedRouteLabel,
  ) {
    if (!Number.isSafeInteger(maximumLabels) || maximumLabels < 2) {
      throw new Error('HTTP route-label budget must reserve a route and fallback label');
    }
    this.maximumTemplates = maximumLabels - 1;
    this.fallback = fallback;
  }

  normalize(request: HttpRouteLabelRequest): string {
    const routePath = request.route?.path;
    if (typeof routePath !== 'string') return this.fallback;
    const template = normalizeRouteTemplate(routePath);
    if (template === null) return this.fallback;
    if (this.admittedTemplates.has(template)) return template;
    if (this.admittedTemplates.size >= this.maximumTemplates) return this.fallback;
    this.admittedTemplates.add(template);
    return template;
  }

  /** The admitted route set never grows past the configured limit. */
  get admittedTemplateCount(): number {
    return this.admittedTemplates.size;
  }
}

const routeLabelNormalizer = new HttpRouteLabelNormalizer();

export function normalizeHttpRouteLabel(request: HttpRouteLabelRequest): string {
  return routeLabelNormalizer.normalize(request);
}

export function normalizeHttpMethodLabel(method: string | undefined): HttpMetricMethod {
  const candidate = method?.toUpperCase();
  if (candidate === undefined) return 'OTHER';
  return metricLabelValues.httpMethods.find(
    (allowed) => allowed !== 'OTHER' && allowed === candidate,
  ) ?? 'OTHER';
}

export function normalizeHttpStatusClass(statusCode: number | undefined): HttpMetricStatusClass {
  if (!Number.isInteger(statusCode) || statusCode === undefined || statusCode < 100 || statusCode > 599) {
    return 'other';
  }
  const candidate = `${Math.floor(statusCode / 100)}xx`;
  return metricLabelValues.httpStatusClasses.find((allowed) => allowed === candidate) ?? 'other';
}

function hasUnsafeRouteCharacters(routePath: string): boolean {
  return Array.from(routePath).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (
      character === '?' ||
      character === '#' ||
      codePoint === 0x5c ||
      codePoint <= 0x20 ||
      codePoint === 0x7f
    );
  });
}

function normalizeRouteTemplate(routePath: string): string | null {
  const raw = routePath.trim();
  if (
    raw.length === 0 ||
    raw.length > metricCardinalityBudget.maximumRouteTemplateLength ||
    hasUnsafeRouteCharacters(raw)
  ) {
    return null;
  }

  const collapsed = `/${raw.replace(/^\/+|\/+$/gu, '')}`.replace(/\/{2,}/gu, '/');
  const canonical = collapsed === '/' ? '/' : collapsed.replace(/\/+$/u, '');
  if (canonical.length > metricCardinalityBudget.maximumRouteTemplateLength) return null;
  return canonical;
}
