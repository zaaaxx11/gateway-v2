/**
 * tests/identity.test.js — RED: JWT identity adapter (Supabase HS256).
 * Kontrak: resolveRegisteredIdentity(token) -> {external_subject, issuer, email} | {registered:false}
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { makeJwtIdentityResolver } from '../src/identity.js';

const SECRET = 'supabase-jwt-secret-test-1234567890';
const b64u = (buf) => Buffer.from(buf).toString('base64url');

function signJwt(claims, secret = SECRET) {
  const header = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64u(JSON.stringify(claims));
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

describe('T10 identity JWT resolver', () => {
  test('valid HS256 token -> verified identity with subject/email/issuer', () => {
    const resolve = makeJwtIdentityResolver({ secret: SECRET, audience: 'authenticated' });
    const now = Math.floor(Date.now() / 1000);
    const out = resolve(signJwt({ sub: 'uuid-1', email: 'a@b.c', role: 'authenticated', aud: 'authenticated', iss: 'https://test.supabase.co', exp: now + 3600 }));
    assert.equal(out.external_subject, 'uuid-1');
    assert.equal(out.email, 'a@b.c');
    assert.equal(out.issuer, 'https://test.supabase.co');
    assert.equal(out.registered, true);
    assert.equal(out.verified, true);
  });

  test('garbage / forged alg none / expired / wrong secret / wrong aud -> not verified', () => {
    const resolve = makeJwtIdentityResolver({ secret: SECRET, audience: 'authenticated' });
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: 'u', aud: 'authenticated', iss: 'i', exp: now + 3600 };
    const none = `${b64u(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64u(JSON.stringify(claims))}.`;
    assert.ok(!resolve('bukan-jwt')?.external_subject);
    assert.ok(!resolve(none)?.external_subject);
    assert.ok(!resolve(signJwt({ ...claims, exp: now - 10 }))?.external_subject);
    assert.ok(!resolve(signJwt(claims, 'wrong-secret-xxx'))?.external_subject);
    assert.ok(!resolve(signJwt({ ...claims, aud: 'anon' }))?.external_subject);
  });

  test('empty secret config -> resolver always rejects', () => {
    const resolve = makeJwtIdentityResolver({ secret: '', audience: 'authenticated' });
    assert.ok(!resolve(signJwt({ sub: 'u', aud: 'authenticated', iss: 'i', exp: Math.floor(Date.now() / 1000) + 60 }))?.external_subject);
  });
});
