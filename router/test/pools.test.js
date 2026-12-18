import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePools, PoolsError, readPools } from '../src/registry/pools.js';
import { fakeStore, ROUTER_REGION, startRouter, worldFor } from './helpers.js';

const known = { regions: [ROUTER_REGION, 'ap-southeast-5'], services: ['tts-voxcpm'] };
const entry = (overrides = {}) => ({ region: ROUTER_REGION, asg: 'vox-mumbai-tts-voxcpm-g7e', service: 'tts-voxcpm', ...overrides });
const doc = (pools, version = 1) => JSON.stringify({ version, pools });

test('a valid pools parameter gives region, asg and service per entry', () => {
  const pools = parsePools(doc([entry({ extra: 1 }), entry({ region: 'ap-southeast-5' }), entry({ asg: 'a'.repeat(255) })]), known);
  assert.deepEqual(pools[0], entry());
  assert.equal(pools.length, 3);
});

test('each pools rule rejects its own violation', () => {
  const cases = [
    ['not JSON', 'nope', /not JSON/],
    ['version', doc([entry()], 2), /version must be 1/],
    ['no list', JSON.stringify({ version: 1 }), /must be a list/],
    ['entry not an object', doc(['x']), /must be an object/],
    ['region not a string', doc([entry({ region: 1 })]), /must be strings/],
    ['asg missing', doc([entry({ asg: undefined })]), /must be strings/],
    ['service not a string', doc([entry({ service: null })]), /must be strings/],
    ['empty asg name', doc([entry({ asg: '' })]), /1-255 characters/],
    ['asg name too long', doc([entry({ asg: 'a'.repeat(256) })]), /1-255 characters/],
    ['control character in asg name', doc([entry({ asg: 'vox\nasg' })]), /no control characters/],
    ['unknown region', doc([entry({ region: 'eu-west-1' })]), /eu-west-1 is not in regions.json/],
    ['unknown service', doc([entry({ service: 'other-svc' })]), /other-svc is not in services.json/],
    ['duplicate region + asg', doc([entry(), entry()]), /duplicate ap-south-1\/vox-mumbai-tts-voxcpm-g7e/],
  ];
  for (const [name, text, pattern] of cases) {
    assert.throws(() => parsePools(text, known), e => e instanceof PoolsError && pattern.test(e.message), name);
  }
  assert.doesNotThrow(() => parsePools(doc([entry(), entry({ region: 'ap-southeast-5' })]), known), 'same name in two regions is fine');
});

test('an empty pool list is valid: the router runs before any ASG is registered', () => {
  assert.deepEqual(parsePools(doc([]), known), []);
});

test('startup fails when pools.json is missing or invalid', async () => {
  const missing = worldFor();
  delete missing.params['pools.json'];
  await assert.rejects(readPools(fakeStore(missing), known), /NoSuchKey/);
  const unknownService = worldFor({ pools: { version: 1, pools: [entry({ service: 'other-svc' })] } });
  await assert.rejects(startRouter(unknownService), /other-svc is not in/);
  const read = worldFor();
  await readPools(fakeStore(read), known);
  assert.deepEqual(read.storeCalls[0], ['read', 'pools.json']);
});
