import type { INestApplication } from '@nestjs/common';
import { resolveHttpCorsOptions } from './resolve-http-cors-options';

export function configureApplicationCors(
  application: INestApplication,
  options: { readonly preflightContinue?: boolean } = {},
): void {
  application.enableCors(resolveHttpCorsOptions(options));
}
