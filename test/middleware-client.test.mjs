import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TIMEOUT_MS, LINES_PATH, buildGetRequest, middlewareGet, readMiddlewareConfig } from '../lib/middleware-client.mjs';

// Synthetic only: no test in this repository calls the real middleware.
const env = {
  MIDDLEWARE_BASE_URL: 'https://middleware.example.invalid',
  MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret'
};

test('default timeout is 60 s, not the former 15 s', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 60_000);
  assert.equal(readMiddlewareConfig(env).timeoutMs, 60_000);
  assert.equal(readMiddlewareConfig({ ...env, MIDDLEWARE_TIMEOUT_MS: '90000' }).timeoutMs, 90_000);
});

test('rejects unusable timeout values before any request', () => {
  for (const value of ['abc', '500', '999999', '1.5']) {
    assert.throws(() => readMiddlewareConfig({ ...env, MIDDLEWARE_TIMEOUT_MS: value }), /MIDDLEWARE_TIMEOUT_MS/);
  }
});

test('every GET carries the ni-middleware-key header and Accept: application/json', () => {
  const config = readMiddlewareConfig(env);
  for (const params of [{ limit: 10 }, { limit: 10, recordType: 'vendorbill' }]) {
    const { url, options } = buildGetRequest(config, LINES_PATH, params);
    assert.equal(options.method, 'GET');
    assert.equal(options.headers['ni-middleware-key'], env.MIDDLEWARE_API_KEY);
    assert.equal(options.headers.Accept, 'application/json');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.ok(url.startsWith('https://middleware.example.invalid/api/v1/transactions/lines?limit=10'));
  }
});

test('trims whitespace and a trailing newline from secrets', () => {
  const config = readMiddlewareConfig({
    MIDDLEWARE_BASE_URL: ' https://middleware.example.invalid/ \n',
    MIDDLEWARE_API_KEY: 'test-placeholder-not-a-secret\n'
  });
  assert.equal(buildGetRequest(config, LINES_PATH).options.headers['ni-middleware-key'], 'test-placeholder-not-a-secret');
});

test('refuses a key with an embedded line break, without echoing it', () => {
  assert.throws(() => readMiddlewareConfig({ ...env, MIDDLEWARE_API_KEY: 'abc\ndef' }),
    error => /control characters/.test(error.message) && !error.message.includes('abc'));
});

test('a path inside MIDDLEWARE_BASE_URL does not change the endpoint', () => {
  for (const base of ['https://middleware.example.invalid', 'https://middleware.example.invalid/', 'https://middleware.example.invalid/api/v1']) {
    const config = readMiddlewareConfig({ ...env, MIDDLEWARE_BASE_URL: base });
    assert.equal(buildGetRequest(config, LINES_PATH, { limit: 10 }).url,
      'https://middleware.example.invalid/api/v1/transactions/lines?limit=10');
  }
});

test('refuses insecure, malformed or credentialed middleware URLs', () => {
  for (const base of ['http://middleware.example.invalid', 'not a url', 'https://user:pass@middleware.example.invalid']) {
    assert.throws(() => readMiddlewareConfig({ ...env, MIDDLEWARE_BASE_URL: base }), /No request was sent/);
  }
});

test('a slow endpoint is reported as NETWORK_TIMEOUT with elapsed time and no internals', async () => {
  const config = readMiddlewareConfig({ ...env, MIDDLEWARE_TIMEOUT_MS: '1000' });
  // AbortSignal.timeout() does not hold the event loop open (a real socket would), so keep it alive here.
  const neverAnswers = (_url, options) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => reject(new Error('signal never fired')), 5_000);
    options.signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(options.signal.reason); });
  });
  await assert.rejects(middlewareGet(config, LINES_PATH, { limit: 10 }, neverAnswers), error =>
    error.code === 'NETWORK_TIMEOUT' && error.elapsedMs >= 900 && /within 1 s/.test(error.message) &&
    !error.message.includes('example.invalid') && !error.message.includes(env.MIDDLEWARE_API_KEY));
});

test('connection failures are classified separately from timeouts', async () => {
  const config = readMiddlewareConfig(env);
  const cases = [['UND_ERR_CONNECT_TIMEOUT', 'NETWORK_CONNECT'], ['ENOTFOUND', 'NETWORK_DNS'], ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'NETWORK_TLS'], ['EOTHER', 'NETWORK_FAILURE']];
  for (const [causeCode, expected] of cases) {
    const failing = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('10.0.0.5 internal'), { code: causeCode }) }); };
    await assert.rejects(middlewareGet(config, LINES_PATH, {}, failing),
      error => error.code === expected && !error.message.includes('10.0.0.5'));
  }
});

test('401/403 are reported as key problems without the response body', async () => {
  const config = readMiddlewareConfig(env);
  await assert.rejects(middlewareGet(config, LINES_PATH, {}, async () => new Response('private backend details', { status: 403 })),
    error => error.code === 'HTTP_403' && /transaction:read/.test(error.message) && !error.message.includes('private'));
});

test('returns parsed JSON with timings', async () => {
  const config = readMiddlewareConfig(env);
  const result = await middlewareGet(config, LINES_PATH, { limit: 1 }, async () => Response.json({ data: [], meta: { total: 0 } }));
  assert.equal(result.httpStatus, 200);
  assert.deepEqual(result.payload, { data: [], meta: { total: 0 } });
  assert.ok(Number.isInteger(result.headersMs) && Number.isInteger(result.totalMs));
});

test('only /api/ routes can be requested', () => {
  assert.throws(() => buildGetRequest(readMiddlewareConfig(env), '/admin'), /Only \/api\//);
});
