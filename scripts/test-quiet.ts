import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `npm run test:quiet`: stream compact test progress and keep the full spec
 * report under `.scratch/` for diagnosis.
 */

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const LOG_DIRECTORY = join(ROOT, '.scratch');
const LOG_PATH = join(LOG_DIRECTORY, 'test-output.log');
const TAIL_LINES = 30;

mkdirSync(LOG_DIRECTORY, { recursive: true });

const result = spawnSync(
  process.execPath,
  [
    '--test',
    '--test-reporter=dot',
    '--test-reporter-destination=stdout',
    '--test-reporter=spec',
    `--test-reporter-destination=${LOG_PATH}`,
    'tests/**/*.test.ts',
  ],
  { cwd: ROOT, stdio: 'inherit' },
);

if (result.error !== undefined) throw result.error;

const lines = readFileSync(LOG_PATH, 'utf8').trimEnd().split(/\r?\n/);
process.stdout.write(`\n${lines.slice(-TAIL_LINES).join('\n')}\n\nFull test log: ${LOG_PATH}\n`);
process.exitCode = result.status ?? 1;
