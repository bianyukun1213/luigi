import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { SiloExtension } from '../../src/extension/interface.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';

/** A minimal extension: the registry only ever reads `id` and `displayName`. */
function stubExtension(id: string): SiloExtension<never> {
  return {
    id,
    displayName: id,
    credentialFlow: { kind: 'pasteToken', label: 'Token' },
    capabilities: {
      canEnumerateReactions: false,
      canBackfillHistory: false,
      supportsSingleItemFetch: false,
    },
    pollBounds: { minMs: 1_000, maxMs: 2_000 },
    deriveIdentity: () => Promise.resolve({ accountId: id, displayName: id }),
    fetchItems: () => Promise.resolve({ items: [] }),
    fetchItem: () => Promise.resolve({ kind: 'deleted' }),
    classify: () => null,
    normalize: () => ({
      authorIdentity: id,
      body: '',
      publishedAt: new Date(0),
      links: [],
      isPublic: true,
    }),
    canonicalizeSiloUrl: () => null,
    classifyError: () => 'permanent',
  };
}

test('registering two extensions with the same id fails, keeping the first', () => {
  const registry = new ExtensionRegistry();
  const first = stubExtension('reference');
  registry.register(first);

  assert.throws(() => registry.register(stubExtension('reference')), /reference/);

  assert.equal(registry.get('reference'), first);
  assert.deepEqual(registry.ids(), ['reference']);
});

test('an unregistered id is absent rather than undefined-by-accident', () => {
  const registry = new ExtensionRegistry();
  assert.equal(registry.get('never-registered'), undefined);
  assert.deepEqual(registry.ids(), []);
});

test('a registration attempt of a different id after a clash still succeeds', () => {
  const registry = new ExtensionRegistry();
  registry.register(stubExtension('reference'));
  assert.throws(() => registry.register(stubExtension('reference')));
  registry.register(stubExtension('fake'));

  assert.deepEqual(registry.ids(), ['reference', 'fake']);
});
