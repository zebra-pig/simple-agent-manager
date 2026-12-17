import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { requestLoggingMiddleware } from '../../../src/middleware/request-logging';

describe('requestLoggingMiddleware', () => {
  afterEach(() => vi.restoreAllMocks());
  it('does not emit a request event for the tail-worker ingest path', async () => {
    const info = vi.fn();
    const app = new Hono();
    app.use('*', requestLoggingMiddleware({ info }));
    app.post('/api/admin/observability/logs/ingest', (c) => c.json({ subscribers: 0 }));

    const response = await app.request('/api/admin/observability/logs/ingest', { method: 'POST' });

    expect(response.status).toBe(200);
    expect(info).not.toHaveBeenCalled();
  });

  it('preserves structured logging for sampled successful requests', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const info = vi.fn();
    const app = new Hono();
    app.use('*', requestLoggingMiddleware({ info }));
    app.get('/api/projects', (c) => c.json({ ok: true }, 201));

    await app.request('/api/projects');

    expect(info).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith(
      'http.request',
      expect.objectContaining({ method: 'GET', path: '/api/projects', status: 201 })
    );
  });

  it('skips routine successes outside the 1% sample', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.01);
    const info = vi.fn();
    const app = new Hono();
    app.use('*', requestLoggingMiddleware({ info }));
    app.post('/api/github/webhook', (c) => c.json({ ok: true }));
    expect((await app.request('/api/github/webhook', { method: 'POST' })).status).toBe(200);
    expect(info).not.toHaveBeenCalled();
  });

  it.each([400, 401, 429, 500, 503] as const)(
    'keeps status %i even outside the sample',
    async (status) => {
      vi.spyOn(Math, 'random').mockReturnValue(0.99);
      const info = vi.fn();
      const app = new Hono();
      app.use('*', requestLoggingMiddleware({ info }));
      app.post('/api/github/webhook', () => new Response(null, { status }));
      await app.request('/api/github/webhook', { method: 'POST' });
      expect(info).toHaveBeenCalledWith('http.request', expect.objectContaining({ status }));
    }
  );
});
