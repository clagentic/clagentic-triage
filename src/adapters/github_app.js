/**
 * GitHub App installation token minter.
 *
 * Produces short-lived installation tokens from a GitHub App ID + RS256 private
 * key without any third-party JWT library. Requires Node 20+ (built-in fetch and
 * crypto.subtle).
 *
 * get_installation_token() reuses one token per App installation until shortly
 * before GitHub's expires_at. The token is held in memory only and is never
 * logged or written.
 */

import { createSign } from 'node:crypto';

const GITHUB_API = 'https://api.github.com';

/** A cached token is replaced this long before GitHub's expires_at. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** @type {Map<string, { promise: Promise<string>, token: string|null, expiresAtMs: number }>} */
const _tokenCache = new Map();

/**
 * Encode a Buffer or Uint8Array as a URL-safe base64 string (no padding).
 *
 * @param {Buffer|Uint8Array} buf
 * @returns {string}
 */
function base64url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Build and sign a GitHub App JWT using RS256.
 *
 * Claims:
 *   iss — App ID (string)
 *   iat — now minus 60 s (clock-skew tolerance)
 *   exp — iat + 10 minutes
 *
 * @param {string|number} app_id
 * @param {string} private_key_pem - PKCS#8 or PKCS#1 RSA private key PEM
 * @returns {string} Signed JWT
 */
function _build_jwt(app_id, private_key_pem) {
  const header = base64url(Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));

  const now = Math.floor(Date.now() / 1000);
  const iat = now - 60; // 60 s clock-skew tolerance
  const exp = iat + 600; // 10 minutes

  const payload = base64url(
    Buffer.from(JSON.stringify({ iss: String(app_id), iat, exp })),
  );

  const signing_input = `${header}.${payload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signing_input);
  const sig = base64url(signer.sign(private_key_pem));

  return `${signing_input}.${sig}`;
}

/**
 * Mint a GitHub App installation token.
 *
 * @param {object} opts
 * @param {string|number} opts.app_id           - GitHub App numeric ID (as string or number)
 * @param {string}        opts.private_key_pem  - RS256 private key PEM string (PKCS#8 or PKCS#1)
 * @param {string|number} opts.installation_id  - Installation numeric ID (as string or number)
 * @returns {Promise<string>}                    - The installation token (valid ~1 hour)
 */
export async function mint_installation_token(opts) {
  const { token } = await _exchange(opts);
  return token;
}

/**
 * Return the installation token for an App installation, reusing the cached one
 * until 5 minutes before it expires. Parallel callers share one exchange; a
 * failed exchange is not cached, and neither is a response without expires_at.
 *
 * @param {Parameters<typeof mint_installation_token>[0]} opts
 * @returns {Promise<string>}
 */
export async function get_installation_token(opts) {
  const key = `${opts.app_id}:${opts.installation_id}`;
  const cached = _tokenCache.get(key);
  if (cached && Date.now() < cached.expiresAtMs - TOKEN_REFRESH_MARGIN_MS) {
    return cached.promise;
  }

  const entry = { promise: null, token: null, expiresAtMs: Number.POSITIVE_INFINITY };
  entry.promise = _exchange(opts).then(
    ({ token, expires_at }) => {
      entry.token = token;
      entry.expiresAtMs = Date.parse(expires_at ?? '') || 0;
      return token;
    },
    (err) => {
      if (_tokenCache.get(key) === entry) {
        _tokenCache.delete(key);
      }
      throw err;
    },
  );
  _tokenCache.set(key, entry);
  return entry.promise;
}

/**
 * Drop a cached token GitHub has refused, so the next call exchanges a new one.
 *
 * @param {string} token
 */
export function invalidate_installation_token(token) {
  for (const [key, entry] of _tokenCache) {
    if (entry.token === token) {
      _tokenCache.delete(key);
    }
  }
}

/** Empty the token cache. */
export function reset_installation_token_cache() {
  _tokenCache.clear();
}

async function _exchange({ app_id, private_key_pem, installation_id }) {
  let jwt;
  try {
    jwt = _build_jwt(app_id, private_key_pem);
  } catch (err) {
    throw new Error(`Failed to sign GitHub App JWT (check app_id and private key PEM): ${err.message}`);
  }

  const url = `${GITHUB_API}/app/installations/${installation_id}/access_tokens`;
  const res = await globalThis.fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'clagentic-triage',
    },
  });

  if (!res.ok) {
    let body = '';
    try {
      body = await res.text();
    } catch {
      // Ignore read errors — the status is the authoritative signal.
    }
    throw new Error(
      `GitHub App token exchange failed: HTTP ${res.status} — ${body}`,
    );
  }

  const data = await res.json();
  return { token: data.token, expires_at: data.expires_at };
}
