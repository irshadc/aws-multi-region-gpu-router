import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { CognitoAuth, readCookie } from '../src/auth.js';
import { startRouter, worldFor } from './helpers.js';

const POOL = 'ap-south-1_TESTPOOL';
const CLIENT = 'testclient';
const ISSUER = `https://cognito-idp.ap-south-1.amazonaws.com/${POOL}`;
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };

const enc = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function idToken(overrides = {}, key = privateKey) {
  const claims = { iss: ISSUER, aud: CLIENT, token_use: 'id', email: 'a@b.c', exp: Math.floor(Date.now() / 1000) + 600, ...overrides };
  const head = `${enc({ alg: 'RS256', kid: 'k1' })}.${enc(claims)}`;
  return `${head}.${sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
}

function cognito() {
  const fetchFn = async url => {
    assert.equal(url, `${ISSUER}/.well-known/jwks.json`);
    return new Response(JSON.stringify({ keys: [JWK] }), { status: 200 });
  };
  return new CognitoAuth({ region: 'ap-south-1', userPoolId: POOL, clientId: CLIENT, fetchFn });
}

test('verify accepts a valid ID token and rejects tampered, expired and foreign ones', async () => {
  const auth = cognito();
  await auth.loadKeys();
  assert.equal((await auth.verify(idToken())).email, 'a@b.c');
  const { privateKey: other } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await assert.rejects(auth.verify(idToken({}, other)), /signature/);
  await assert.rejects(auth.verify(idToken({ exp: 1 })), /expired/);
  await assert.rejects(auth.verify(idToken({ aud: 'other' })), /ID token/);
  await assert.rejects(auth.verify(idToken({ token_use: 'access' })), /ID token/);
  await assert.rejects(auth.verify(idToken({ iss: 'https://evil' })), /issuer/);
  await assert.rejects(auth.verify('a.b'), /malformed/);
});

test('readCookie finds one cookie among several', () => {
  assert.equal(readCookie('a=1; router_session=xyz; b=2', 'router_session'), 'xyz');
  assert.equal(readCookie(undefined, 'router_session'), null);
});

test('API needs sign-in; the session cookie from POST /v1/session unlocks it', async () => {
  const auth = cognito();
  await auth.loadKeys();
  const router = await startRouter(worldFor(), { auth });
  try {
    assert.equal((await fetch(`${router.base}/healthz`)).status, 200);
    assert.equal((await fetch(`${router.base}/v1/auth/config`)).status, 200);
    assert.equal((await fetch(`${router.base}/v1/fleet`)).status, 401);
    const post = token => fetch(`${router.base}/v1/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id_token: token }),
    });
    assert.equal((await post(idToken({ exp: 1 }))).status, 401);
    const session = await post(idToken());
    assert.equal(session.status, 200);
    const cookie = session.headers.get('set-cookie');
    assert.match(cookie, /^router_session=.+; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Strict$/);
    const regions = await fetch(`${router.base}/v1/fleet`, { headers: { cookie: cookie.split(';')[0] } });
    assert.equal(regions.status, 200);
    const out = await fetch(`${router.base}/v1/session`, { method: 'DELETE' });
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  } finally {
    await router.stop();
  }
});
