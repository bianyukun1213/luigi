import { test } from 'node:test';
import assert from 'node:assert/strict';

import { moduleImportSpecifiers } from './module-import-specifiers.ts';

test('module import specifiers include static imports, re-exports, side-effect imports and dynamic imports', () => {
  const source = [
    "import { a, b } from './named.js';",
    "import value from './default.js';",
    "import './side-effect.js';",
    "export { a } from './re-export.js';",
    "export * from './star-export.js';",
    "const later = await import('./dynamic.js');",
    "const text = 'from ./not-an-import.js';",
  ].join('\n');
  assert.deepEqual(moduleImportSpecifiers(source), [
    './named.js',
    './default.js',
    './side-effect.js',
    './re-export.js',
    './star-export.js',
    './dynamic.js',
  ]);
});
