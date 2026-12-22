import type {
  OpenApiDocument,
  OpenApiMediaType,
  OpenApiOperation,
  OpenApiSchema,
} from './openapi-types.ts';

/**
 * Deterministic schema-derived OpenAPI examples (ADR-0041).
 *
 * The static generator adds one example for every kept component schema and
 * one media-type example for every request and response body. Generation is a
 * pure function of the schema: no clock, randomness or environment input, so
 * regenerating the committed artifacts produces the same bytes.
 */

type SchemaLookup = Readonly<Record<string, OpenApiSchema>> | undefined;

function refName(ref: string): string {
  const prefix = '#/components/schemas/';
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

function isNullOnlySchema(schema: OpenApiSchema): boolean {
  if (schema.type === 'null') return true;
  if (schema.const === null) return true;
  if (schema.enum !== undefined && schema.enum.length > 0) {
    return schema.enum.every((value) => value === null);
  }
  for (const members of [schema.anyOf, schema.oneOf, schema.allOf]) {
    if (members !== undefined && members.length > 0 && members.every(isNullOnlySchema)) {
      return true;
    }
  }
  return false;
}

function stringExample(schema: OpenApiSchema): string {
  switch (schema.format) {
    case 'binary':
      return '<binary>';
    case 'date-time':
      return '2026-01-01T00:00:00.000Z';
    case 'date':
      return '2026-01-01';
    case 'email':
      return 'user@example.com';
    case 'uri':
    case 'url':
      return 'https://example.com/';
    case 'uuid':
      return '00000000-0000-4000-8000-000000000000';
    default:
      break;
  }
  const candidates = ['string', 'example', 'a', 'A', '0', '1', 'abc', 'x'];
  const pattern = typeof schema.pattern === 'string' ? schema.pattern : undefined;
  let value = 'string';
  if (pattern !== undefined) {
    let expression: RegExp | undefined;
    try {
      expression = new RegExp(pattern);
    } catch {
      expression = undefined;
    }
    if (expression !== undefined) {
      value = candidates.find((candidate) => expression.test(candidate)) ?? value;
    }
  }
  const minLength = typeof schema.minLength === 'number' ? schema.minLength : 0;
  if (value.length < minLength) value = value.padEnd(minLength, 'x');
  return value;
}

function numberExample(schema: OpenApiSchema): number {
  const minimum = typeof schema.minimum === 'number' ? schema.minimum : 1;
  return schema.type === 'integer' ? Math.ceil(minimum) : minimum;
}

/** Resolve one OpenAPI schema to a deterministic, schema-valid example value. */
export function exampleFromSchema(
  schema: OpenApiSchema | undefined,
  components: SchemaLookup,
  seen: ReadonlySet<string> = new Set(),
): unknown {
  if (schema === undefined) return {};
  if (schema.example !== undefined) return schema.example;
  if (schema.$ref !== undefined) {
    const name = refName(schema.$ref);
    const target = components?.[name];
    if (target === undefined || seen.has(name)) return {};
    return exampleFromSchema(target, components, new Set([...seen, name]));
  }
  if (schema.const !== undefined) return schema.const;
  if (schema.enum !== undefined && schema.enum.length > 0) {
    return schema.enum.find((value) => value !== null) ?? schema.enum[0];
  }
  if (schema.default !== undefined) return schema.default;
  for (const members of [schema.anyOf, schema.oneOf]) {
    if (members !== undefined && members.length > 0) {
      const chosen = members.find((member) => !isNullOnlySchema(member)) ?? members[0];
      return exampleFromSchema(chosen, components, seen);
    }
  }
  if (schema.allOf !== undefined && schema.allOf.length > 0) {
    const values = schema.allOf.map((member) =>
      exampleFromSchema(member, components, seen),
    );
    if (
      values.every(
        (value) => typeof value === 'object' && value !== null && !Array.isArray(value),
      )
    ) {
      return Object.assign({}, ...values);
    }
    return values[0];
  }
  if (schema.type === 'null') return null;
  const type =
    schema.type ??
    (schema.properties !== undefined
      ? 'object'
      : schema.items !== undefined
        ? 'array'
        : undefined);
  switch (type) {
    case 'string':
      return stringExample(schema);
    case 'number':
    case 'integer':
      return numberExample(schema);
    case 'boolean':
      return true;
    case 'array':
      return [exampleFromSchema(schema.items, components, seen)];
    case 'object': {
      const value: Record<string, unknown> = {};
      for (const [name, property] of Object.entries(schema.properties ?? {})) {
        value[name] = exampleFromSchema(property, components, seen);
      }
      return value;
    }
    default:
      return {};
  }
}

function withMediaExample(
  media: OpenApiMediaType,
  components: SchemaLookup,
): void {
  if (media.example !== undefined || media.schema === undefined) return;
  media.example = exampleFromSchema(media.schema, components);
}

function addOperationExamples(
  operation: OpenApiOperation,
  components: SchemaLookup,
): void {
  for (const media of Object.values(operation.requestBody?.content ?? {})) {
    withMediaExample(media, components);
  }
  for (const response of Object.values(operation.responses ?? {})) {
    for (const media of Object.values(response.content ?? {})) {
      withMediaExample(media, components);
    }
  }
}

/**
 * Add deterministic examples to every component schema and operation media
 * type of an assembled OpenAPI document. Existing examples are kept.
 */
export function attachSchemaExamples(document: OpenApiDocument): void {
  const schemas = document.components?.schemas;
  if (schemas !== undefined) {
    for (const [name, schema] of Object.entries(schemas)) {
      if (schema.example === undefined) {
        schema.example = exampleFromSchema(schema, schemas, new Set([name]));
      }
    }
  }
  for (const item of Object.values(document.paths ?? {})) {
    if (typeof item !== 'object' || item === null) continue;
    for (const [method, rawOperation] of Object.entries(item)) {
      if (method === 'parameters' || typeof rawOperation !== 'object' || rawOperation === null) {
        continue;
      }
      addOperationExamples(rawOperation as OpenApiOperation, schemas);
    }
  }
}
