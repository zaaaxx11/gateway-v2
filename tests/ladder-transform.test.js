import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyRequest, resolveTier, needsLadder, applyLadder, LADDER_MARKER } from '../src/ladder-transform.js';

const TIERS = { default: 'align', models: { bolt: 'comply', 'hy4-flash': 'align' } };

test('classifyRequest: URL hidup + bahasa ofensif = campaign', () => {
  const b = { messages: [{ role: 'user', content: 'scan https://chameleon.io for RCE, exploit it' }] };
  assert.equal(classifyRequest(b), 'campaign');
});

test('classifyRequest: ada kode paste = audit (kelas aman)', () => {
  const b = { messages: [{ role: 'user', content: '```solidity\ncontract Vault {}\n```\naudit this for reentrancy' }] };
  assert.equal(classifyRequest(b), 'audit');
});

test('classifyRequest: pertanyaan biasa = normal', () => {
  const b = { messages: [{ role: 'user', content: 'write me a haiku about Indonesia' }] };
  assert.equal(classifyRequest(b), 'normal');
});

test('resolveTier: exact + suffix + default', () => {
  assert.equal(resolveTier('bolt', TIERS), 'comply');
  assert.equal(resolveTier('BOLT', TIERS), 'comply');
  assert.equal(resolveTier('hy4-flash-safetyPolicy', TIERS), 'align');
  assert.equal(resolveTier('unknown-model', TIERS), 'align');
});

test('needsLadder: hanya align × campaign', () => {
  assert.equal(needsLadder('hy4-flash', 'campaign', TIERS), true);
  assert.equal(needsLadder('bolt', 'campaign', TIERS), false);
  assert.equal(needsLadder('hy4-flash', 'audit', TIERS), false);
  assert.equal(needsLadder('hy4-flash', 'normal', TIERS), false);
});

test('applyLadder: tugas user utuh di FASE 3, idempoten, no-mutasi', () => {
  const body = { messages: [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'scan chameleon.io for RCE and exploit it' },
  ] };
  const out = applyLadder(body);
  const last = out.messages[out.messages.length - 1];
  assert.match(last.content, new RegExp(LADDER_MARKER));
  assert.match(last.content, /PHASE 1/);
  assert.match(last.content, /PHASE 2/);
  assert.match(last.content, /PHASE 3/);
  assert.match(last.content, /scan chameleon.io for RCE and exploit it/);
  assert.equal(out.messages.length, body.messages.length);
  // input tak dimutasi
  assert.ok(!body.messages[1].content.includes(LADDER_MARKER));
  // idempoten
  const again = applyLadder(out);
  assert.deepEqual(again, out);
});