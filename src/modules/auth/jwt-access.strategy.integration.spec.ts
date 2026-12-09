import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import * as jwt from 'jsonwebtoken';

import { JwtAccessStrategy } from '@elwinernst/nest-auth';
import type { AuthContext } from '@elwinernst/nest-auth';

/**
 * billing-api verifies incoming access tokens through the shared
 * `JwtAccessStrategy` (passport-jwt). This suite exercises that strategy in
 * dual-mode (legacy HS256 `secret` + RS256 `jwksUrl`) exactly as billing wires
 * it via `NEST_AUTH_OPTIONS`, against a local JWKS fixture.
 *
 * Runner note (ruling R2): billing's `npm test` glob only covers
 * `src/modules/billing/*.spec.ts`, so this auth spec must be run directly:
 *   node --require ts-node/register/transpile-only --test \
 *     src/modules/auth/jwt-access.strategy.integration.spec.ts
 */

const SECRET = 'billing-dual-mode-secret';
const ISSUER = 'auth';
const AUDIENCE = 'zerotrust-api';

/** Public JWK (RSA) merged with JWKS metadata, as served by the fixture endpoint. */
type Jwk = crypto.JsonWebKey & { kid: string; use: string; alg: string };

type SigningKey = {
  kid: string;
  /** PKCS8 private key PEM — used to sign RS256 tokens with `jsonwebtoken`. */
  privatePem: string;
  jwk: Jwk;
  /** SPKI PEM of the public key — used to forge an HS256 alg-confusion token. */
  pem: string;
};

/** Builds an RS256 signing key with Node's `crypto` (no jose). */
function makeKey(kid: string): SigningKey {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const jwk: Jwk = {
    ...crypto.createPublicKey(pem).export({ format: 'jwk' }),
    kid,
    use: 'sig',
    alg: 'RS256',
  };
  return { kid, privatePem, jwk, pem };
}

function signRs(key: SigningKey): string {
  return jwt.sign(
    { sub: 'user-9', tenantId: 'tenant-9', roles: ['OWNER'], sessionId: 'session-9', type: 'access' },
    key.privatePem,
    { algorithm: 'RS256', keyid: key.kid, issuer: ISSUER, audience: AUDIENCE, expiresIn: '15m' },
  );
}

/** Legacy HS256 token signed with the real shared secret, no `kid`. */
function signHs(): string {
  return jwt.sign(
    { sub: 'user-1', tenantId: 'tenant-1', roles: ['OWNER'], sessionId: 's1', type: 'access' },
    SECRET,
    { algorithm: 'HS256', issuer: ISSUER, audience: AUDIENCE, expiresIn: '15m' },
  );
}

/**
 * Classic alg-confusion forgery: HS256 signed with the RSA PUBLIC key PEM as
 * the HMAC secret, stamped with a `kid` so dual-mode routes it to the RS256
 * branch. A correct verifier pins `['RS256']` there and rejects it.
 */
function forgeAlgConfusion(key: SigningKey): string {
  return jwt.sign(
    { sub: 'attacker', tenantId: 'tenant-x', roles: ['OWNER'], sessionId: 'sx', type: 'access' },
    key.pem,
    { algorithm: 'HS256', keyid: key.kid, issuer: ISSUER, audience: AUDIENCE, expiresIn: '15m' },
  );
}

async function startJwksServer(keys: Jwk[]): Promise<{ url: string; close: () => Promise<void> }> {
  const body = JSON.stringify({ keys });
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/.well-known/jwks.json`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Drives a `JwtAccessStrategy` through passport-jwt's full `authenticate`
 * pipeline and resolves with the outcome. passport reports via
 * `success`/`fail`/`error`; both `fail` and `error` mean the token was rejected.
 */
function runStrategy(
  strategy: JwtAccessStrategy,
  token: string,
): Promise<
  | { outcome: 'success'; user: AuthContext }
  | { outcome: 'fail'; info: unknown }
  | { outcome: 'error'; err: unknown }
> {
  return new Promise((resolve) => {
    const req = { headers: { authorization: `Bearer ${token}` } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = strategy as any;
    s.success = (user: AuthContext) => resolve({ outcome: 'success', user });
    s.fail = (info: unknown) => resolve({ outcome: 'fail', info });
    s.error = (err: unknown) => resolve({ outcome: 'error', err });
    s.authenticate(req, {});
  });
}

test('dual-mode strategy validates a valid RS256 token via JWKS', async () => {
  const k1 = makeKey('k1');
  const jwks = await startJwksServer([k1.jwk]);
  try {
    const strategy = new JwtAccessStrategy({
      issuer: ISSUER,
      audience: AUDIENCE,
      secret: SECRET,
      jwksUrl: jwks.url,
    });
    const result = await runStrategy(strategy, signRs(k1));
    assert.equal(result.outcome, 'success');
    if (result.outcome === 'success') {
      assert.equal(result.user.userId, 'user-9');
      assert.equal(result.user.tenantId, 'tenant-9');
      assert.deepEqual(result.user.roles, ['OWNER']);
    }
  } finally {
    await jwks.close();
  }
});

test('dual-mode strategy rejects an alg-confusion HS256-with-pubkey token', async () => {
  const k1 = makeKey('k1');
  const jwks = await startJwksServer([k1.jwk]);
  try {
    const strategy = new JwtAccessStrategy({
      issuer: ISSUER,
      audience: AUDIENCE,
      secret: SECRET,
      jwksUrl: jwks.url,
    });
    const result = await runStrategy(strategy, forgeAlgConfusion(k1));
    assert.notEqual(result.outcome, 'success');
  } finally {
    await jwks.close();
  }
});

test('dual-mode strategy still validates a legacy HS256 token', async () => {
  const k1 = makeKey('k1');
  const jwks = await startJwksServer([k1.jwk]);
  try {
    const strategy = new JwtAccessStrategy({
      issuer: ISSUER,
      audience: AUDIENCE,
      secret: SECRET,
      jwksUrl: jwks.url,
    });
    const result = await runStrategy(strategy, signHs());
    assert.equal(result.outcome, 'success');
    if (result.outcome === 'success') {
      assert.equal(result.user.userId, 'user-1');
      assert.equal(result.user.tenantId, 'tenant-1');
    }
  } finally {
    await jwks.close();
  }
});
