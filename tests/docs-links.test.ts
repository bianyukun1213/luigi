import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractMarkdownLinks } from './support/assertions/admin-doc-link-check.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface LocalLink {
  readonly source: string;
  readonly line: number;
  readonly href: string;
  readonly file: string;
  readonly fragment: string | undefined;
}

/** Read tracked Markdown only, so ignored local notes never fail the check. */
function trackedMarkdownFiles(): string[] {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return output.split('\0').filter((file) => file !== '' && /\.md$/i.test(file));
}

function isInsideRepository(file: string): boolean {
  const path = relative(ROOT, file);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/** Resolve every local inline Markdown link against the tracked source tree. */
function localMarkdownLinks(): { links: LocalLink[]; errors: string[] } {
  const links: LocalLink[] = [];
  const errors: string[] = [];

  for (const source of trackedMarkdownFiles()) {
    const sourceFile = resolve(ROOT, source);
    const markdown = readFileSync(sourceFile, 'utf8');
    for (const link of extractMarkdownLinks(markdown)) {
      const href = link.href.trim();
      if (/^(?:[A-Za-z][A-Za-z0-9+.-]*:|\/\/)/.test(href)) continue;

      const location = `${source}:${link.line}`;
      const hashIndex = href.indexOf('#');
      const beforeFragment = hashIndex === -1 ? href : href.slice(0, hashIndex);
      const rawFragment = hashIndex === -1 ? undefined : href.slice(hashIndex + 1);
      const queryIndex = beforeFragment.indexOf('?');
      const rawPath = queryIndex === -1 ? beforeFragment : beforeFragment.slice(0, queryIndex);

      let decodedPath: string;
      let fragment: string | undefined;
      try {
        decodedPath = decodeURIComponent(rawPath);
        fragment = rawFragment === undefined ? undefined : decodeURIComponent(rawFragment);
      } catch {
        errors.push(`${location}: link contains malformed percent-encoding: ${href}`);
        continue;
      }

      if (decodedPath.startsWith('/')) {
        errors.push(`${location}: local link must be relative to the Markdown file: ${href}`);
        continue;
      }

      const file =
        decodedPath === '' ? sourceFile : resolve(dirname(sourceFile), decodedPath);
      if (!isInsideRepository(file)) {
        errors.push(`${location}: link escapes the repository: ${href}`);
        continue;
      }

      links.push({ source, line: link.line, href, file, fragment });
    }
  }

  return { links, errors };
}

function plainHeadingText(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`+/g, '')
    .replace(/\*\*|__|~~/g, '')
    .replace(/\\([\\`*{}[\]()#+\-.!_>])/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** GitHub-style anchors: lowercase, punctuation removed, spaces become hyphens. */
function githubSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\x00-\x7F]/g, (character) =>
      /[A-Za-z0-9 _-]/.test(character) ? character : '',
    )
    .replace(/\p{P}/gu, (character) =>
      character === '-' || character === '_' ? character : '',
    )
    .replace(/ /g, '-');
}

/**
 * Collect the anchors GitHub generates for ATX headings. Repeated headings get
 * the -1, -2 suffixes, which the generated Admin API reference relies on.
 */
function headingSlugs(file: string): Set<string> {
  const slugs = new Set<string>();
  const suffixes = new Map<string, number>();
  let fence: { char: string; length: number } | undefined;

  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== undefined) {
      if (
        fenceMatch !== null &&
        fenceMatch[1]?.[0] === fence.char &&
        fenceMatch[1].length >= fence.length
      ) {
        fence = undefined;
      }
      continue;
    }
    if (fenceMatch !== null) {
      fence = { char: fenceMatch[1]?.[0] ?? '`', length: fenceMatch[1]?.length ?? 3 };
      continue;
    }

    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (heading === null) continue;
    const text = (heading[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
    const base = githubSlug(plainHeadingText(text));
    let suffix = suffixes.get(base) ?? 0;
    let slug = base;
    while (slugs.has(slug)) {
      suffix += 1;
      slug = `${base}-${suffix}`;
    }
    suffixes.set(base, suffix);
    slugs.add(slug);
  }

  return slugs;
}

test('every relative Markdown link resolves to a path inside the repository', () => {
  const { links, errors } = localMarkdownLinks();
  for (const link of links) {
    if (!existsSync(link.file)) {
      errors.push(`${link.source}:${link.line}: link target does not exist: ${link.href}`);
    }
  }
  assert.ok(links.length > 0, 'tracked Markdown contains relative links');
  assert.deepEqual(errors, [], errors.join('\n'));
});

test('every local Markdown heading fragment resolves to a heading anchor', () => {
  const { links } = localMarkdownLinks();
  const cachedSlugs = new Map<string, Set<string>>();
  const errors: string[] = [];

  for (const link of links) {
    if (!link.fragment) continue;
    if (!existsSync(link.file) || !statSync(link.file).isFile() || !/\.md$/i.test(link.file)) {
      continue;
    }
    let slugs = cachedSlugs.get(link.file);
    if (slugs === undefined) {
      slugs = headingSlugs(link.file);
      cachedSlugs.set(link.file, slugs);
    }
    if (!slugs.has(link.fragment)) {
      errors.push(
        `${link.source}:${link.line}: heading anchor #${link.fragment} is missing from ${relative(ROOT, link.file)}`,
      );
    }
  }

  assert.deepEqual(errors, [], errors.join('\n'));
});
