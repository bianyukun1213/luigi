import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Pipeline } from '../../src/core/pipeline.ts';
import { ExtensionRegistry } from '../../src/extension/registry.ts';
import { createExtensionRegistry } from '../../src/extensions/index.ts';
import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { InMemoryRepository } from '../support/doubles/in-memory-repository.ts';
import { fakeExtension } from '../support/doubles/fake-extension.ts';
import {
  CollectingLogger,
  FakeClock,
  ScriptedTransport,
  settle,
} from '../support/doubles/test-doubles.ts';
import {
  BASE_URL,
  countingIds,
  item,
  link,
  testCredentialCipher,
} from '../support/harness/harness.ts';

/**
 * Ticket 89: source pages of a disabled extension keep their stored snapshot
 * served, while no single-item or background source-page refresh is started
 * because the extension is absent from the startup registry.
 */

test('a stored source page of a disabled extension stays served without starting a background refresh', async () => {
  const clock = new FakeClock('2026-01-01T00:00:00.000Z');
  const repo = new InMemoryRepository({ clock, newId: countingIds('rec') });
  const extension = fakeExtension({
    id: 'fake',
    items: [
      item({
        id: 'mention-1',
        classified: 'mention-of',
        author: '@bob@fake.example',
        nativeId: 'bob-native',
        body: 'Stored body.',
        links: [link('https://own.example/post/1')],
      }),
    ],
  });
  const enabled = new ExtensionRegistry();
  enabled.register(extension);
  const shared = {
    repo,
    transport: new ScriptedTransport(),
    baseUrl: BASE_URL,
    ownSites: ['own.example'],
    clock,
    logger: new CollectingLogger(),
    mintOpaqueId: countingIds('opaque'),
    credentialCipher: testCredentialCipher(),
    sourcePageRenderer: renderSourcePageHtml,
  } as const;
  const pipeline = new Pipeline({ ...shared, registry: enabled });
  const account = await pipeline.connectAccount({
    extensionId: 'fake',
    credential: 'a-credential',
  });
  const poll = await pipeline.recordPoll(account.id);
  assert.equal(poll.created, 1);
  const page = poll.sourcePagesMinted[0];
  assert.ok(page !== undefined);

  const fetchItemCalls = (): number =>
    extension.log.calls.filter((call) => call.method === 'fetchItem').length;
  assert.equal(fetchItemCalls(), 0);

  // The same stored data is now served by a process whose startup registry
  // comes from configuration that disables every built-in extension.
  const disabled = createExtensionRegistry({
    mastodon: { enabled: false },
    telegram: { enabled: false },
  });
  assert.deepEqual(disabled.ids(), []);
  const restarted = new Pipeline({ ...shared, registry: disabled });
  const rendered = await restarted.renderSourcePage(page.opaqueId);
  assert.ok(rendered !== undefined);
  assert.ok(rendered.html.includes('Stored body.'));
  assert.ok(rendered.html.includes('https://own.example/post/1'));
  await settle();

  assert.equal(fetchItemCalls(), 0, 'a disabled extension is never asked for a single-item refresh');
  assert.equal(
    shared.transport.requests.length,
    1,
    'serving the stored page enqueues no delivery or other extension-backed work',
  );
});
