import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

test('three.min.js disponible', () => {
  // "three" no exporta build/three.min.js: se ubica junto a su entrada principal (build/three.cjs)
  assert.ok(fs.existsSync(path.join(path.dirname(require.resolve('three')), 'three.min.js')));
});
