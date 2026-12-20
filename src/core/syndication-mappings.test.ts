import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RETIRED_LINK_FIELD } from './retired-vocabulary.ts';
import {
  MappingImportError,
  parseMappingImportDocument,
  parseMappingImportText,
} from './syndication-mappings.ts';

const COPY = 'https://social.example/@alice/copy-1';
const OWN_POST = 'https://own.example/posts/1';

test('a mapping import reads an object with a mappings array and a bare array', () => {
  const expected = [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }];
  assert.deepEqual(parseMappingImportDocument({ mappings: expected }), expected);
  assert.deepEqual(parseMappingImportDocument(expected), expected);
  assert.deepEqual(parseMappingImportText(JSON.stringify({ mappings: expected })), expected);
});

test('a mapping import trims surrounding whitespace and keeps the URL text otherwise intact', () => {
  const awkward = 'https://own.example/posts/%40alice?x=1&y=%20+2#frag';
  assert.deepEqual(
    parseMappingImportDocument({
      mappings: [{ siloCopyUrl: `  ${COPY}  `, ownSiteUrl: ` ${awkward}\n` }],
    }),
    [{ siloCopyUrl: COPY, ownSiteUrl: awkward }],
  );
});

test('an invalid JSON import is reported as malformed and yields no mappings', () => {
  assert.throws(
    () => parseMappingImportText('{ not json'),
    (error: unknown) =>
      error instanceof MappingImportError && /not valid JSON/i.test(error.message),
  );
});

test('a missing or non-array mappings list is reported naming the setting', () => {
  for (const input of [{}, { mappings: 'nope' }, null, 'mappings', 42]) {
    assert.throws(
      () => parseMappingImportDocument(input),
      (error: unknown) =>
        error instanceof MappingImportError && /mappings/.test(error.message),
    );
  }
});

test('a malformed entry is reported with its position and the field to fix', () => {
  const cases: readonly [unknown, RegExp][] = [
    [{ mappings: [{ siloCopyUrl: COPY }] }, /mapping 1[\s\S]*ownSiteUrl/],
    [{ mappings: [{ ownSiteUrl: OWN_POST }] }, /mapping 1[\s\S]*siloCopyUrl/],
    [{ mappings: [{ siloCopyUrl: '', ownSiteUrl: OWN_POST }] }, /mapping 1[\s\S]*siloCopyUrl/],
    [{ mappings: [{ siloCopyUrl: 'not a url', ownSiteUrl: OWN_POST }] }, /mapping 1[\s\S]*siloCopyUrl/],
    [
      { mappings: [{ siloCopyUrl: 'ftp://social.example/x', ownSiteUrl: OWN_POST }] },
      /mapping 1[\s\S]*siloCopyUrl/,
    ],
    [
      {
        mappings: [
          { siloCopyUrl: COPY, ownSiteUrl: OWN_POST },
          { siloCopyUrl: COPY, ownSiteUrl: 'mailto:alice@own.example' },
        ],
      },
      /mapping 2[\s\S]*ownSiteUrl/,
    ],
    [{ mappings: [null] }, /mapping 1/],
  ];
  for (const [input, pattern] of cases) {
    assert.throws(
      () => parseMappingImportDocument(input),
      (error: unknown) => error instanceof MappingImportError && pattern.test(error.message),
    );
  }
});

test('a mapping import rejects the retired mapping key with an error naming siloCopyUrl', () => {
  const cases: readonly unknown[] = [
    { mappings: [{ [RETIRED_LINK_FIELD]: COPY, ownSiteUrl: OWN_POST }] },
    [{ [RETIRED_LINK_FIELD]: COPY, ownSiteUrl: OWN_POST }],
    {
      mappings: [
        {
          siloCopyUrl: COPY,
          [RETIRED_LINK_FIELD]: 'https://social.example/@alice/retired-copy',
          ownSiteUrl: OWN_POST,
        },
      ],
    },
  ];
  for (const input of cases) {
    assert.throws(
      () => parseMappingImportDocument(input),
      (error: unknown) =>
        error instanceof MappingImportError &&
        /mapping 1/.test(error.message) &&
        error.message.includes('siloCopyUrl') &&
        error.message.includes('a retired mapping field is not accepted') &&
        !error.message.includes(RETIRED_LINK_FIELD) &&
        error.field === 'siloCopyUrl',
    );
  }
});

test('a mapping whose own-site URL is outside the configured own sites is still a structurally valid import', () => {
  // The configured own-site set lives in configuration, not the import file.
  // Target computation refuses such a mapping, so the import itself can store it.
  assert.deepEqual(
    parseMappingImportDocument({
      mappings: [{ siloCopyUrl: COPY, ownSiteUrl: 'https://stranger.example/post' }],
    }),
    [{ siloCopyUrl: COPY, ownSiteUrl: 'https://stranger.example/post' }],
  );
});
