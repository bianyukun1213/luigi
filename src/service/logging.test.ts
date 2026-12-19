import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { runCli } from '../cli.ts';
import { parseConfiguration } from '../config/configuration.ts';
import { ENCRYPTION_KEY_ENV } from '../core/credential-cipher.ts';
import { Pipeline } from '../core/pipeline.ts';
import { NoopTransport } from '../delivery/noop-transport.ts';
import { ExtensionRegistry } from '../extension/registry.ts';
import { REQUIRED_EXTENSIONS } from '../extensions/command-message-fixtures.ts';
import { fakeExtension } from '../fixtures/fake-extension.ts';
import {
  TEST_ENCRYPTION_KEY,
  countingIds,
  item,
  link,
  testCredentialCipher,
} from '../fixtures/harness.ts';
import { ScriptedTransport, stubFetch } from '../fixtures/test-doubles.ts';
import { SqliteRepository } from '../repository/sqlite.ts';
import { DataDirectoryLock } from './data-directory-lock.ts';
import { createServeLogger } from './serve-logger.ts';

/**
 * The serving command's rotating-file logging, exercised through the approved
 * `runCli serve` seam with a temporary config, data directory, injected stderr
 * sink and abort signal. Assertions read only operator-visible artifacts.
 */

const KEY_ENV = { [ENCRYPTION_KEY_ENV]: TEST_ENCRYPTION_KEY };
const TIMESTAMPED_LINE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[(debug|info|warn|error)\] /;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'luigi-logging-'));
}

function localDate(at: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

async function waitFor(
  predicate: () => boolean,
  what: string,
  timeoutMs = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
  }
}

interface Serving {
  readonly stdout: () => string;
  readonly stderr: () => string;
  listeningUrl(): string;
  stop(): Promise<number>;
}

function writeConfig(directory: string, extra: Record<string, unknown> = {}): string {
  const configPath = join(directory, 'luigi.config.json');
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        ownSites: ['own.example'],
        publicUrl: 'https://public.example',
        dataDir: 'data',
        listen: '127.0.0.1:0',
        adminToken: 'management-secret',
        extensions: REQUIRED_EXTENSIONS,
        ...extra,
      },
      null,
      2,
    ),
    'utf8',
  );
  return configPath;
}

function startServing(
  directory: string,
  extra: Record<string, unknown> = {},
  serviceOptions: Record<string, unknown> = {},
): Serving {
  const configPath = writeConfig(directory, extra);
  const controller = new AbortController();
  let stdout = '';
  let stderr = '';
  const done = runCli(['serve', '--config', configPath], {
    cwd: directory,
    env: KEY_ENV,
    signal: controller.signal,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    serviceOptions: {
      idleSleepMs: 50,
      deliveryIntervalMs: 60_000,
      discoveryIntervalMs: 60_000,
      random: () => 0.5,
      ...serviceOptions,
    },
  });
  return {
    stdout: () => stdout,
    stderr: () => stderr,
    listeningUrl(): string {
      const match = /listening on (http:\/\/\S+)/.exec(stdout);
      if (match?.[1] === undefined) {
        throw new Error(`serve has not listened yet; stdout=${stdout} stderr=${stderr}`);
      }
      return match[1];
    },
    async stop(): Promise<number> {
      controller.abort();
      return await done;
    },
  };
}

async function waitForListening(serving: Serving): Promise<void> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    if (/listening on /.test(serving.stdout())) return;
    if (Date.now() > deadline) {
      throw new Error(
        `serve did not listen in time; stdout=${serving.stdout()} stderr=${serving.stderr()}`,
      );
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
  }
}

/** Add one silo account to a store, as a previous run of `luigi` would have. */
async function seedAccount(dataDirectory: string): Promise<void> {
  const repository = new SqliteRepository({ dataDirectory });
  try {
    const registry = new ExtensionRegistry();
    registry.register(fakeExtension({ id: 'fake' }));
    const pipeline = new Pipeline({
      repo: repository,
      registry,
      transport: new ScriptedTransport(),
      baseUrl: 'https://public.example',
      ownSites: ['own.example'],
      credentialCipher: testCredentialCipher(),
      mintOpaqueId: countingIds('seed-page'),
      fetch: stubFetch(),
    });
    await pipeline.connectAccount({ extensionId: 'fake', credential: 'a-credential' });
  } finally {
    await repository.close();
  }
}

function pollingServiceOptions(): Record<string, unknown> {
  const registry = new ExtensionRegistry();
  registry.register(
    fakeExtension({
      id: 'fake',
      pollBounds: { minMs: 30, maxMs: 60 },
      items: [
        item({
          id: 'like-1',
          classified: 'like-of',
          links: [link('https://own.example/post/1')],
        }),
      ],
    }),
  );
  return {
    registry,
    transport: new NoopTransport(),
    fetch: stubFetch(),
  };
}

function logFilesIn(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => /\.log(?:\.\d+)?(?:\.gz)?$/.test(name))
    .sort();
}

function adminServiceOptions(): Record<string, unknown> {
  const registry = new ExtensionRegistry();
  registry.register(fakeExtension({ id: 'fake' }));
  return { registry, transport: new NoopTransport(), fetch: stubFetch() };
}

async function addBlocklistEntry(serving: Serving, index: number): Promise<void> {
  const response = await fetch(`${serving.listeningUrl()}/admin/api/blocklist`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer management-secret',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      scope: 'fake:channel:1',
      authorIdentity: `author-${index}`,
    }),
  });
  assert.equal(response.status, 200, await response.text());
}

test('serve writes timestamped structured lines to the default data-directory log and the injected stderr', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    serving = startServing(directory);
    await waitForListening(serving);
    const logDir = join(directory, 'data', 'logs');
    const logFile = join(logDir, `luigi-${localDate()}.log`);
    await waitFor(
      () => existsSync(logFile) && readFileSync(logFile, 'utf8').includes('initialized database schema'),
      'the default log file to receive a lifecycle event',
    );
    const code = await serving.stop();
    const capturedStderr = serving.stderr();
    serving = undefined;
    assert.equal(code, 0);

    const content = readFileSync(logFile, 'utf8');
    const lines = content.split('\n').filter((line) => line !== '');
    assert.ok(lines.length > 0);
    for (const line of lines) {
      assert.match(line, TIMESTAMPED_LINE);
      assert.doesNotMatch(line, /\u001b\[/);
    }
    const migration = lines.find((line) => line.includes(' initialized database schema '));
    assert.ok(migration !== undefined, 'the migration event is in the file');
    const jsonStart = migration.indexOf(' {');
    assert.ok(jsonStart > 0, 'the migration event carries structured data');
    const fields = JSON.parse(migration.slice(jsonStart + 1)) as Record<string, unknown>;
    assert.equal(typeof fields['version'], 'number');
    assert.equal(migration.includes('undefined'), false);
    assert.equal(/winston|Symbol\(|timestamp:|level:/.test(migration), false);

    const stderrLines = capturedStderr.split('\n').filter((line) => line !== '');
    assert.ok(
      stderrLines.includes(migration),
      'the exact timestamped migration line was delivered to the injected stderr sink',
    );
    for (const line of stderrLines) {
      assert.match(line, TIMESTAMPED_LINE);
      assert.doesNotMatch(line, /\u001b\[/);
    }
    assert.equal(capturedStderr.includes('winston'), false);
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('logging overrides choose the directory, file name, and debug level for both destinations', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    await seedAccount(join(directory, 'data'));
    serving = startServing(
      directory,
      {
        logging: {
          directory: 'custom-logs',
          fileName: 'service-%DATE%.txt',
          level: 'debug',
          maxSize: '1m',
          maxFiles: '7d',
          zippedArchive: false,
        },
      },
      pollingServiceOptions(),
    );
    await waitForListening(serving);
    const logDir = join(directory, 'custom-logs');
    const logFile = join(logDir, `service-${localDate()}.txt`);
    await waitFor(
      () =>
        existsSync(logFile) &&
        readFileSync(logFile, 'utf8').includes('delivery disabled; nothing sent'),
      'the overridden log file to receive a debug event',
    );
    const code = await serving.stop();
    const capturedStderr = serving.stderr();
    serving = undefined;
    assert.equal(code, 0);

    assert.equal(existsSync(join(directory, 'data', 'logs')), false);
    const content = readFileSync(logFile, 'utf8');
    const fileLines = content.split('\n').filter((line) => line !== '');
    const debugLines = fileLines.filter((line) =>
      line.includes('[debug] delivery disabled; nothing sent'),
    );
    assert.ok(debugLines.length > 0);
    assert.match(
      debugLines[0]!,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[debug\] delivery disabled; nothing sent \{".*"target":"https:\/\/own\.example\/post\/1".*\}$/,
    );
    assert.ok(fileLines.some((line) => line.includes('[info] poll finished')));

    const stderrLines = capturedStderr.split('\n').filter((line) => line !== '');
    for (const line of debugLines) {
      assert.ok(stderrLines.includes(line), 'the exact debug line reached stderr too');
    }
    for (const line of stderrLines) {
      assert.match(line, TIMESTAMPED_LINE);
    }
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the default info level keeps debug events out of both the file and stderr', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    await seedAccount(join(directory, 'data'));
    serving = startServing(directory, {}, pollingServiceOptions());
    await waitForListening(serving);
    const logFile = join(
      directory,
      'data',
      'logs',
      `luigi-${localDate()}.log`,
    );
    await waitFor(
      () =>
        existsSync(logFile) &&
        readFileSync(logFile, 'utf8').includes('[info] delivery attempt'),
      'the default info event in the default log file',
    );
    // Let any incorrectly-enabled debug write from the same poll settle.
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 80));
    const code = await serving.stop();
    const capturedStderr = serving.stderr();
    serving = undefined;
    assert.equal(code, 0);
    const content = readFileSync(logFile, 'utf8');
    assert.ok(content.includes('[info] poll finished'));
    assert.equal(content.includes('[debug]'), false);
    assert.equal(content.includes('delivery disabled; nothing sent'), false);
    assert.equal(capturedStderr.includes('[debug]'), false);
    assert.equal(capturedStderr.includes('delivery disabled; nothing sent'), false);
    assert.ok(capturedStderr.includes('[info] poll finished'));
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('CLI commands other than serve stay terminal-only and create no service log files', async () => {
  const directory = tempDir();
  try {
    const configPath = writeConfig(directory);
    const okFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ entries: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    for (const argv of [
      ['link', '--config', configPath],
      ['blocklist', 'list', '--config', configPath],
    ]) {
      let out = '';
      let err = '';
      const code = await runCli(argv, {
        cwd: directory,
        env: KEY_ENV,
        stdout: (text) => {
          out += text;
        },
        stderr: (text) => {
          err += text;
        },
        fetch: okFetch,
      });
      assert.equal(code, 0, err);
      assert.ok(out.length > 0);
    }
    assert.equal(existsSync(join(directory, 'data')), false);

    const overridden = writeConfig(directory, { logging: { directory: 'client-logs' } });
    let err = '';
    const code = await runCli(['link', '--config', overridden], {
      cwd: directory,
      env: KEY_ENV,
      stdout: () => {},
      stderr: (text) => {
        err += text;
      },
      fetch: okFetch,
    });
    assert.equal(code, 0, err);
    assert.equal(existsSync(join(directory, 'client-logs')), false);
    const plain = writeConfig(directory);
    await runCli(['link', '--config', plain], {
      cwd: directory,
      env: KEY_ENV,
      stdout: () => {},
      stderr: () => {},
      fetch: okFetch,
    });
    assert.equal(existsSync(join(directory, 'data')), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an explicitly injected logger stays authoritative and no file transport is constructed', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    const messages: string[] = [];
    const injected = {
      debug: () => {},
      info: (message: string) => {
        messages.push(message);
      },
      warn: () => {},
      error: () => {},
    };
    serving = startServing(
      directory,
      { logging: { directory: 'file-logs' } },
      { logger: injected },
    );
    await waitForListening(serving);
    await waitFor(
      () => messages.includes('initialized database schema'),
      'startup events through the injected logger',
    );
    const code = await serving.stop();
    assert.equal(code, 0);
    assert.equal(serving.stderr(), '');
    serving = undefined;
    assert.equal(existsSync(join(directory, 'file-logs')), false);
    assert.equal(existsSync(join(directory, 'data', 'logs')), false);
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('malformed logging fails serve naming the setting before any filesystem work or listening', async () => {
  const directory = tempDir();
  try {
    for (const [logging, setting] of [
      [{ maxSize: 'forever', directory: 'would-create' }, 'logging.maxSize'],
      [{ level: 'verbose' }, 'logging.level'],
      ['debug', 'logging'],
      [{ fileName: 'no-date.log' }, 'logging.fileName'],
      [{ maxfile: '3d', directory: 'would-create' }, 'logging.maxfile'],
    ] as const) {
      const configPath = writeConfig(directory, { logging });
      let out = '';
      let err = '';
      const code = await runCli(['serve', '--config', configPath], {
        cwd: directory,
        env: KEY_ENV,
        stdout: (text) => {
          out += text;
        },
        stderr: (text) => {
          err += text;
        },
      });
      assert.equal(code, 1);
      assert.equal(out, '');
      assert.match(err, /^luigi: /);
      assert.ok(err.includes(setting), `stderr names ${setting}: ${err}`);
      assert.equal(existsSync(join(directory, 'data')), false);
      assert.equal(existsSync(join(directory, 'would-create')), false);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a blocked log directory or read-only log file fails serve startup naming the resolved path and leaves no lock or listener', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  const activeFile = join(directory, 'data', 'logs', `luigi-${localDate()}.log`);
  try {
    const blocked = join(directory, 'blocked');
    writeFileSync(blocked, 'a regular file where the log directory would be', 'utf8');
    let out = '';
    let err = '';
    let code = await runCli(['serve', '--config', writeConfig(directory, {
      logging: { directory: 'blocked' },
    })], {
      cwd: directory,
      env: KEY_ENV,
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    });
    assert.equal(code, 1);
    assert.equal(out, '');
    assert.match(err, /^luigi: /);
    assert.ok(err.includes(blocked), `startup error names resolved path ${blocked}: ${err}`);
    assert.equal(err.includes('listening on'), false);
    assert.equal(existsSync(join(directory, 'data')), false, 'no data lock was acquired');

    const configPath = writeConfig(directory);
    mkdirSync(join(directory, 'data', 'logs'), { recursive: true });
    writeFileSync(activeFile, 'previous line\n', 'utf8');
    chmodSync(activeFile, 0o444);
    out = '';
    err = '';
    code = await runCli(['serve', '--config', configPath], {
      cwd: directory,
      env: KEY_ENV,
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    });
    assert.equal(code, 1);
    assert.equal(out, '');
    assert.match(err, /^luigi: /);
    assert.ok(err.includes(activeFile), `startup error names resolved path ${activeFile}: ${err}`);
    assert.equal(err.includes('listening on'), false);
    assert.equal(existsSync(join(directory, 'data', 'luigi.lock')), false);

    chmodSync(activeFile, 0o644);
    serving = startServing(directory, { logging: { directory: 'data/logs' } });
    await waitForListening(serving);
    const listened: Serving = serving;
    const success = await listened.stop();
    assert.equal(success, 0);
    serving = undefined;
    const mode = statSync(activeFile).mode;
    assert.ok(mode !== 0);
    const content = readFileSync(activeFile, 'utf8');
    assert.ok(content.startsWith('previous line\n'), 'the active file is appended on restart');
    assert.ok(content.includes('[info] initialized database schema'));
  } finally {
    try {
      chmodSync(activeFile, 0o644);
    } catch {
      // The file may not exist in an early failure path.
    }
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('graceful stop flushes every pending record to the file and closes serve cleanly', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    await seedAccount(join(directory, 'data'));
    serving = startServing(
      directory,
      {},
      pollingServiceOptions(),
    );
    await waitForListening(serving);
    const logFile = join(directory, 'data', 'logs', `luigi-${localDate()}.log`);
    await waitFor(
      () =>
        existsSync(logFile) &&
        readFileSync(logFile, 'utf8').includes('[info] poll finished'),
      'the running service to write events',
    );
    for (let index = 0; index < 8; index += 1) {
      await addBlocklistEntry(serving, index);
    }
    const code = await serving.stop();
    const capturedStderr = serving.stderr();
    serving = undefined;
    assert.equal(code, 0);

    const content = readFileSync(logFile, 'utf8');
    const fileLines = content.split('\n').filter((line) => line !== '');
    const stderrLogLines = capturedStderr
      .split('\n')
      .filter((line) => TIMESTAMPED_LINE.test(line));
    assert.ok(fileLines.length >= stderrLogLines.length);
    for (const line of stderrLogLines) {
      assert.ok(fileLines.includes(line), `record reached disk after stop: ${line}`);
    }
    const last = stderrLogLines[stderrLogLines.length - 1];
    assert.ok(last !== undefined);
    assert.ok(fileLines.includes(last), 'the final record was flushed');
    assert.ok(
      fileLines.some((line) => line.includes('[info] account blocklist entry added')),
    );
    // After runCli resolves the console transport has also finished, so the
    // captured stderr is complete and no late line can arrive afterwards.
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 30));
    assert.equal(serving, undefined);
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a startup failure after the log file opened still closes logging and leaves the next start healthy', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  let lock: DataDirectoryLock | undefined;
  try {
    const configPath = writeConfig(directory);
    const dataDirectory = join(directory, 'data');
    lock = DataDirectoryLock.acquire(dataDirectory);
    let out = '';
    let err = '';
    const code = await runCli(['serve', '--config', configPath], {
      cwd: directory,
      env: KEY_ENV,
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    });
    assert.equal(code, 1);
    assert.equal(out, '');
    assert.match(err, /in use/i);
    assert.equal(err.includes('listening on'), false);
    const activeFile = join(dataDirectory, 'logs', `luigi-${localDate()}.log`);
    assert.equal(existsSync(activeFile), true, 'the logger opened its file before the lock failure');
    lock.release();
    lock = undefined;

    serving = startServing(directory);
    await waitForListening(serving);
    const stopped = await serving.stop();
    assert.equal(stopped, 0);
    serving = undefined;
    const content = readFileSync(activeFile, 'utf8');
    assert.ok(content.includes('[info] initialized database schema'));
    for (const line of content.split('\n').filter((entry) => entry !== '')) {
      assert.match(line, TIMESTAMPED_LINE);
    }
  } finally {
    lock?.release();
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('size rotation writes timestamped numbered gzip archives while the active file stays ordinary text', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    serving = startServing(
      directory,
      { logging: { maxSize: '1k', maxFiles: '50', zippedArchive: true } },
      adminServiceOptions(),
    );
    await waitForListening(serving);
    const logDir = join(directory, 'data', 'logs');
    for (let index = 0; index < 24; index += 1) {
      await addBlocklistEntry(serving, index);
    }
    await waitFor(
      () =>
        logFilesIn(logDir)
          .filter((name) => name.endsWith('.gz'))
          .some((name) => {
            const plain = name.slice(0, -3);
            if (existsSync(join(logDir, plain))) return false;
            try {
              return gunzipSync(readFileSync(join(logDir, name)))
                .toString('utf8')
                .includes('[info] account blocklist entry added');
            } catch {
              return false;
            }
          }),
      'a completed gzip archive of rotated log lines',
      15_000,
    );
    const code = await serving.stop();
    serving = undefined;
    assert.equal(code, 0);

    const files = logFilesIn(logDir);
    for (const name of files) {
      assert.match(
        name,
        /^luigi-\d{4}-\d{2}-\d{2}\.log(?:\.\d+)?(?:\.gz)?$/,
        `generated log name is derived from the %DATE% pattern: ${name}`,
      );
    }
    const gzipNames = files.filter((name) => name.endsWith('.gz'));
    assert.ok(gzipNames.length > 0, 'gzip archives were produced');
    assert.ok(
      gzipNames.some((name) => /\d{4}-\d{2}-\d{2}\.log\.\d+\.gz$/.test(name)),
      'size rotation produced a numbered timestamped archive',
    );
    let archived = '';
    for (const name of gzipNames) {
      const text = gunzipSync(readFileSync(join(logDir, name))).toString('utf8');
      archived += text;
      for (const line of text.split('\n').filter((entry) => entry !== '')) {
        assert.match(line, TIMESTAMPED_LINE);
      }
    }
    assert.ok(archived.includes('[info] account blocklist entry added'));

    const plainFiles = files.filter((name) => !name.endsWith('.gz'));
    assert.ok(plainFiles.length > 0, 'the active file remains uncompressed text');
    let activeText = '';
    for (const name of plainFiles) {
      activeText += readFileSync(join(logDir, name), 'utf8');
    }
    assert.ok(activeText.includes('[info] account blocklist entry added'));
    for (const line of activeText.split('\n').filter((entry) => entry !== '')) {
      assert.match(line, TIMESTAMPED_LINE);
    }
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('zippedArchive false keeps rotated files as plain timestamped logs', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    serving = startServing(
      directory,
      { logging: { maxSize: '1k', maxFiles: '50', zippedArchive: false } },
      adminServiceOptions(),
    );
    await waitForListening(serving);
    const logDir = join(directory, 'data', 'logs');
    for (let index = 0; index < 24; index += 1) {
      await addBlocklistEntry(serving, index);
    }
    await waitFor(
      () =>
        logFilesIn(logDir).filter((name) => /\.log\.\d+$/.test(name)).length >= 2,
      'several uncompressed rotated log files',
      15_000,
    );
    const code = await serving.stop();
    serving = undefined;
    assert.equal(code, 0);

    const files = logFilesIn(logDir);
    assert.ok(files.length >= 3, 'multiple rotated files exist alongside the active file');
    assert.equal(files.some((name) => name.endsWith('.gz')), false);
    const rotated = files.filter((name) => /\.log\.\d+$/.test(name));
    assert.ok(rotated.length >= 2);
    let allText = '';
    for (const name of rotated) {
      assert.match(name, /^luigi-\d{4}-\d{2}-\d{2}\.log\.\d+$/);
      const text = readFileSync(join(logDir, name), 'utf8');
      allText += text;
      for (const line of text.split('\n').filter((entry) => entry !== '')) {
        assert.match(line, TIMESTAMPED_LINE);
      }
    }
    assert.ok(allText.includes('[info] account blocklist entry added'));
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('startup count reconciliation keeps count-1 pre-existing logs beside the active file', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    const logDir = join(directory, 'data', 'logs');
    mkdirSync(logDir, { recursive: true });
    const now = new Date();
    const oldNames: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const name = `luigi-2000-01-0${index + 1}.log`;
      oldNames.push(name);
      const file = join(logDir, name);
      writeFileSync(file, `old line ${index}\n`, 'utf8');
      const aged = new Date(now.getTime() - (30 - index) * 24 * 60 * 60 * 1000);
      utimesSync(file, aged, aged);
    }
    const unrelated = join(logDir, 'notes.txt');
    writeFileSync(unrelated, 'operator notes\n', 'utf8');
    serving = startServing(
      directory,
      { logging: { maxFiles: '3', zippedArchive: false } },
      adminServiceOptions(),
    );
    await waitForListening(serving);
    const activeFile = join(logDir, `luigi-${localDate()}.log`);
    await waitFor(() => existsSync(activeFile), 'today\'s active log');
    const during = logFilesIn(logDir);
    assert.ok(
      during.length <= 3,
      `startup reconciliation reserves one slot for the active log: ${during.join(', ')}`,
    );
    const code = await serving.stop();
    serving = undefined;
    assert.equal(code, 0);
    const files = logFilesIn(logDir);
    assert.ok(files.length <= 3, `retention keeps at most three logs: ${files.join(', ')}`);
    for (const name of oldNames.slice(0, 3)) {
      assert.equal(files.includes(name), false, `older log ${name} was removed`);
    }
    assert.equal(files.includes(oldNames[3]!), true, 'the newest retained pre-existing log stays');
    assert.equal(files.includes(oldNames[4]!), true, 'the newest retained pre-existing log stays');
    assert.equal(files.includes(`luigi-${localDate()}.log`), true);
    assert.equal(existsSync(unrelated), true);
    assert.equal(readFileSync(unrelated, 'utf8'), 'operator notes\n');
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('day-based retention removes pre-aged matching logs while keeping recent and unrelated files', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    const logDir = join(directory, 'data', 'logs');
    mkdirSync(logDir, { recursive: true });
    const now = new Date();
    const oldFile = join(logDir, 'luigi-2000-01-01.log');
    writeFileSync(oldFile, 'an old rotated log\n', 'utf8');
    const aged = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(oldFile, aged, aged);
    const recentFile = join(logDir, 'luigi-2000-01-02.log.1');
    writeFileSync(recentFile, 'a recently touched rotated log\n', 'utf8');
    utimesSync(recentFile, now, now);
    const unrelated = join(logDir, 'notes.txt');
    writeFileSync(unrelated, 'operator notes\n', 'utf8');
    utimesSync(unrelated, aged, aged);
    const activeFile = join(logDir, `luigi-${localDate()}.log`);
    writeFileSync(activeFile, 'today active old mtime\n', 'utf8');
    utimesSync(activeFile, aged, aged);
    serving = startServing(
      directory,
      { logging: { maxFiles: '2d', zippedArchive: false } },
      adminServiceOptions(),
    );
    await waitForListening(serving);
    await waitFor(
      () =>
        existsSync(activeFile) &&
        readFileSync(activeFile, 'utf8').includes('[info] initialized database schema'),
      'today\'s active log',
    );
    assert.equal(existsSync(oldFile), false, 'the pre-aged expired log was removed');
    const code = await serving.stop();
    serving = undefined;
    assert.equal(code, 0);
    assert.equal(existsSync(oldFile), false);
    assert.equal(existsSync(recentFile), true, 'a recent rotated log is retained');
    assert.equal(existsSync(unrelated), true, 'unrelated files are never touched');
    assert.equal(existsSync(activeFile), true);
    assert.ok(
      readFileSync(activeFile, 'utf8').startsWith('today active old mtime\n'),
      'today\'s active unsuffixed file is kept and appended even with an old mtime',
    );
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

function directConfig(directory: string, logging: Record<string, unknown>) {
  return parseConfiguration(
    JSON.stringify({
      ownSites: ['own.example'],
      publicUrl: 'https://public.example',
      dataDir: 'data',
      listen: '127.0.0.1:0',
      adminToken: 'management-secret',
      extensions: REQUIRED_EXTENSIONS,
      logging,
    }),
    { baseDir: directory },
  );
}

test('a synchronous burst compresses every rotated archive before close resolves', async () => {
  const directory = tempDir();
  const logDir = join(directory, 'logs');
  let handle: ReturnType<typeof createServeLogger> | undefined;
  try {
    let capturedStderr = '';
    handle = createServeLogger(
      directConfig(directory, {
        directory: 'logs',
        maxSize: '1k',
        maxFiles: '100',
        zippedArchive: true,
      }),
      (text) => {
        capturedStderr += text;
      },
    );
    await handle.ready();
    for (let index = 0; index < 12; index += 1) {
      handle.logger.info(`burst event ${index} ${'x'.repeat(300)}`, { index });
    }
    await handle.close();
    handle = undefined;

    const files = logFilesIn(logDir);
    const gzipNames = files.filter((name) => name.endsWith('.gz'));
    const plainNames = files.filter((name) => !name.endsWith('.gz'));
    assert.ok(
      gzipNames.length >= 3,
      `the burst produced gzip archives: ${files.join(', ')}`,
    );
    assert.equal(
      plainNames.length,
      1,
      `only the active plain file remains: ${files.join(', ')}`,
    );
    assert.match(plainNames[0]!, /\.log(?:\.\d+)?$/);

    let combined = readFileSync(join(logDir, plainNames[0]!), 'utf8');
    for (const line of combined.split('\n').filter((entry) => entry !== '')) {
      assert.match(line, TIMESTAMPED_LINE);
    }
    for (const name of gzipNames) {
      assert.match(name, /\.log(?:\.\d+)?\.gz$/);
      const text = gunzipSync(readFileSync(join(logDir, name))).toString('utf8');
      assert.ok(text.length > 0, `${name} holds rotated log text`);
      assert.match(text, TIMESTAMPED_LINE);
      combined += text;
      for (const line of text.split('\n').filter((entry) => entry !== '')) {
        assert.match(line, TIMESTAMPED_LINE);
      }
    }
    const combinedLines = combined.split('\n').filter((entry) => entry !== '');
    for (let index = 0; index < 12; index += 1) {
      const matches = combinedLines.filter((line) =>
        line.includes(`[info] burst event ${index} `),
      );
      assert.equal(
        matches.length,
        1,
        `burst event ${index} appears exactly once across archives and the active file`,
      );
    }
    assert.equal(capturedStderr.trim().split('\n').length, 12);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 30));
    assert.deepEqual(
      logFilesIn(logDir).filter((name) => !name.endsWith('.gz')),
      plainNames,
      'no late plain rotated archive appeared after close',
    );
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the shared formatter runs once per event so stderr and the file receive identical text', async () => {
  const directory = tempDir();
  const logDir = join(directory, 'logs');
  let handle: ReturnType<typeof createServeLogger> | undefined;
  try {
    let capturedStderr = '';
    handle = createServeLogger(
      directConfig(directory, { directory: 'logs', zippedArchive: false }),
      (text) => {
        capturedStderr += text;
      },
    );
    await handle.ready();
    let serializeCalls = 0;
    const data = {
      toJSON() {
        serializeCalls += 1;
        return { nth: serializeCalls };
      },
    };
    handle.logger.info('serialization probe', data);
    await handle.close();
    handle = undefined;
    assert.equal(serializeCalls, 1, 'the formatter serialized the record once');
    const content = readFileSync(join(logDir, `luigi-${localDate()}.log`), 'utf8');
    const lines = content.split('\n').filter((line) => line !== '');
    const probe = lines.find((line) => line.includes('[info] serialization probe'));
    assert.ok(probe !== undefined);
    assert.match(probe, /\{"nth":1\}$/);
    const stderrLines = capturedStderr.split('\n').filter((line) => line !== '');
    assert.equal(stderrLines.length, 1);
    assert.equal(stderrLines[0], probe, 'both destinations received the same line');
    assert.match(stderrLines[0]!, TIMESTAMPED_LINE);
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('startup reconciliation never deletes a pre-existing active suffix file', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    const logDir = join(directory, 'data', 'logs');
    mkdirSync(logDir, { recursive: true });
    const todayBase = `luigi-${localDate()}.log`;
    const basePath = join(logDir, todayBase);
    const activeSuffix = join(logDir, `${todayBase}.1`);
    const now = Date.now();
    const aged = new Date(now - 40 * 24 * 60 * 60 * 1000);
    writeFileSync(basePath, `${'b'.repeat(2_000)}\n`, 'utf8');
    utimesSync(basePath, aged, aged);
    writeFileSync(activeSuffix, 'existing active suffix\n', 'utf8');
    utimesSync(activeSuffix, aged, aged);
    for (const name of ['luigi-2000-01-03.log', 'luigi-2000-01-04.log']) {
      const file = join(logDir, name);
      writeFileSync(file, `old ${name}\n`, 'utf8');
      utimesSync(file, aged, aged);
    }
    serving = startServing(
      directory,
      { logging: { maxSize: '1k', maxFiles: '1', zippedArchive: false } },
      adminServiceOptions(),
    );
    await waitForListening(serving);
    assert.equal(existsSync(activeSuffix), true, 'the reused active .log.1 file survives startup');
    assert.ok(
      readFileSync(activeSuffix, 'utf8').startsWith('existing active suffix\n'),
      'the reused active suffix file kept its earlier content',
    );
    assert.equal(existsSync(join(logDir, 'luigi-2000-01-03.log')), false);
    assert.equal(existsSync(join(logDir, 'luigi-2000-01-04.log')), false);
    const code = await serving.stop();
    serving = undefined;
    assert.equal(code, 0);
    assert.equal(existsSync(activeSuffix), true);
    const content = readFileSync(activeSuffix, 'utf8');
    assert.ok(content.startsWith('existing active suffix\n'));
    assert.ok(content.includes('[info] initialized database schema'));
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('live count retention stays bounded through the transport for a fresh directory', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    serving = startServing(
      directory,
      { logging: { maxSize: '1k', maxFiles: '2', zippedArchive: false } },
      adminServiceOptions(),
    );
    await waitForListening(serving);
    const logDir = join(directory, 'data', 'logs');
    for (let index = 0; index < 24; index += 1) {
      await addBlocklistEntry(serving, index);
    }
    await waitFor(() => {
      const files = logFilesIn(logDir);
      return (
        files.length <= 2 &&
        files.some((name) => /\.log\.\d+$/.test(name)) &&
        files.some((name) =>
          readFileSync(join(logDir, name), 'utf8').includes(
            '[info] account blocklist entry added',
          ),
        )
      );
    }, 'the transport audit retention to bound live rotated files', 15_000);
    const code = await serving.stop();
    serving = undefined;
    assert.equal(code, 0);
    const files = logFilesIn(logDir);
    assert.ok(files.length <= 2, `retention keeps at most two live logs: ${files.join(', ')}`);
    assert.ok(files.some((name) => /\.log\.\d+$/.test(name)));
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('live retention with gzip deletes expired gz archives and leaves only gz rotated files', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    serving = startServing(
      directory,
      { logging: { maxSize: '1k', maxFiles: '3', zippedArchive: true } },
      adminServiceOptions(),
    );
    await waitForListening(serving);
    const logDir = join(directory, 'data', 'logs');
    for (let index = 0; index < 24; index += 1) {
      await addBlocklistEntry(serving, index);
    }
    await waitFor(() => {
      const files = logFilesIn(logDir);
      const gzip = files.filter((name) => name.endsWith('.gz'));
      const plain = files.filter((name) => !name.endsWith('.gz'));
      return gzip.length >= 1 && plain.length === 1 && files.length <= 3;
    }, 'the live gzip archives to settle under retention', 15_000);
    const code = await serving.stop();
    serving = undefined;
    assert.equal(code, 0);
    const files = logFilesIn(logDir);
    const gzip = files.filter((name) => name.endsWith('.gz'));
    const plain = files.filter((name) => !name.endsWith('.gz'));
    assert.ok(files.length <= 3, `retention bounds the live logs: ${files.join(', ')}`);
    assert.ok(gzip.length >= 1, 'rotated archives are gzip compressed');
    assert.equal(plain.length, 1, 'only the active plain file remains');
    let combined = readFileSync(join(logDir, plain[0]!), 'utf8');
    for (const name of gzip) {
      const text = gunzipSync(readFileSync(join(logDir, name))).toString('utf8');
      assert.ok(text.length > 0);
      combined += text;
    }
    assert.ok(combined.includes('[info] account blocklist entry added'));
    for (const line of combined.split('\n').filter((line) => line !== '')) {
      assert.match(line, TIMESTAMPED_LINE);
    }
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});

test('startup count reconciliation groups a plain file and its gz sibling as one archive identity', async () => {
  const directory = tempDir();
  let serving: Serving | undefined;
  try {
    const logDir = join(directory, 'data', 'logs');
    mkdirSync(logDir, { recursive: true });
    const now = Date.now();
    const duplicatePlain = join(logDir, 'luigi-2000-01-05.log.1');
    const duplicateGzip = join(logDir, 'luigi-2000-01-05.log.1.gz');
    const newer = join(logDir, 'luigi-2000-01-04.log');
    const older = join(logDir, 'luigi-2000-01-03.log');
    writeFileSync(duplicatePlain, 'duplicate plain archive\n', 'utf8');
    writeFileSync(duplicateGzip, gzipSync('duplicate gz archive\n'));
    writeFileSync(newer, 'newer retained archive\n', 'utf8');
    writeFileSync(older, 'older archive\n', 'utf8');
    const times = [20, 20, 21, 22];
    for (const [file, days] of [
      [duplicatePlain, times[0]!],
      [duplicateGzip, times[1]!],
      [newer, times[2]!],
      [older, times[3]!],
    ] as const) {
      const aged = new Date(now - days * 24 * 60 * 60 * 1000);
      utimesSync(file, aged, aged);
    }
    serving = startServing(
      directory,
      { logging: { maxFiles: '3', zippedArchive: true } },
      adminServiceOptions(),
    );
    await waitForListening(serving);
    const activeFile = join(logDir, `luigi-${localDate()}.log`);
    await waitFor(() => existsSync(activeFile), 'today\'s active log');
    assert.equal(existsSync(duplicateGzip), true, 'the gz representative is kept');
    assert.equal(existsSync(duplicatePlain), false, 'the duplicate plain sibling was removed');
    assert.equal(existsSync(newer), true, 'the second retained identity is kept');
    assert.equal(existsSync(older), false, 'the identity beyond the budget was removed');
    const files = logFilesIn(logDir);
    assert.ok(files.length <= 3, `one archive identity counts once: ${files.join(', ')}`);
    const code = await serving.stop();
    serving = undefined;
    assert.equal(code, 0);
  } finally {
    if (serving !== undefined) await serving.stop().catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
});
