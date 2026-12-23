import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseConfiguration } from '../config/configuration.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../extensions/command-message-fixtures.ts';
import { startConnectProxy } from '../fixtures/connect-proxy.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import { adminEnvironment, testCredentialCipher } from '../fixtures/harness.ts';
import { always, startServer, withDeadline } from '../fixtures/local-server.ts';
import { ScriptedTransport } from '../fixtures/test-doubles.ts';
import { startService } from './service.ts';
import type { ConfiguredService } from './service.ts';
import { removeScratchDirectory } from '../fixtures/scratch-directory.ts';

/**
 * The process seam for the outbound proxy: a poll's extension HTTP call leaves
 * through the configured sidecar, while the rest of the service keeps its
 * direct guarded client.
 */

const ADMIN_TOKEN = 'management-secret';

test('a configured outbound proxy carries extension HTTP calls', async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), 'luigi-proxy-service-'));
  const dataDirectory = join(directory, 'data');
  const target = await startServer(t, always(200, '{"id":"proxy-survivor"}'));
  const targetPort = Number(new URL(target.origin).port);
  const authority = `silo.example.test:${targetPort}`;
  const proxy = await startConnectProxy({
    route: (asked) => (asked === authority ? { host: '127.0.0.1', port: targetPort } : undefined),
  });

  let service: ConfiguredService | undefined;
  t.after(async () => {
    await service?.stop();
    await proxy.close();
    await removeScratchDirectory(directory);
  });

  let fetched = '';
  const base = fakeExtension({ id: 'fake' });
  const extension = {
    ...base,
    async deriveIdentity(
      ctx: Parameters<typeof base.deriveIdentity>[0],
      credential: Parameters<typeof base.deriveIdentity>[1],
    ) {
      const response = await ctx.fetch(`http://${authority}/me`);
      fetched = await response.text();
      return base.deriveIdentity(ctx, credential);
    },
  };
  const registry = new ExtensionRegistry();
  registry.register(extension);

  const config = parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: dataDirectory,
      listen: '127.0.0.1:0',
      outboundProxy: proxy.url,
      extensions: REQUIRED_EXTENSIONS,
    }),
    { env: adminEnvironment(ADMIN_TOKEN) },
  );
  service = await startService({
    config,
    credentialCipher: testCredentialCipher(),
    registry,
    transport: new ScriptedTransport(),
    deliveryIntervalMs: 1_000,
    discoveryIntervalMs: 3_600_000,
    idleSleepMs: 1_000,
  });

  await withDeadline(
    service.pipeline.connectAccount({ extensionId: 'fake', credential: 'a-credential' }),
  );

  assert.equal(fetched, '{"id":"proxy-survivor"}');
  assert.deepEqual(proxy.connects.map((entry) => entry.authority), [authority]);
  assert.equal(target.requests[0]?.path, '/me');
  assert.equal(target.requests[0]?.headers.host, authority);
  assert.ok(target.seen('GET', '/me').length === 1, 'the target saw the extension request');
});
