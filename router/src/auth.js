// Cognito sign-in: verifies Cognito ID tokens (RS256, JWKS) and reads them from the session cookie.
import { createPublicKey, verify } from 'node:crypto';
import * as config from './config.js';

export class AuthError extends Error {}

const b64url = part => Buffer.from(part, 'base64url');

function decodePart(part, what) {
  try {
    return JSON.parse(b64url(part).toString('utf8'));
  } catch {
    throw new AuthError(`token ${what} is not valid JSON`);
  }
}

export function readCookie(header, name) {
  for (const pair of String(header ?? '').split(';')) {
    const index = pair.indexOf('=');
    if (index > 0 && pair.slice(0, index).trim() === name) return pair.slice(index + 1).trim();
  }
  return null;
}

export function bearerToken(req) {
  const match = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''));
  return match ? match[1] : null;
}

export class CognitoAuth {
  constructor({ region, userPoolId, clientId, fetchFn = fetch, now = () => Date.now() }) {
    this.region = region;
    this.userPoolId = userPoolId;
    this.clientId = clientId;
    this.issuer = `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
    this.fetchFn = fetchFn;
    this.now = now;
    this.keys = new Map();
    this.lastJwksFetch = 0;
  }

  // Public values the browser needs to sign in against the same user pool.
  publicConfig() {
    return { region: this.region, user_pool_id: this.userPoolId, client_id: this.clientId };
  }

  async loadKeys() {
    this.lastJwksFetch = this.now();
    const response = await this.fetchFn(`${this.issuer}/.well-known/jwks.json`, {
      signal: AbortSignal.timeout(config.JWKS_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Cognito JWKS fetch failed: HTTP ${response.status}`);
    const { keys } = await response.json();
    this.keys = new Map(keys.map(jwk => [jwk.kid, createPublicKey({ key: jwk, format: 'jwk' })]));
  }

  // An unknown kid means Cognito rotated keys: refetch, at most once per JWKS_REFRESH_MIN_MS.
  async keyFor(kid) {
    if (!this.keys.has(kid) && this.now() - this.lastJwksFetch > config.JWKS_REFRESH_MIN_MS) await this.loadKeys();
    const key = this.keys.get(kid);
    if (!key) throw new AuthError('token signed with an unknown key');
    return key;
  }

  // Returns the token's claims, or throws AuthError.
  async verify(token) {
    const parts = String(token ?? '').split('.');
    if (parts.length !== 3) throw new AuthError('malformed token');
    const header = decodePart(parts[0], 'header');
    if (header.alg !== 'RS256') throw new AuthError('unexpected token algorithm');
    const key = await this.keyFor(header.kid);
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    if (!verify('RSA-SHA256', signed, key, b64url(parts[2]))) throw new AuthError('bad token signature');
    const claims = decodePart(parts[1], 'payload');
    const nowS = this.now() / 1000;
    if (claims.iss !== this.issuer) throw new AuthError('token from another issuer');
    if (claims.token_use !== 'id' || claims.aud !== this.clientId) throw new AuthError('not an ID token for this app');
    if (!(claims.exp > nowS)) throw new AuthError('token expired');
    return claims;
  }

  // Claims for the request's session cookie or bearer token, or null when it carries no valid token.
  async authenticate(req) {
    const token = readCookie(req.headers.cookie, config.SESSION_COOKIE) ?? bearerToken(req);
    if (!token) return null;
    try {
      return await this.verify(token);
    } catch (error) {
      if (error instanceof AuthError) return null;
      throw error;
    }
  }
}
