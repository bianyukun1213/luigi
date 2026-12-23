import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { CollectingLogger } from '../support/doubles/test-doubles.ts';
import { hasElementWithClass } from '../support/assertions/html-dom.ts';
import { runLocalDemo } from '../../src/demo/local-demo.ts';

/** Ticket 13: the full journey against fake applications, with no real credentials. */

test('the local demo connects, polls, serves, delivers, and shows the result in the loopback UI', async () => {
  const stdout: string[] = [];
  const logger = new CollectingLogger();
  const result = await runLocalDemo({
    stdout: (text) => stdout.push(text),
    logger,
  });

  assert.equal(result.extensionId, 'demo-silo');
  assert.equal(result.identity, '@demo-owner@demo.example');
  assert.equal(result.target.state, 'sent');
  assert.equal(result.target.statusCode, 201);
  assert.equal(result.target.attempts, 1);
  assert.ok(result.target.endpoint?.endsWith('/webmention'));
  assert.equal(result.received.length, 1);
  assert.deepEqual(result.received[0], {
    source: result.sourcePageUrl,
    target: result.targetUrl,
  });

  assert.match(result.connectOutput, /Demo access token/);
  assert.match(result.connectOutput, /Any text works here/);
  assert.match(stdout.join(''), /source page served/);
  assert.match(stdout.join(''), /Webmention delivered/);
  assert.match(stdout.join(''), /management link:/);
  assert.ok(result.sourcePageUrl.startsWith(`${result.serviceUrl}/i/`));
  assert.ok(result.sourcePageHtml.includes(result.targetUrl));
  assert.ok(hasElementWithClass(result.sourcePageHtml, 'u-like-of'));
  assert.ok(result.adminLink.includes('token='));
  assert.ok(result.accountsPageHtml.includes('data-accounts-root'));
  assert.ok(result.accountsPageHtml.includes('/client/accounts.js'));
  assert.equal(result.accountsPageHtml.includes(result.identity), false);
  assert.match(result.interactionPageHtml, /data-interaction-detail-root/);
  assert.equal(
    result.interactionResource.targets.find((target) => target.targetUrl === result.targetUrl)?.state,
    'sent',
  );

  const messages = result.logEntries.map((entry) => entry.message);
  for (const expected of [
    'silo account connected',
    'poll finished',
    'source page minted',
    'target created',
    'interaction created',
    'webmention accepted',
    'delivery attempt',
    'poll scheduled',
  ]) {
    assert.ok(messages.includes(expected), `the demo log records "${expected}"`);
  }
  assert.equal(
    JSON.stringify(logger.entries).includes('demo-token'),
    false,
    'the demo credential never reaches the log',
  );
  assert.equal(
    existsSync(result.configPath),
    false,
    'the owned temporary demo workspace is removed after the run',
  );
  assert.equal(existsSync(result.dataDir), false);
});

test('the documented demo command runs the journey and exits cleanly', async () => {
  const script = join(import.meta.dirname, '..', '..', 'src', 'demo', 'local-demo.ts');
  const cwd = join(import.meta.dirname, '..', '..');
  const child = spawn(process.execPath, [script], {
    cwd,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const code = await new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`demo did not exit; stdout=${stdout} stderr=${stderr}`));
    }, 25_000);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (exitCode) => {
      clearTimeout(timeout);
      resolve(exitCode);
    });
  });

  assert.equal(code, 0, stderr);
  assert.match(stdout, /Webmention delivered/);
  assert.match(stdout, /source page served/);
  assert.match(stdout, /management link: http:\/\/127\.0\.0\.1:\d+\/admin\?token=/);
  assert.match(stdout, /loopback UI shows the account and the target as sent/);
  assert.match(stderr, /\[info\] poll finished/);
  assert.match(stderr, /\[info\] delivery attempt/);
  assert.match(stderr, /\[info\] interaction created/);
});
