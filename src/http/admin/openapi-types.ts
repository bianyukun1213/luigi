/**
 * The minimal structural OpenAPI types the static generator and its Markdown
 * renderer read. They follow the OpenAPI 3.0 document `@fastify/swagger`
 * produces from Fastify route schemas.
 */

export interface OpenApiSchema {
  $ref?: string;
  type?: string;
  format?: string;
  pattern?: string;
  default?: unknown;
  example?: unknown;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  title?: string;
  description?: string;
  nullable?: boolean;
  enum?: readonly unknown[];
  const?: unknown;
  anyOf?: readonly OpenApiSchema[];
  oneOf?: readonly OpenApiSchema[];
  allOf?: readonly OpenApiSchema[];
  items?: OpenApiSchema;
  properties?: Readonly<Record<string, OpenApiSchema>>;
  required?: readonly string[];
  additionalProperties?: boolean | OpenApiSchema;
  [key: string]: unknown;
}

export interface OpenApiMediaType {
  schema?: OpenApiSchema;
  example?: unknown;
  [key: string]: unknown;
}

export interface OpenApiParameter {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
  schema?: OpenApiSchema;
  [key: string]: unknown;
}

export interface OpenApiRequestBody {
  description?: string;
  required?: boolean;
  content?: Readonly<Record<string, OpenApiMediaType>>;
  [key: string]: unknown;
}

export interface OpenApiHeader {
  description?: string;
  schema?: OpenApiSchema;
  [key: string]: unknown;
}

export interface OpenApiResponse {
  description?: string;
  headers?: Readonly<Record<string, OpenApiHeader>>;
  content?: Readonly<Record<string, OpenApiMediaType>>;
  [key: string]: unknown;
}

export interface OpenApiOperation {
  tags?: readonly string[];
  summary?: string;
  description?: string;
  operationId?: string;
  deprecated?: boolean;
  parameters?: readonly OpenApiParameter[];
  requestBody?: OpenApiRequestBody;
  responses?: Record<string, OpenApiResponse>;
  security?: ReadonlyArray<Readonly<Record<string, readonly string[]>>>;
  [key: string]: unknown;
}

export interface OpenApiSecurityScheme {
  type?: string;
  in?: string;
  name?: string;
  scheme?: string;
  bearerFormat?: string;
  description?: string;
  [key: string]: unknown;
}

export interface OpenApiInfo {
  title: string;
  version: string;
  description?: string;
  [key: string]: unknown;
}

export interface OpenApiComponents {
  schemas?: Record<string, OpenApiSchema>;
  securitySchemes?: Record<string, OpenApiSecurityScheme>;
  [key: string]: unknown;
}

export interface OpenApiDocument {
  openapi: string;
  info: OpenApiInfo;
  paths?: Record<string, Record<string, unknown>>;
  components?: OpenApiComponents;
  security?: ReadonlyArray<Readonly<Record<string, readonly string[]>>>;
  tags?: ReadonlyArray<{ name: string; description?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}
