import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMiddlewareRequest, probeMiddleware, summarizeShape } from '../scripts/middleware-preflight.mjs';

const config = {
  MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid',
  MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret',
  MIDDLEWARE_PAGE_QUERY: '?limit=10'
};

test('only HTTPS read-only GET with server-side key', () => {
  const { url, options } = buildMiddlewareRequest(config);
  assert.equal(url, 'https://middleware.example.invalid/api/v1/transactions/lines?limit=10');
  assert.equal(options.method, 'GET');
  assert.equal(options.headers['ni-middleware-key'], config.MIDDLEWARE_API_KEY);
  assert.equal(options.redirect, 'error');
});

test('refuses to call API without bounded page query', () => {
  assert.throws(() => buildMiddlewareRequest({ ...config, MIDDLEWARE_PAGE_QUERY: '' }), /No request was sent/);
});

test('refuses insecure middleware URL', () => {
  assert.throws(() => buildMiddlewareRequest({ ...config, MIDDLEWARE_BASE_URL: 'http://example.org' }), /HTTPS/);
});

test('reports fields and row count without financial values', async () => {
  const result = await probeMiddleware(config, async (_url, options) => {
    assert.equal(options.method, 'GET');
    return new Response(JSON.stringify({ data: { lines: [{ amount: 9231, costCentre: 'A1' }] } }), {
      headers: { 'content-type': 'application/json' }
    });
  });
  assert.deepEqual(result, {
    httpStatus: 200,
    recordsInReturnedPage: 1,
    firstRecordFields: ['amount', 'costCentre'],
    topLevelFields: ['data']
  });
  assert.ok(!JSON.stringify(result).includes('9231'));
});

test('403 does not expose response body or key', async () => {
  await assert.rejects(
    probeMiddleware(config, async () => new Response('private backend details', { status: 403 })),
    error => error.message.includes('403') && !error.message.includes('private')
  );
});

test('recognizes a plain array response', () => {
  assert.equal(summarizeShape([{ invoiceId: 123 }]).recordsInReturnedPage, 1);
});

test('timeout is reported as a network issue without leaking internals', async () => {
  const timeout = new Error('internal secret hostname or token');
  timeout.name = 'TimeoutError';
  await assert.rejects(probeMiddleware(config, async () => { throw timeout; }),
    error => error.message.includes('NETWORK_TIMEOUT') && !error.message.includes('internal secret'));
});
