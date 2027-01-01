/**
 * Tests for src/adapters/github_app.js
 *
 * Covers:
 *   - JWT construction: 3-part dot-separated token, correct header
 *   - Error handling: non-200 response throws with status in message
 */

import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';

// Generate a throwaway RSA key pair once for all tests. PKCS#8 PEM is what
// Node's crypto module produces by default and what GitHub accepts.
const { privateKey: TEST_PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const TEST_PRIVATE_KEY_PEM = TEST_PRIVATE_KEY.export({ type: 'pkcs8', format: 'pem' });

const TEST_APP_ID = '999';
const TEST_INSTALLATION_ID = '12345';
const TEST_TOKEN = 'ghs_test_installation_token';

// ---------------------------------------------------------------------------
// fetch stub helpers
// ---------------------------------------------------------------------------

let _stubFetch;

function stub_fetch(handler) {
  _stubFetch = globalThis.fetch;
  globalThis.fetch = handler;
}

function restore_fetch() {
  if (_stubFetch !== undefined) {
    globalThis.fetch = _stubFetch;
    _stubFetch = undefined;
  }
}

// ---------------------------------------------------------------------------
// Import under test (after key is ready)
// ---------------------------------------------------------------------------

const { mint_installation_token, reset_installation_token_cache } = await import('../src/adapters/github_app.js');
const { get_item_labels } = await import('../src/adapters/github.js');

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('mint_installation_token', () => {
  after(restore_fetch);

  it('sends a 3-part JWT with RS256 header and returns the token', async () => {
    let capturedAuthHeader = null;

    stub_fetch(async (url, init) => {
      capturedAuthHeader = init?.headers?.Authorization ?? '';
      return {
        ok: true,
        status: 200,
        json: async () => ({ token: TEST_TOKEN }),
        text: async () => JSON.stringify({ token: TEST_TOKEN }),
      };
    });

    const result = await mint_installation_token({
      app_id: TEST_APP_ID,
      private_key_pem: TEST_PRIVATE_KEY_PEM,
      installation_id: TEST_INSTALLATION_ID,
    });

    assert.equal(result, TEST_TOKEN, 'should return the token from the response');

    // Authorization header must be "Bearer <jwt>"
    assert.ok(capturedAuthHeader.startsWith('Bearer '), 'Authorization must start with Bearer');

    const jwt = capturedAuthHeader.slice('Bearer '.length);
    const parts = jwt.split('.');
    assert.equal(parts.length, 3, 'JWT must have exactly 3 dot-separated parts');

    // Decode header (first part is base64url-encoded JSON)
    const headerJson = Buffer.from(parts[0], 'base64url').toString('utf8');
    const header = JSON.parse(headerJson);
    assert.equal(header.alg, 'RS256', 'JWT header alg must be RS256');
    assert.equal(header.typ, 'JWT', 'JWT header typ must be JWT');

    restore_fetch();
  });

  it('POSTs to the correct installations endpoint', async () => {
    let capturedUrl = null;

    stub_fetch(async (url, _init) => {
      capturedUrl = url;
      return {
        ok: true,
        status: 200,
        json: async () => ({ token: TEST_TOKEN }),
        text: async () => JSON.stringify({ token: TEST_TOKEN }),
      };
    });

    await mint_installation_token({
      app_id: TEST_APP_ID,
      private_key_pem: TEST_PRIVATE_KEY_PEM,
      installation_id: TEST_INSTALLATION_ID,
    });

    assert.ok(
      capturedUrl.includes(`/app/installations/${TEST_INSTALLATION_ID}/access_tokens`),
      `URL must include the installation ID; got: ${capturedUrl}`,
    );

    restore_fetch();
  });

  it('throws on non-200 response with status in message', async () => {
    stub_fetch(async (_url, _init) => ({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized',
    }));

    await assert.rejects(
      () =>
        mint_installation_token({
          app_id: TEST_APP_ID,
          private_key_pem: TEST_PRIVATE_KEY_PEM,
          installation_id: TEST_INSTALLATION_ID,
        }),
      (err) => {
        assert.ok(err instanceof Error, 'must throw an Error');
        assert.ok(
          err.message.includes('401'),
          `error message must include HTTP status; got: ${err.message}`,
        );
        return true;
      },
    );

    restore_fetch();
  });
});

describe('installation token reuse', () => {
  const config = {
    source: { github_app_id: TEST_APP_ID, github_app_installation_id: TEST_INSTALLATION_ID },
  };
  const event = { repo: 'owner/repo', number: 1 };
  const inMinutes = (n) => new Date(Date.now() + n * 60_000).toISOString();
  let exchanges;
  let apiStatus;
  let exchangeStatus;
  let lifetimeMinutes;
  let originalKey;

  beforeEach(() => {
    reset_installation_token_cache();
    originalKey ??= process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY;
    process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY = TEST_PRIVATE_KEY_PEM;
    exchanges = 0;
    apiStatus = 200;
    exchangeStatus = 201;
    lifetimeMinutes = 60;
    stub_fetch(async (url) => {
      if (url.includes('/access_tokens')) {
        exchanges += 1;
        return new Response(
          JSON.stringify({ token: `t${exchanges}`, expires_at: inMinutes(lifetimeMinutes) }),
          { status: exchangeStatus },
        );
      }
      return new Response('{"labels":[]}', { status: apiStatus });
    });
  });

  after(() => {
    restore_fetch();
    reset_installation_token_cache();
    if (originalKey === undefined) {
      delete process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY;
    } else {
      process.env.CLAGENTIC_TRIAGE_GITHUB_APP_PRIVATE_KEY = originalKey;
    }
  });

  const call = () => get_item_labels(config, event);

  it('AC8: one exchange serves many calls, parallel ones included', async () => {
    await Promise.all([call(), call(), call()]);
    await call();
    assert.equal(exchanges, 1);
  });

  it('AC8: exchanges anew within 5 minutes of expires_at', async () => {
    lifetimeMinutes = 4;
    await call();
    await call();
    assert.equal(exchanges, 2);
  });

  it('AC8: exchanges anew after a 401 answer', async () => {
    await call();
    apiStatus = 401;
    await assert.rejects(call);
    apiStatus = 200;
    await call();
    assert.equal(exchanges, 2);
  });

  it('does not cache a failed exchange', async () => {
    exchangeStatus = 403;
    await assert.rejects(call, /403/);
    exchangeStatus = 201;
    await call();
    assert.equal(exchanges, 2);
  });
});
