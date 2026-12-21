/**
 * Regenerate or check the checked-in `telegram-history-bundle/v1` ZIPs.
 *
 *   node src/extensions/telegram-history-bundle/build-fixtures.ts
 *   node src/extensions/telegram-history-bundle/build-fixtures.ts --check
 *
 * The manifest and expected JSON files are hand-maintained sources. This
 * command only writes the deterministic bundle.zip / invalid ZIP artifacts.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderCorpus } from './render-corpus.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = join(HERE, '../../../contracts/telegram-history-bundle/v1');
const checkOnly = process.argv.includes('--check');

const rendered = renderCorpus(CONTRACT_DIR);
let changed = 0;
for (const [relative, bytes] of rendered) {
  const destination = join(CONTRACT_DIR, relative);
  if (checkOnly) {
    let existing: Buffer | undefined;
    try {
      existing = readFileSync(destination);
    } catch {
      existing = undefined;
    }
    if (existing === undefined || !existing.equals(Buffer.from(bytes))) {
      process.stderr.write(`out of date: ${relative}\n`);
      changed += 1;
    }
  } else {
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, bytes);
  }
}
if (checkOnly && changed > 0) {
  process.stderr.write(`${changed} artifact(s) differ; run node src/extensions/telegram-history-bundle/build-fixtures.ts\n`);
  process.exitCode = 1;
} else if (checkOnly) {
  process.stdout.write(`${rendered.size} deterministic artifacts are up to date\n`);
} else {
  process.stdout.write(`wrote ${rendered.size} deterministic artifacts\n`);
}
