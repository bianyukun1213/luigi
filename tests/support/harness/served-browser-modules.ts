import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

import type { FastifyInstance } from 'fastify';

import { attributeOf, elementsOfTag, textOf } from '../assertions/html-dom.ts';
import { moduleImportSpecifiers } from '../assertions/module-import-specifiers.ts';

/**
 * Load the browser module graph an administered page actually serves.
 *
 * The page HTML supplies the entry module's `src` and the import map that
 * resolves its bare specifiers. Every module is fetched through the real
 * Fastify routes with the supplied admin credential, then the native Node ESM
 * loader executes those fetched bytes. This exercises URL resolution and
 * authentication the way a same-origin browser does, while the existing fake
 * DOM keeps the behavior tests fast and deterministic.
 */

const FAKE_ORIGIN = 'http://admin.test';
let nextScheme = 0;

interface AdminImportMap {
  readonly imports: Readonly<Record<string, string>>;
}

export interface ServedAdminPageClientOptions {
  readonly app: FastifyInstance;
  readonly headers: Readonly<Record<string, string>>;
  readonly pageUrl: string;
}

function parseImportMap(html: string): AdminImportMap {
  const importMaps = elementsOfTag(html, 'script').filter(
    (element) => attributeOf(element, 'type') === 'importmap',
  );
  assert.equal(importMaps.length, 1, 'the admin page publishes exactly one import map');
  const raw: unknown = JSON.parse(textOf(importMaps[0]!));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('the admin import map is not a JSON object');
  }
  const imports: unknown = (raw as { imports?: unknown }).imports;
  if (typeof imports !== 'object' || imports === null || Array.isArray(imports)) {
    throw new Error('the admin import map has no imports object');
  }
  const resolved: Record<string, string> = {};
  for (const [specifier, target] of Object.entries(imports)) {
    if (typeof target !== 'string') {
      throw new Error(`the admin import map target for ${specifier} is not a string`);
    }
    resolved[specifier] = target;
  }
  return { imports: resolved };
}

function servedPath(
  specifier: string,
  parentPath: string,
  pageUrl: URL,
  importMap: AdminImportMap,
): string {
  let resolved: URL;
  if (specifier.startsWith('.') || specifier.startsWith('/')) {
    resolved = new URL(specifier, `${FAKE_ORIGIN}${parentPath}`);
  } else {
    const target = importMap.imports[specifier];
    if (target === undefined) {
      throw new Error(
        `browser module ${parentPath} imports ${JSON.stringify(specifier)}, which the admin import map does not publish`,
      );
    }
    resolved = new URL(target, pageUrl);
  }
  if (resolved.origin !== pageUrl.origin) {
    throw new Error(`browser module ${parentPath} imports ${specifier} outside the admin origin`);
  }
  return `${resolved.pathname}${resolved.search}`;
}

export async function loadServedAdminPageClient<T>(options: ServedAdminPageClientOptions): Promise<T> {
  const pageUrl = new URL(options.pageUrl, FAKE_ORIGIN);
  const page = await options.app.inject({
    method: 'GET',
    url: options.pageUrl,
    headers: options.headers,
  });
  assert.equal(
    page.statusCode,
    200,
    `the administered page ${options.pageUrl} responds 200 (got ${page.statusCode})`,
  );
  assert.match(
    String(page.headers['content-type'] ?? ''),
    /^text\/html; charset=utf-8$/,
    'the loaded document is the admin HTML page',
  );

  const importMap = parseImportMap(page.body);
  const moduleScripts = elementsOfTag(page.body, 'script').filter(
    (element) => attributeOf(element, 'type') === 'module' && attributeOf(element, 'src') !== undefined,
  );
  assert.equal(moduleScripts.length, 1, 'the admin page names one browser module entry');
  const entryAttribute = attributeOf(moduleScripts[0]!, 'src');
  assert.ok(entryAttribute !== undefined);
  const entry = new URL(entryAttribute, pageUrl);
  assert.equal(entry.origin, pageUrl.origin, 'the page client stays on the admin origin');
  const entryPath = `${entry.pathname}${entry.search}`;

  const sources = new Map<string, string>();
  const pending = [entryPath];
  while (pending.length > 0) {
    const path = pending.pop()!;
    if (sources.has(path)) continue;
    const response = await options.app.inject({
      method: 'GET',
      url: path,
      headers: options.headers,
    });
    assert.equal(
      response.statusCode,
      200,
      `browser module ${path} responds 200 (got ${response.statusCode})`,
    );
    assert.match(
      String(response.headers['content-type'] ?? ''),
      /^text\/javascript; charset=utf-8$/,
      `browser module ${path} is served as JavaScript`,
    );
    sources.set(path, response.body);
    for (const specifier of moduleImportSpecifiers(response.body)) {
      const dependency = servedPath(specifier, path, pageUrl, importMap);
      if (!sources.has(dependency)) pending.push(dependency);
    }
  }

  const scheme = `luigi-admin-served-${++nextScheme}:`;
  const entryUrl = `${scheme}${entryPath}`;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === undefined || !context.parentURL.startsWith(scheme)) {
        return nextResolve(specifier, context);
      }
      const parentPath = context.parentURL.slice(scheme.length);
      const target = servedPath(specifier, parentPath, pageUrl, importMap);
      assert.ok(
        sources.has(target),
        `resolved browser module ${target} was fetched before execution`,
      );
      return { url: `${scheme}${target}`, shortCircuit: true };
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(scheme)) return nextLoad(url, context);
      const source = sources.get(url.slice(scheme.length));
      assert.ok(source !== undefined, `browser module ${url} has fetched source`);
      return { format: 'module', source, shortCircuit: true };
    },
  });
  try {
    return (await import(entryUrl)) as T;
  } finally {
    hooks.deregister();
  }
}
