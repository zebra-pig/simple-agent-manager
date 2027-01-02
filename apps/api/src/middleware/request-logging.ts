import type { MiddlewareHandler } from 'hono';

import type { Env } from '../env';
import { log, type Logger } from '../lib/logger';
import { redactRequestPath } from '../lib/redact-request-path';

export const REQUEST_LOG_EXCLUDED_PATHS = new Set([
  '/health',
  '/api/admin/observability/logs/ingest',
]);

/**
 * Sample successful HTTP request summaries at 1%; retain all rejected/failed requests.
 * The tail ingest path is excluded
 * because logging it feeds the tail Worker back into the same endpoint. The logged path
 * goes through `redactRequestPath`, so a token carried in the path never reaches the log.
 */
export function requestLoggingMiddleware(
  logger: Pick<Logger, 'info'> = log
): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const start = Date.now();
    await next();

    const path = new URL(c.req.url).pathname;
    if (REQUEST_LOG_EXCLUDED_PATHS.has(path)) return;
    // Cloudflare head sampling also drops errors. Sample only this redundant
    // success summary instead; application errors/warnings remain unsampled.
    if (c.res.status < 400 && Math.random() >= 0.01) return;

    logger.info('http.request', {
      method: c.req.method,
      // Some paths carry a credential as a segment (the model proxy's workspace token).
      path: redactRequestPath(path),
      status: c.res.status,
      durationMs: Date.now() - start,
    });
  };
}
