/**
 * The host contract for extension-contributed administration pages (ADR-0042).
 *
 * An extension declares its optional admin contribution on `SiloExtension.admin`.
 * The core owns the document chrome: the Eta layout, navigation, styles, the
 * script tag, authentication and the API contract gate. The extension owns each
 * page's title, body HTML fragment and browser module entry, plus the JSON API
 * that supplies the page's data. Every admin page remains a client of the Admin
 * JSON API (ADR-0035). Browser modules may import the core admin browser
 * toolkit through the `luigi-admin-toolkit` bare specifier the shared layout
 * publishes in its import map.
 *
 * The contribution has two layers. `ExtensionAdminDeclaration` is static data:
 * pages, route declarations and schemas, with no access to runtime services.
 * `ExtensionAdmin.bind(host)` is the runtime layer: core calls it once for an
 * enabled extension to attach the handlers and preparation to the declared
 * routes. Static OpenAPI generation consumes only the declaration.
 *
 * This module is re-exported from `interface.ts`; extensions import the contract
 * from there like every other part of the extension seam.
 */

import type { FastifySchema } from 'fastify';
import type { TSchema } from '@sinclair/typebox';

import type { Pipeline } from '../core/pipeline.ts';
import type { Repository } from '../repository/interface.ts';
import type { ExtensionRegistry } from './registry.ts';

/**
 * An intentional administration failure an extension route throws to answer
 * with a public 4xx status and message. The central HTTP error policy renders
 * it in Fastify's standard error envelope and never logs it as an unexpected
 * server failure.
 */
export class AdminHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AdminHttpError';
    this.statusCode = statusCode;
  }
}

/** The core admin tabs an extension page may follow through its `after` anchor. */
export type ExtensionAdminCoreTab =
  | 'accounts'
  | 'interactions'
  | 'authors'
  | 'blocklist'
  | 'mappings'
  | 'tasks'
  | 'own-sites';

/** One extension admin page's full-document content, before the core wraps it in the layout. */
export interface ExtensionAdminPageDocument {
  /** The page title; the core renders it in the shared document title. */
  readonly title: string;
  /**
   * An HTML fragment the core places inside the admin layout's `<main>`. It
   * holds empty mount points; page data comes from the extension's JSON API.
   */
  readonly body: string;
  /**
   * The browser ES module entry, relative to the extension admin directory's
   * `client/` directory (for example `widgets.js`). The core serves it at
   * `<adminRoot>/<extensionId>/client/<client>` and names it in the layout's
   * module script tag; only entries declared by registered pages are reachable.
   * The module may import the core admin browser toolkit through the bare
   * specifier `luigi-admin-toolkit`, which the layout's import map resolves to
   * the authenticated toolkit module under the configured admin root.
   */
  readonly client: string;
}

/** One page an enabled extension contributes to the admin navigation. */
export interface ExtensionAdminPage {
  /**
   * The page id, unique within its extension. The core fixes the page address
   * to `<adminRoot>/<extensionId>/<id>`.
   */
  readonly id: string;
  /** The navigation label of this page's tab. */
  readonly label: string;
  /**
   * The core tab this page's tab follows. Absence places the tab at the end of
   * the core tabs. Pages sharing an anchor follow registry and declaration order.
   */
  readonly after?: ExtensionAdminCoreTab;
  /**
   * Render the page's title, body HTML fragment and client entry. The core
   * invokes this once while composing the admin declaration for a runtime
   * surface or for static documentation.
   */
  render(): ExtensionAdminPageDocument;
}

/** The HTTP methods an extension JSON admin route may declare. */
export type ExtensionAdminRouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** One extension admin route's request and response contract. */
export interface ExtensionAdminRouteSchema {
  /** One-line summary rendered in the generated reference. */
  readonly summary?: string;
  /** Behavior the request and response schemas cannot express. */
  readonly description?: string;
  /** Stable operation id within the generated OpenAPI document. */
  readonly operationId?: string;
  /** Extra operation tags. Core adds an `extension:<extensionId>` ownership tag. */
  readonly tags?: readonly string[];
  /** Closed query string schema. */
  readonly querystring?: TSchema;
  /** Closed path parameter schema when the route path declares parameters. */
  readonly params?: TSchema;
  /** Closed JSON request body schema; omit for a raw-body or bodyless route. */
  readonly body?: TSchema;
  /**
   * Response schemas keyed by status code or `default`. Every contractual
   * status needs a meaningful schema; the shared error envelope covers the
   * documented 400, 401 and default failures.
   */
  readonly response: Readonly<Record<string, unknown>>;
}

/** The request values one extension admin route handler reads. */
export interface ExtensionAdminRequest {
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, unknown>>;
  /** Parsed request body: the JSON body, or a Buffer for a raw-body media type. */
  body: unknown;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

/** The response operations one extension admin route handler may perform. */
export interface ExtensionAdminReply {
  /** Select the response status code. */
  code(statusCode: number): void;
  /** Set one response header. */
  header(name: string, value: string): void;
}

/** A raw request body media type parsed as a Buffer before route handling. */
export interface ExtensionAdminRawBody {
  /** The exact media type, such as `application/zip`. */
  readonly mediaType: string;
  /** The maximum compressed request body size in bytes for this media type. */
  readonly bodyLimit: number;
}

/**
 * Swagger route metadata for an operation whose raw body media type must be
 * declared to OpenAPI without attaching JSON schema validation to the bytes.
 * The running app never registers Swagger; this only shapes static docs.
 */
export type ExtensionAdminSwaggerTransform = (input: {
  readonly schema: FastifySchema;
  readonly url: string;
}) => { readonly schema: FastifySchema; readonly url: string };

/**
 * One JSON route an enabled extension contributes under its own API namespace.
 *
 * A route declaration carries only static metadata. Its handler and optional
 * pre-validation preparation belong to the extension's `bind(host)` result,
 * which core matches back to this declaration object.
 */
export interface ExtensionAdminRouteDeclaration {
  readonly method: ExtensionAdminRouteMethod;
  /**
   * Path relative to the core-fixed `/api/<extensionId>` namespace, such as
   * `/imports`. Core injects the admin API prefix and the extension's id; a
   * path that does not begin with `/`, attempts to name the top-level `/api`
   * namespace, escapes with `.` or `..` segments, or carries a query or hash
   * fails startup.
   */
  readonly path: string;
  readonly schema: ExtensionAdminRouteSchema;
  /** Maximum request body bytes for this route. */
  readonly bodyLimit?: number;
  /** Register a raw body parser for the route's media type. */
  readonly rawBody?: ExtensionAdminRawBody;
  /** Swagger metadata for a raw request body media type. */
  readonly swaggerTransform?: ExtensionAdminSwaggerTransform;
}

/**
 * The runtime behavior one extension binds to a declared route. `route` must
 * be the exact declaration object from the extension's contribution; core
 * rejects a missing, duplicate or unknown binding at startup.
 */
export interface ExtensionAdminRouteBehavior {
  readonly route: ExtensionAdminRouteDeclaration;
  /**
   * Optional pre-validation request preparation, for example accepting an
   * absent body as the schema's empty object. It runs after body parsing and
   * before schema validation.
   */
  prepare?(request: ExtensionAdminRequest): void | Promise<void>;
  /** Run the route and return its response body. */
  handler(
    request: ExtensionAdminRequest,
    reply: ExtensionAdminReply,
  ): unknown | Promise<unknown>;
}

/**
 * The static part of an extension's admin contribution. It is independent of
 * deployment settings and runtime services, so static OpenAPI generation can
 * compose the same declaration without constructing an extension instance.
 */
export interface ExtensionAdminDeclaration {
  /**
   * The extension's own admin directory on disk. Its `client/` subdirectory
   * holds the browser modules the pages declare.
   */
  readonly directory: string;
  /** The pages this extension contributes, in declaration order. */
  readonly pages: readonly ExtensionAdminPage[];
  /** The JSON routes this extension declares under its API namespace. */
  readonly routes: readonly ExtensionAdminRouteDeclaration[];
  /** Reusable TypeBox component schemas referenced by route schemas. */
  readonly schemas: readonly TSchema[];
}

/** The services and context core hands to an extension's admin runtime binding. */
export interface ExtensionAdminRuntimeHost {
  /** The registry key; core uses it as the route namespace segment. */
  readonly extensionId: string;
  /** The configured administration root, including any public base path. */
  readonly adminRoot: string;
  /** The running pipeline admin handlers may use, such as shared import operations. */
  readonly pipeline: Pipeline;
  /** The repository admin handlers may read. */
  readonly repository: Repository;
  /** The registry of enabled extensions. */
  readonly registry: ExtensionRegistry;
  /** The canonical own-site domains from configuration. */
  readonly ownSites: readonly string[];
  /** The clock the admin surface uses for process-local preview lifetimes. */
  now(): Date;
}

/** An extension's optional admin contribution, present for enabled extensions only. */
export interface ExtensionAdmin {
  /** Pages, routes and schemas as static data, shared with static docs. */
  readonly declaration: ExtensionAdminDeclaration;
  /**
   * Attach runtime behavior to this extension's declared routes. Core invokes
   * it once while building a runtime admin surface, for enabled extensions
   * whose declaration has routes, and matches every returned `route` to the
   * declaration object. Static documentation generation never calls it.
   */
  bind?(host: ExtensionAdminRuntimeHost): readonly ExtensionAdminRouteBehavior[];
}
