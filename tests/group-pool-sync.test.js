import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSafetyPolicyPoolIntoGroups } from '../src/group-pool-sync.js';

const GROUPS = {
  version: 1,
  groups: {
    Pro: { models: ['a', 'b'] },
    safetyPolicy: { models: ['hy4-flash', 'step-5-preview'] },
  },
};
const POOL = { version: 3, models: { 'hy4-flash': { enabled: true }, 'nemotron-x': { enabled: true }, 'off-model': { enabled: false } } };

test('merge: anggota group safetyPolicy = union(file + pool enabled)', () => {
  const out = mergeSafetyPolicyPoolIntoGroups(GROUPS, POOL);
  const m = out.groups.safetyPolicy.models;
  assert.deepEqual(m.sort(), ['hy4-flash', 'nemotron-x', 'step-5-preview']);
});

test('merge: pool disabled TIDAK masuk', () => {
  const out = mergeSafetyPolicyPoolIntoGroups(GROUPS, POOL);
  assert.ok(!out.groups.safetyPolicy.models.includes('off-model'));
});

test('merge: group safetyPolicy hilang -> dibuat dari pool', () => {
  const g = { version: 1, groups: { Pro: { models: ['a'] } } };
  const out = mergeSafetyPolicyPoolIntoGroups(g, POOL);
  assert.ok(out.groups.safetyPolicy);
  assert.deepEqual(out.groups.safetyPolicy.models.sort(), ['hy4-flash', 'nemotron-x']);
});

test('merge: pool kosong -> doc groups tidak berubah (identitas)', () => {
  const out = mergeSafetyPolicyPoolIntoGroups(GROUPS, { version: 1, models: {} });
  assert.equal(out, GROUPS);
});

test('merge: input tidak dimutasi', () => {
  mergeSafetyPolicyPoolIntoGroups(GROUPS, POOL);
  assert.deepEqual(GROUPS.groups.safetyPolicy.models, ['hy4-flash', 'step-5-preview']);
});