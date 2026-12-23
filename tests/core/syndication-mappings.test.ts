import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RETIRED_LINK_FIELD } from '../support/fixtures/retired-vocabulary.ts';
import {
  MappingImportError,
  parseMappingImportDocument,
  parseMappingImportText,
} from '../../src/core/syndication-mappings.ts';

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
    [{ mappings: [{ siloCopyUrl: ' \t ', ownSiteUrl: OWN_POST }] }, /mapping 1[\s\S]*siloCopyUrl/],
    [{ mappings: [{ siloCopyUrl: 'not a url', ownSiteUrl: OWN_POST }] }, /mapping 1[\s\S]*siloCopyUrl/],
    [{ mappings: [{ siloCopyUrl: COPY, ownSiteUrl: '/posts/1' }] }, /mapping 1[\s\S]*ownSiteUrl/],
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

test('a mapping import rejects unknown entry fields, including the retired key, with the entry position', () => {
  const cases: readonly { readonly input: unknown; readonly field: string; readonly index?: number }[] = [
    {
      input: { mappings: [{ [RETIRED_LINK_FIELD]: COPY, ownSiteUrl: OWN_POST }] },
      field: RETIRED_LINK_FIELD,
    },
    {
      input: [{ [RETIRED_LINK_FIELD]: COPY, ownSiteUrl: OWN_POST }],
      field: RETIRED_LINK_FIELD,
    },
    {
      input: {
        mappings: [
          {
            siloCopyUrl: COPY,
            [RETIRED_LINK_FIELD]: 'https://social.example/@alice/retired-copy',
            ownSiteUrl: OWN_POST,
          },
        ],
      },
      field: RETIRED_LINK_FIELD,
    },
    {
      input: { mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST, note: 'extra' }] },
      field: 'note',
    },
    {
      input: [
        { siloCopyUrl: COPY, ownSiteUrl: OWN_POST },
        { siloCopyUrl: COPY, ownSiteUrl: OWN_POST, [RETIRED_LINK_FIELD]: COPY },
      ],
      field: RETIRED_LINK_FIELD,
      index: 2,
    },
  ];
  for (const { input, field, index = 1 } of cases) {
    assert.throws(
      () => parseMappingImportDocument(input),
      (error: unknown) =>
        error instanceof MappingImportError &&
        error.index === index &&
        error.field === field &&
        error.message.includes(`mapping ${index}`) &&
        /unknown field/i.test(error.message) &&
        error.message.includes(field) &&
        !error.message.includes('a retired mapping field is not accepted'),
    );
  }
});

test('a mapping import rejects any top-level field other than mappings', () => {
  const cases: readonly Record<string, unknown>[] = [
    { mappings: [], comment: 'extra' },
    { mappings: [{ siloCopyUrl: COPY, ownSiteUrl: OWN_POST }], [RETIRED_LINK_FIELD]: COPY },
    { comment: 'extra' },
    { mappings: [], note: 'extra', other: true },
  ];
  for (const input of cases) {
    assert.throws(
      () => parseMappingImportDocument(input),
      (error: unknown) =>
        error instanceof MappingImportError &&
        error.field !== undefined &&
        Object.hasOwn(input, error.field) &&
        error.field !== 'mappings' &&
        /unknown field/i.test(error.message) &&
        error.message.includes(error.field) &&
        /mappings/.test(error.message),
    );
  }
});

test('a mapping import accepts an empty object document and an empty bare array', () => {
  assert.deepEqual(parseMappingImportDocument({ mappings: [] }), []);
  assert.deepEqual(parseMappingImportDocument([]), []);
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
