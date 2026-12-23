import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runCli } from '../../src/cli.ts';

/**
 * Ticket 45: the Authors CLI commands are gone. `luigi authors ...` is an
 * unknown-command error, the help text lists no Authors entry and no migration
 * hint points at the removed commands. The `/api/authors` resources stay for
 * the Admin page and scripts.
 */

function runCapturing(argv: readonly string[]): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  let stdout = '';
  let stderr = '';
  return runCli(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  }).then((code) => ({ code, stdout, stderr }));
}

test('the help text lists no Authors command and no migration hint', async () => {
  const help = await runCapturing(['--help']);
  assert.equal(help.code, 0);
  assert.equal(help.stderr, '');
  assert.doesNotMatch(help.stdout, /^\s+authors\b/m);
  assert.equal(help.stdout.includes('authors list'), false);
  assert.equal(help.stdout.includes('authors refresh'), false);
  assert.equal(help.stdout.includes('luigi authors'), false);
  // The unrelated blocklist wording stays, and other command entries remain.
  assert.ok(help.stdout.includes('list blocklisted authors'));
  assert.ok(help.stdout.includes('own-sites list [--config <path>]'));
  assert.ok(help.stdout.includes('blocklist list [<scope>]'));
});

test('luigi authors ... exits as an unknown command for every old invocation', async () => {
  for (const argv of [
    ['authors'],
    ['authors', '--config', './luigi.config.json'],
    ['authors', 'list'],
    ['authors', 'list', '--extension', 'fake', '--config', './luigi.config.json'],
    ['authors', 'refresh', 'fake', 'bob-native', '--config', './luigi.config.json'],
    ['authors', 'refresh', 'fake', '@bob@fake.example'],
    ['authors', 'show'],
  ]) {
    const result = await runCapturing(argv);
    assert.equal(result.code, 1, argv.join(' '));
    assert.equal(result.stdout, '', argv.join(' '));
    assert.match(result.stderr, /^luigi: unknown command: authors\n\n/, argv.join(' '));
    assert.equal(result.stderr.includes('authors list [--extension'), false, argv.join(' '));
    assert.equal(result.stderr.includes('authors refresh <extension>'), false, argv.join(' '));
    assert.equal(result.stderr.includes('luigi authors'), false, argv.join(' '));
  }
});

test('the removed Authors commands never reach a running service and need no config', async () => {
  // No config file exists at this path and no service listens on the default
  // address: an unknown command is refused before any client work.
  const result = await runCapturing([
    'authors',
    'refresh',
    'fake',
    'bob-native',
    '--config',
    './no-such-luigi-config.json',
  ]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^luigi: unknown command: authors\n/);
  assert.equal(/not running|rejected the request|ENOENT/.test(result.stderr), false);
});
