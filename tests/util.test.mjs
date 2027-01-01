import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { atomicWrite } from '../src/util.mjs';

test('atomic writes preserve immutable evidence and safely replace mutable derivatives', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tidetrace-atomic-write-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'evidence.bin');
  const first = Buffer.from('immutable original');
  const second = Buffer.from('different bytes');

  atomicWrite(target, first, { replaceExisting: false });
  atomicWrite(target, first, { replaceExisting: false });
  assert.deepEqual(fs.readFileSync(target), first);
  assert.throws(
    () => atomicWrite(target, second, { replaceExisting: false }),
    /Refusing to replace existing file with different content/
  );
  assert.deepEqual(fs.readFileSync(target), first);

  atomicWrite(target, second);
  assert.deepEqual(fs.readFileSync(target), second);
  assert.deepEqual(
    fs.readdirSync(directory).filter((name) => name !== path.basename(target)),
    [],
    'temporary and backup files must not remain after a successful write'
  );
});
