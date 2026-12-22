import type {
  OpenApiDocument,
  OpenApiHeader,
  OpenApiMediaType,
  OpenApiOperation,
  OpenApiParameter,
  OpenApiRequestBody,
  OpenApiResponse,
  OpenApiSchema,
  OpenApiSecurityScheme,
} from './openapi-types.ts';

/**
 * Deterministic Markdown reference generated from the OpenAPI document.
 *
 * The generated reference owns mechanical facts: methods, paths, parameters,
 * request and response fields, types, optionality, status codes, the shared
 * error envelope and authentication schemes. Behavior rules that schemas
 * cannot express stay in `contracts/admin-json-api/behavior.md`.
 */

const GENERATED_NOTICE =
  '<!-- Generated from the Admin JSON API route schemas by `npm run openapi`. Do not edit by hand. -->';

const HTTP_METHOD_ORDER = [
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
  'trace',
] as const;

function refName(ref: string): string {
  const prefix = '#/components/schemas/';
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function code(text: string): string {
  return `\`${text.replace(/`/g, "'")}\``;
}

function schemaConstraints(schema: OpenApiSchema | undefined): string {
  if (schema === undefined || schema.$ref !== undefined) return '';
  const parts: string[] = [];
  const add = (label: string, value: unknown): void => {
    if (value !== undefined) parts.push(`${label}: ${code(String(value))}`);
  };
  add('format', schema.format);
  add('pattern', schema.pattern);
  add(
    'default',
    schema.default === undefined ? undefined : JSON.stringify(schema.default),
  );
  add('minLength', schema.minLength);
  add('maxLength', schema.maxLength);
  add('minimum', schema.minimum);
  add('maximum', schema.maximum);
  add('minItems', schema.minItems);
  add('maxItems', schema.maxItems);
  return parts.join(', ');
}

function renderSchemaType(
  schema: OpenApiSchema | undefined,
  components: Readonly<Record<string, OpenApiSchema>> | undefined,
  depth = 0,
): string {
  if (schema === undefined) return 'unknown';
  if (schema.$ref !== undefined) return refName(schema.$ref);
  if (depth > 8) return schema.type ?? 'object';

  if (schema.anyOf !== undefined && schema.anyOf.length > 0) {
    return schema.anyOf
      .map((member) => renderSchemaType(member, components, depth + 1))
      .join(' | ');
  }
  if (schema.oneOf !== undefined && schema.oneOf.length > 0) {
    return schema.oneOf
      .map((member) => renderSchemaType(member, components, depth + 1))
      .join(' | ');
  }
  if (schema.allOf !== undefined && schema.allOf.length > 0) {
    return schema.allOf
      .map((member) => renderSchemaType(member, components, depth + 1))
      .join(' & ');
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum !== undefined) {
    const values = schema.enum.map((value) => JSON.stringify(value));
    if (schema.nullable === true && !schema.enum.includes(null)) values.push('null');
    return values.join(' | ');
  }

  let base: string;
  switch (schema.type) {
    case 'array':
      base = `Array<${renderSchemaType(schema.items, components, depth + 1)}>`;
      break;
    case 'object':
      if (schema.properties !== undefined && Object.keys(schema.properties).length > 0) {
        const required = new Set(schema.required ?? []);
        const fields = Object.entries(schema.properties).map(
          ([name, property]) =>
            `${name}${required.has(name) ? '' : '?'}: ${renderSchemaType(property, components, depth + 1)}`,
        );
        base = `{ ${fields.join('; ')} }`;
      } else if (
        typeof schema.additionalProperties === 'object' &&
        schema.additionalProperties !== null
      ) {
        base = `Record<string, ${renderSchemaType(schema.additionalProperties, components, depth + 1)}>`;
      } else if (schema.additionalProperties === true) {
        base = 'object (additional properties allowed)';
      } else {
        base = 'object';
      }
      break;
    case 'string':
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      base = schema.type;
      break;
    default:
      base = 'unknown';
  }
  return schema.nullable === true ? `${base} | null` : base;
}

function schemaTypeLine(
  schema: OpenApiSchema | undefined,
  components: Readonly<Record<string, OpenApiSchema>> | undefined,
): string {
  if (schema === undefined) return 'No schema is declared.';
  if (schema.$ref !== undefined) return `Schema: ${code(refName(schema.$ref))}.`;
  const constraints = schemaConstraints(schema);
  const suffix = constraints.length > 0 ? ` Constraints: ${constraints}.` : '';
  return `Type: ${code(renderSchemaType(schema, components))}.${suffix}`;
}

function renderExample(lines: string[], value: unknown): void {
  lines.push('Example:');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(value, null, 2));
  lines.push('```');
  lines.push('');
}

function renderFieldTable(
  lines: string[],
  schema: OpenApiSchema,
  components: Readonly<Record<string, OpenApiSchema>> | undefined,
): boolean {
  const properties = schema.properties;
  if (properties === undefined || Object.keys(properties).length === 0) return false;
  const required = new Set(schema.required ?? []);
  lines.push('| Field | Type | Required | Constraints | Description |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const [name, property] of Object.entries(properties)) {
    lines.push(
      `| ${code(name)} | ${code(cell(renderSchemaType(property, components)))} | ` +
        `${required.has(name) ? 'yes' : 'no'} | ${cell(schemaConstraints(property))} | ` +
        `${cell(property.description ?? '')} |`,
    );
  }
  return true;
}

function renderSchemaDetails(
  lines: string[],
  schema: OpenApiSchema | undefined,
  components: Readonly<Record<string, OpenApiSchema>> | undefined,
): void {
  if (schema?.$ref !== undefined) {
    lines.push(
      `Schema: ${code(refName(schema.$ref))} (see [Schemas](#schemas)).`,
    );
    return;
  }
  if (schema !== undefined && renderFieldTable(lines, schema, components)) {
    return;
  }
  lines.push(schemaTypeLine(schema, components));
}

function renderParameters(
  lines: string[],
  parameters: readonly OpenApiParameter[],
  components: Readonly<Record<string, OpenApiSchema>> | undefined,
): void {
  if (parameters.length === 0) return;
  lines.push('#### Parameters');
  lines.push('');
  lines.push('| Name | In | Required | Type | Constraints | Description |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const parameter of parameters) {
    const required = parameter.required ?? parameter.in === 'path';
    lines.push(
      `| ${code(parameter.name)} | ${cell(parameter.in)} | ${required ? 'yes' : 'no'} | ` +
        `${code(cell(renderSchemaType(parameter.schema, components)))} | ` +
        `${cell(schemaConstraints(parameter.schema))} | ${cell(parameter.description ?? '')} |`,
    );
  }
  lines.push('');
}

function renderMediaTypes(
  lines: string[],
  content: Readonly<Record<string, OpenApiMediaType>> | undefined,
  components: Readonly<Record<string, OpenApiSchema>> | undefined,
): void {
  if (content === undefined || Object.keys(content).length === 0) {
    lines.push('No body.');
    return;
  }
  for (const [mediaType, media] of Object.entries(content)) {
    lines.push(`${code(mediaType)}`);
    lines.push('');
    renderSchemaDetails(lines, media.schema, components);
    lines.push('');
    if (media.example !== undefined && media.schema?.$ref === undefined) {
      renderExample(lines, media.example);
    }
  }
}

function renderRequestBody(
  lines: string[],
  requestBody: OpenApiRequestBody,
  components: Readonly<Record<string, OpenApiSchema>> | undefined,
): void {
  lines.push('#### Request body');
  lines.push('');
  if (requestBody.description !== undefined && requestBody.description.length > 0) {
    lines.push(requestBody.description);
    lines.push('');
  }
  lines.push(requestBody.required === true ? 'Required.' : 'Optional.');
  lines.push('');
  renderMediaTypes(lines, requestBody.content, components);
}

function statusOrder(status: string): number {
  if (status === 'default') return Number.MAX_SAFE_INTEGER;
  const numeric = Number(status);
  return Number.isNaN(numeric) ? Number.MAX_SAFE_INTEGER - 1 : numeric;
}

function renderResponseHeaders(
  lines: string[],
  headers: Readonly<Record<string, OpenApiHeader>> | undefined,
  components: Readonly<Record<string, OpenApiSchema>> | undefined,
): void {
  if (headers === undefined) return;
  const entries = Object.entries(headers).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  if (entries.length === 0) return;
  lines.push('Response headers:');
  lines.push('');
  lines.push('| Name | Type | Description |');
  lines.push('| --- | --- | --- |');
  for (const [name, header] of entries) {
    lines.push(
      `| ${code(name)} | ${code(cell(renderSchemaType(header.schema, components)))} | ` +
        `${cell(header.description ?? '')} |`,
    );
  }
  lines.push('');
}

function renderResponses(
  lines: string[],
  responses: Readonly<Record<string, OpenApiResponse>> | undefined,
  components: Readonly<Record<string, OpenApiSchema>> | undefined,
): void {
  lines.push('#### Responses');
  lines.push('');
  const entries = Object.entries(responses ?? {}).sort(
    ([left], [right]) => statusOrder(left) - statusOrder(right),
  );
  for (const [status, response] of entries) {
    const description = response.description ?? 'Response';
    lines.push(`##### ${code(status)} ${description}`);
    lines.push('');
    renderResponseHeaders(lines, response.headers, components);
    renderMediaTypes(lines, response.content, components);
  }
}

function securitySchemeSummary(scheme: OpenApiSecurityScheme | undefined): string {
  if (scheme === undefined) return 'Unknown security scheme.';
  let summary: string;
  if (scheme.type === 'apiKey') {
    summary = `API key in ${scheme.in ?? 'header'} ${code(scheme.name ?? '')}`;
  } else if (scheme.type === 'http') {
    summary = `HTTP ${code(scheme.scheme ?? '')}`;
  } else {
    summary = scheme.type ?? 'Security scheme';
  }
  if (scheme.description !== undefined && scheme.description.length > 0) {
    return `${summary}. ${scheme.description}`;
  }
  return `${summary}.`;
}

function renderAuthentication(lines: string[], document: OpenApiDocument): void {
  const schemes = document.components?.securitySchemes;
  if (schemes === undefined || Object.keys(schemes).length === 0) return;
  lines.push('## Authentication');
  lines.push('');
  const alternatives = document.security;
  if (alternatives !== undefined && alternatives.length > 0) {
    lines.push('Every operation accepts one of these credentials:');
    lines.push('');
    const names = new Set<string>();
    for (const alternative of alternatives) {
      for (const name of Object.keys(alternative)) names.add(name);
    }
    for (const name of Object.keys(schemes)) {
      if (names.size > 0 && !names.has(name)) continue;
      lines.push(`- ${code(name)}: ${securitySchemeSummary(schemes[name])}`);
    }
  } else {
    for (const [name, scheme] of Object.entries(schemes)) {
      lines.push(`- ${code(name)}: ${securitySchemeSummary(scheme)}`);
    }
  }
  lines.push('');
}

function renderSchemas(lines: string[], document: OpenApiDocument): void {
  const schemas = document.components?.schemas;
  if (schemas === undefined || Object.keys(schemas).length === 0) return;
  const components = schemas;
  lines.push('## Schemas');
  lines.push('');
  const entries = Object.entries(schemas).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  for (const [name, schema] of entries) {
    lines.push(`### ${code(name)}`);
    lines.push('');
    if (schema.description !== undefined && schema.description.length > 0) {
      lines.push(schema.description);
      lines.push('');
    }
    if (renderFieldTable(lines, schema, components)) {
      lines.push('');
    } else {
      lines.push(schemaTypeLine(schema, components));
      lines.push('');
    }
    if (schema.example !== undefined) {
      renderExample(lines, schema.example);
    }
  }
}

function renderOperations(lines: string[], document: OpenApiDocument): void {
  lines.push('## Operations');
  lines.push('');
  const components = document.components?.schemas;
  const paths = document.paths ?? {};
  const sortedPaths = Object.keys(paths).sort((left, right) => left.localeCompare(right));
  for (const path of sortedPaths) {
    const item = paths[path];
    if (item === undefined) continue;
    const operations: Array<[string, OpenApiOperation]> = [];
    for (const method of HTTP_METHOD_ORDER) {
      const operation = item[method];
      if (operation !== undefined && typeof operation === 'object' && operation !== null) {
        operations.push([method, operation as OpenApiOperation]);
      }
    }
    for (const method of Object.keys(item)) {
      if ((HTTP_METHOD_ORDER as readonly string[]).includes(method)) continue;
      if (method === 'parameters') continue;
      const operation = item[method];
      if (operation !== undefined && typeof operation === 'object' && operation !== null) {
        operations.push([method, operation as OpenApiOperation]);
      }
    }

    for (const [method, operation] of operations) {
      lines.push(`### ${code(`${method.toUpperCase()} ${path}`)}`);
      lines.push('');
      if (operation.summary !== undefined && operation.summary.length > 0) {
        lines.push(`**${operation.summary}**`);
        lines.push('');
      }
      if (operation.description !== undefined && operation.description.length > 0) {
        lines.push(operation.description);
        lines.push('');
      }
      const metadata: string[] = [];
      if (operation.operationId !== undefined) {
        metadata.push(`Operation ID: ${code(operation.operationId)}`);
      }
      if (operation.tags !== undefined && operation.tags.length > 0) {
        metadata.push(`Tags: ${operation.tags.map((tag) => code(tag)).join(', ')}`);
      }
      if (operation.deprecated === true) metadata.push('Deprecated');
      if (metadata.length > 0) {
        lines.push(metadata.join(' · '));
        lines.push('');
      }

      const pathParameters = Array.isArray(item['parameters'])
        ? (item['parameters'] as OpenApiParameter[])
        : [];
      const parameters = [...pathParameters, ...(operation.parameters ?? [])];
      renderParameters(lines, parameters, components);
      if (operation.requestBody !== undefined) {
        renderRequestBody(lines, operation.requestBody, components);
      }
      renderResponses(lines, operation.responses, components);
    }
  }
}

/** Render the generated Markdown reference for one OpenAPI document. */
export function renderAdminApiReference(document: OpenApiDocument): string {
  const lines: string[] = [];
  lines.push(GENERATED_NOTICE);
  lines.push('');
  lines.push(`# ${document.info.title} reference`);
  lines.push('');
  if (document.info.description !== undefined && document.info.description.length > 0) {
    lines.push(document.info.description);
    lines.push('');
  }
  renderAuthentication(lines, document);
  renderSchemas(lines, document);
  renderOperations(lines, document);
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}
