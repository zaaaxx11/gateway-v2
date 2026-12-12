import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseProviders } from '../src/providers.js';
import { forwardJson } from '../src/proxy.js';

describe('T8 security', () => {
  test('T8 provider settings > rejects non-http, credentials, and private upstream URLs outside explicit test mode', () => {
    for (const url of ['ftp://example.test', 'file:///etc/passwd', 'http://user:secret@example.test', 'http://localhost:8080', 'http://127.0.0.1:8080', 'http://10.0.0.1', 'http://169.254.169.254']) assert.throws(() => parseProviders([{ name: 'p', base_url: url, models: [{ id: 'm' }] }]), /url|private|credential|scheme|unsafe/i, url);
  });
  test('T8 security > upstream error body and Authorization secret are not returned/logged', async () => {
    const out = await forwardJson({ url: 'http://127.0.0.1:1/v1/chat/completions', headers: { authorization: 'Bearer super-secret-provider-token' }, body: {} , timeoutMs: 20 });
    assert.equal(out.ok, false); assert.ok(!JSON.stringify(out).includes('super-secret-provider-token')); assert.ok(!JSON.stringify(out).includes('mock upstream failure'));
  });
});
