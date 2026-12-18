import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ConfigStore, ConfigStoreError, parseS3Uri } from '../src/registry/config-store.js';

test('parseS3Uri splits bucket and prefix', () => {
  assert.deepEqual(parseS3Uri('s3://my-bucket/config'), { bucket: 'my-bucket', prefix: 'config' });
  assert.deepEqual(parseS3Uri('s3://my-bucket/a/b/'), { bucket: 'my-bucket', prefix: 'a/b' });
  assert.deepEqual(parseS3Uri('s3://my-bucket'), { bucket: 'my-bucket', prefix: '' });
  for (const bad of ['', 'my-bucket/config', 'https://x/y', 's3://UPPER/x']) assert.throws(() => parseS3Uri(bad), ConfigStoreError, bad);
});

test('read uses get-object into a temp file; write uses put-object with If-Match', async () => {
  const objects = { 'config/pools.json': '{"version":1,"pools":[]}' };
  const calls = [];
  const aws = async (region, svc, command, ...args) => {
    calls.push([region, svc, command, ...args]);
    const arg = name => args[args.indexOf(name) + 1];
    if (command === 'get-object') {
      await writeFile(args.at(-1), objects[arg('--key')]);
      return { ETag: '"e1"' };
    }
    if (command === 'put-object') {
      objects[arg('--key')] = await readFile(arg('--body'), 'utf8');
      return { ETag: '"e2"' };
    }
    throw new Error(`unexpected ${command}`);
  };
  const store = new ConfigStore({ aws, region: 'us-east-1', uri: 's3://artifacts/config' });
  assert.deepEqual(await store.read('pools.json'), { text: '{"version":1,"pools":[]}', etag: '"e1"' });
  assert.deepEqual(calls[0].slice(0, 7), ['us-east-1', 's3api', 'get-object', '--bucket', 'artifacts', '--key', 'config/pools.json']);
  assert.equal(await store.write('services.json', '{"a":1}', '"e1"'), '"e2"');
  const put = calls[1];
  assert.equal(put[put.indexOf('--if-match') + 1], '"e1"');
  assert.equal(put[put.indexOf('--key') + 1], 'config/services.json');
  assert.equal(objects['config/services.json'], '{"a":1}');
  await assert.rejects(store.write('services.json', '{}', null), /needs the ETag/);
});
