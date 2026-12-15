import {
  HttpRouteLabelNormalizer,
  normalizeHttpMethodLabel,
  normalizeHttpRouteLabel,
  normalizeHttpStatusClass,
} from './http-route-label';
import { metricCardinalityBudget } from './metric-cardinality.contract';

describe('HTTP route labels', () => {
  it('uses the framework route template, never the request URL or mount values', () => {
    expect(
      normalizeHttpRouteLabel({
        route: { path: '/tickets/:ticketId/' },
        originalUrl: '/tickets/847231?email=person@example.test',
        baseUrl: '/tenants/customer-23819',
      }),
    ).toBe('/tickets/:ticketId');
  });

  it('canonicalizes repeated and trailing slashes', () => {
    const normalizer = new HttpRouteLabelNormalizer();
    expect(normalizer.normalize({ route: { path: '//reports///:reportId//' } })).toBe(
      '/reports/:reportId',
    );
  });

  it('uses one bounded fallback for unmatched, regular-expression and unsafe paths', () => {
    const normalizer = new HttpRouteLabelNormalizer();
    expect(normalizer.normalize({})).toBe(metricCardinalityBudget.unmatchedRouteLabel);
    expect(normalizer.normalize({ route: { path: /^\/tickets\/.+/u } })).toBe(
      metricCardinalityBudget.unmatchedRouteLabel,
    );
    expect(normalizer.normalize({ route: { path: '/tickets?token=secret' } })).toBe(
      metricCardinalityBudget.unmatchedRouteLabel,
    );
    expect(normalizer.normalize({ route: { path: `/tickets/${'x'.repeat(300)}` } })).toBe(
      metricCardinalityBudget.unmatchedRouteLabel,
    );
  });

  it('enforces the route-label limit including the reserved fallback', () => {
    const normalizer = new HttpRouteLabelNormalizer(3);
    expect(normalizer.normalize({ route: { path: '/one' } })).toBe('/one');
    expect(normalizer.normalize({ route: { path: '/two' } })).toBe('/two');
    expect(normalizer.normalize({ route: { path: '/three' } })).toBe(
      metricCardinalityBudget.unmatchedRouteLabel,
    );
    expect(normalizer.normalize({ route: { path: '/one' } })).toBe('/one');
    expect(normalizer.admittedTemplateCount).toBe(2);
  });

  it('normalizes untrusted methods and status codes to finite labels', () => {
    expect(normalizeHttpMethodLabel('get')).toBe('GET');
    expect(normalizeHttpMethodLabel('TRACE')).toBe('OTHER');
    expect(normalizeHttpMethodLabel(undefined)).toBe('OTHER');
    expect(normalizeHttpStatusClass(503)).toBe('5xx');
    expect(normalizeHttpStatusClass(200)).toBe('2xx');
    expect(normalizeHttpStatusClass(99)).toBe('other');
  });
});
