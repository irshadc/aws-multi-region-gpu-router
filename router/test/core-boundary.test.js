// The router core is model-agnostic: no file under src/ imports a test client or names a model.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const coreFiles = () => readdirSync(SRC, { recursive: true })
  .filter(f => f.endsWith('.js') && !f.startsWith(`clients${path.sep}`)).map(f => path.join(SRC, f));

test('router core never imports from clients/', () => {
  const offenders = coreFiles().filter(f => /from '[./]+\/?clients\//.test(readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('router core names no model, no speaker and no audio format', () => {
  const offenders = coreFiles().filter(f => /voxcpm|speaker|\bmp3\b|\btts\b/i.test(readFileSync(f, 'utf8')));
  assert.deepEqual(offenders.map(f => path.relative(SRC, f)), []);
});
