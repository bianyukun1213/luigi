import { test } from 'node:test';
import assert from 'node:assert/strict';

import { exampleFromSchema } from '../../../src/http/admin/openapi-examples.ts';
import type { OpenApiSchema } from '../../../src/http/admin/openapi-types.ts';

/**
 * Deterministic schema-to-example generation for the static OpenAPI document:
 * refs, objects, arrays, unions, enums, consts, patterns and formats all
 * resolve to schema-valid fixed values.
 */

const components: Record<string, OpenApiSchema> = {
  Identifier: { type: 'string', pattern: '\\S' },
  Thing: {
    type: 'object',
    required: ['id', 'state'],
    additionalProperties: false,
    properties: {
      id: { $ref: '#/components/schemas/Identifier' },
      state: { enum: ['ready', 'failed'] },
      note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    },
  },
  Nullable: { anyOf: [{ type: 'null' }, { type: 'string' }] },
  Fixed: { const: 'fixed' },
  Self: { $ref: '#/components/schemas/Self' },
};

test('example generation resolves refs, optional fields, enums and nullable unions deterministically', () => {
  assert.deepEqual(exampleFromSchema({ $ref: '#/components/schemas/Thing' }, components), {
    id: 'string',
    state: 'ready',
    note: 'string',
  });
  assert.equal(exampleFromSchema({ $ref: '#/components/schemas/Nullable' }, components), 'string');
  assert.equal(exampleFromSchema({ anyOf: [{ type: 'null' }, { type: 'string' }] }, components), 'string');
  assert.equal(exampleFromSchema({ $ref: '#/components/schemas/Fixed' }, components), 'fixed');
  assert.equal(exampleFromSchema({ enum: [null, 'second'] }, components), 'second');
  assert.equal(exampleFromSchema({ type: 'string', nullable: true }, components), 'string');
  assert.deepEqual(exampleFromSchema({ $ref: '#/components/schemas/Self' }, components), {});
  assert.deepEqual(exampleFromSchema({ $ref: '#/components/schemas/Missing' }, components), {});
});

test('example generation respects arrays, allOf objects, patterns and binary formats', () => {
  assert.deepEqual(
    exampleFromSchema(
      { type: 'array', items: { $ref: '#/components/schemas/Thing' } },
      components,
    ),
    [{ id: 'string', state: 'ready', note: 'string' }],
  );
  assert.deepEqual(
    exampleFromSchema(
      {
        allOf: [
          { type: 'object', properties: { first: { type: 'string' } } },
          { type: 'object', properties: { second: { type: 'boolean' } } },
        ],
      },
      components,
    ),
    { first: 'string', second: true },
  );
  assert.equal(exampleFromSchema({ type: 'string', pattern: '^a+$' }, components), 'a');
  assert.equal(
    exampleFromSchema({ type: 'string', pattern: '^\\d{4}$' }, components),
    'string',
    'an unsatisfiable candidate list still stays deterministic and a string',
  );
  assert.equal(exampleFromSchema({ type: 'string', format: 'binary' }, components), '<binary>');
  assert.equal(exampleFromSchema({ type: 'integer' }, components), 1);
  assert.equal(exampleFromSchema({ type: 'integer', minimum: 5 }, components), 5);
  assert.equal(exampleFromSchema({ type: 'boolean' }, components), true);
  assert.deepEqual(exampleFromSchema(undefined, components), {});
});
