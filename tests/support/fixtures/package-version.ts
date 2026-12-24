import { readFileSync } from 'node:fs';

/** The version declared by the package manifest the tests run beside. */
export const PACKAGE_VERSION = (
  JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;
