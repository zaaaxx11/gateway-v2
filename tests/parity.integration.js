/**
 * tests/parity.integration.js — smoke test for parity features.
 * Usage: node tests/parity.integration.js   (gateway must be running on :8090)
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:8090';
const KEY = (process.env.TESTKEY ?? readFileSync('/home/ubuntu/.hermes/cache/scratch/testkey.txt', 'utf8')).trim();
const API = (p, init = {}) => {
  const headers = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...(init.headers || {}) };
  return fetch(BASE + p, { ...init, headers });
};

let pass = 0, fail = 0;
let CUR = null;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`FAIL ${name}${extra ? ' :: ' + extra : ''}`); }
};

// ---- 1. CORS preflight
console.log('\n#1 CORS');
{
  const r = await fetch(BASE + '/v1/models', { method: 'OPTIONS', headers: { origin: 'https://client.example' } });
  ok('OPTIONS returns 204', r.status === 204, String(r.status));
  ok('allow-origin *', r.headers.get('access-control-allow-origin') === '*');
}

// ---- 2. GET /models/:id
console.log('\n#2 GET /models/{id}');
{
  const r = await API('/v1/models');
  const j = await r.json().catch(() => ({}));
  const known = (j.data ?? [])[0]?.id ?? null;
  if (!known) { console.log('  skip (kosong katalog)'); }
  else {
    CUR = known;
    const r2 = await API('/v1/models/' + encodeURIComponent(known));
    const m = await r2.json().catch(() => ({}));
    ok('status 200', r2.status === 200, String(r2.status));
    ok('has object/model + id', m.object === 'model' && m.id === known, JSON.stringify(m).slice(0, 100));
  }
}

// ---- 3. GET /credits
console.log('\n#3 GET /credits');
{
  const r = await API('/v1/credits');
  const c = await r.json().catch(() => ({}));
  ok('status 200 + remaining', r.status === 200 && typeof c.remaining === 'number', JSON.stringify(c).slice(0, 120));
}

// ---- 4. max_completion_tokens alias + usage + tool_calls
console.log('\n#4 POST /chat/completions');
let genId = null;
{
  const r = await API('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: knownModel(),
      messages: [{ role: 'user', content: 'Say OK only.' }],
      max_completion_tokens: 64,
    }),
  });
  const j = await r.json().catch(() => ({}));
  genId = r.headers.get('x-request-id');
  ok('status 200', r.status === 200, JSON.stringify(j).slice(0, 200));
  ok('usage present', j.usage && typeof j.usage.prompt_tokens === 'number');
  ok('provider exposed', typeof j.provider === 'string');
  ok('model echoed', j.model === knownModel());
  ok('id format', typeof j.id === 'string' && (j.id.startsWith('chatcmpl-') || j.id.length > 20), String(j.id));
  genId = r.headers.get("x-request-id") ?? genId;
}

// ---- 5. GET /generation?id
console.log('\n#5 GET /generation');
{
  if (!genId) console.log('  skip (tidak ada request id)');
  else {
    const r = await API('/v1/generation?id=' + encodeURIComponent(genId));
    const g = await r.json().catch(() => ({}));
    ok('status 200', r.status === 200, JSON.stringify(g).slice(0, 120));
    ok('tokens present', typeof g.tokens_total === 'number' || typeof g.tokens_prompt === 'number');
  }
}

// ---- 6. streaming parity
console.log('\n#6 streaming');
{
  const r = await API('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: knownModel(), messages: [{ role: 'user', content: 'Count: 1 2 3' }], stream: true }),
  });
  ok('status 200', r.status === 200, String(r.status));
  const txt = await r.text();
  ok('has [DONE]', txt.trimEnd().endsWith('[DONE]'));
  const frames = txt.split('\n\n').filter((f) => f.trim().startsWith('data:') && !f.includes('[DONE]'));
  ok('>=1 data frame', frames.length >= 1, String(frames.length));
  const hasUsage = frames.some((f) => { try { return JSON.parse(f.slice(5).trim()).usage; } catch { return false; } });
  ok('usage frame present', hasUsage);
  const last = frames.map((f) => JSON.parse(f.slice(5).trim())).pop() ?? {};
  ok('usage total tokens', last.usage && typeof last.usage.prompt_tokens === 'number');
}

// ---- 7. tool_calls (non-stream)
console.log('\n#7 tool_calls');
{
  const r = await API('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: knownModel(),
      messages: [{ role: 'user', content: 'What is the weather in Jakarta? Use the weather tool.' }],
      tools: [{ type: 'function', function: { name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }],
      tool_choice: 'auto',
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (j.error || (j.choices?.[0]?.message?.tool_calls?.length ?? 0) === 0) {
    console.log('  skip (model tidak panggil tool / error: ' + (j.error?.message ?? 'no tool call') + ')');
  } else {
    const tc = j.choices[0].message.tool_calls[0];
    ok('tool_call present', tc && tc.type === 'function');
    ok('arguments JSON string', typeof tc.function.arguments === 'string');
    ok('function name', tc.function.name === 'get_weather');
    ok('finish_reason tool_calls', j.choices[0].finish_reason === 'tool_calls', String(j.choices[0].finish_reason));
  }
}

// ---- 8. invalid response_format degrades (no 400)
console.log('\n#8 response_format graceful');
{
  const r = await API('/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: knownModel(), messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_schema' } }),
  });
  const j = await r.json().catch(() => ({}));
  ok('not 400 on malformed schema', r.status !== 400, String(r.status));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

function knownModel() {
  if (CUR) return CUR;
  throw new Error('set CUR first');
}