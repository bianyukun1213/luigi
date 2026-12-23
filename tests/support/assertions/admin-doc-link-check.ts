/**
 * Pure checks for the Admin JSON API behavior document (issue #80, ADR-0041).
 *
 * The document keeps prose rules that route schemas cannot express and links
 * each rule to the exact test titles that prove it. These helpers read only
 * Markdown text and the referenced test sources; they import no application
 * module. The test file around them feeds the live documents into the same
 * functions used by the synthetic negative cases.
 */

export interface MarkdownLink {
  readonly text: string;
  readonly href: string;
  /** 1-based line in the Markdown source. */
  readonly line: number;
}

export interface BehaviorRule {
  readonly line: number;
  readonly text: string;
  readonly tests: readonly MarkdownLink[];
}

export interface DocCheckEnvironment {
  /** Read a path relative to the directory of the Markdown being checked. */
  readText(href: string): string | undefined;
  /** Whether a file path relative to the Markdown directory exists. */
  exists(href: string): boolean;
}

const TEST_CALL = /^[ \t]*(?:test|it)(?:\.[A-Za-z]+)?\s*\(/gm;
const INLINE_LINK =
  /\[((?:\\.|`+[^`\n]*?`+|[^\[\]`\\])*)\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g;

/** Remove one Markdown code-span wrapper from link text, when present. */
function linkText(raw: string): string {
  let text = raw.trim();
  const opening = /^(`+)/.exec(text)?.[1];
  if (opening !== undefined) {
    const closing = /(`+)$/.exec(text)?.[1];
    if (closing === opening && text.length >= opening.length * 2) {
      text = text.slice(opening.length, text.length - closing.length).trim();
    }
  }
  return text;
}

/** Locate inline code spans so links shown as Markdown examples are ignored. */
function inlineCodeRanges(line: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let index = 0;
  while (index < line.length) {
    if (line[index] !== '`') {
      index += 1;
      continue;
    }
    let ticks = 1;
    while (line[index + ticks] === '`') ticks += 1;
    let closing = index + ticks;
    let found = -1;
    while (closing < line.length) {
      if (line[closing] !== '`') {
        closing += 1;
        continue;
      }
      let run = 1;
      while (line[closing + run] === '`') run += 1;
      if (run === ticks) {
        found = closing;
        break;
      }
      closing += run;
    }
    if (found === -1) {
      index += ticks;
      continue;
    }
    ranges.push({ start: index, end: found + ticks });
    index = found + ticks;
  }
  return ranges;
}

/** Read one JavaScript string literal starting at `start` and return its value. */
function readStringLiteral(
  source: string,
  start: number,
): { readonly value: string; readonly end: number } | undefined {
  const quote = source[start];
  if (quote !== "'" && quote !== '"' && quote !== '`') return undefined;
  let value = '';
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === undefined) return undefined;
    if (char === '\\') {
      const next = source[index + 1];
      if (next === undefined) return undefined;
      value += next;
      index += 1;
      continue;
    }
    if (char === quote) return { value, end: index + 1 };
    if (quote === '`' && char === '$' && source[index + 1] === '{') {
      // A template with interpolation has no static title to link.
      return undefined;
    }
    value += char;
  }
  return undefined;
}

/**
 * Extract the static string titles of node:test `test(...)` and `it(...)`
 * declarations. Single- and double-quoted literals and static template
 * literals are supported; interpolated template titles are skipped because
 * their runtime title is not a fixed string.
 */
export function extractTestTitles(source: string): string[] {
  const titles: string[] = [];
  TEST_CALL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEST_CALL.exec(source)) !== null) {
    let cursor = match.index + match[0].length;
    while (source[cursor] === ' ' || source[cursor] === '\t' || source[cursor] === '\n') {
      cursor += 1;
    }
    const literal = readStringLiteral(source, cursor);
    if (literal !== undefined) titles.push(literal.value);
  }
  return titles;
}

/** Extract inline Markdown links outside fenced code blocks. */
export function extractMarkdownLinks(markdown: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  let inFence = false;
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const codeRanges = inlineCodeRanges(line);
    INLINE_LINK.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_LINK.exec(line)) !== null) {
      const start = match.index;
      if (codeRanges.some((range) => start >= range.start && start < range.end)) continue;
      const text = match[1] ?? '';
      const href = match[2] ?? match[3] ?? '';
      links.push({ text: linkText(text), href, line: index + 1 });
    }
  }
  return links;
}

/**
 * Extract every top-level bullet as a behavior rule together with the links
 * on its following `Tests:` line. A fenced code block, heading, blank line or
 * the next top-level bullet closes the current rule.
 */
export function extractBehaviorRules(markdown: string): BehaviorRule[] {
  const rules: BehaviorRule[] = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let current:
    | {
        line: number;
        text: string[];
        tests: MarkdownLink[];
      }
    | undefined;

  const flush = (): void => {
    if (current === undefined) return;
    rules.push({
      line: current.line,
      text: current.text.join(' ').trim(),
      tests: current.tests,
    });
    current = undefined;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      flush();
      continue;
    }
    if (inFence) continue;

    if (/^(?:#{1,6}\s|$)/.test(line)) {
      flush();
      continue;
    }

    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet !== null) {
      flush();
      current = { line: index + 1, text: [bullet[1] ?? ''], tests: [] };
      continue;
    }

    if (current === undefined) continue;

    const tests = /^\s*Tests:\s*(.*)$/.exec(line);
    if (tests !== null) {
      const links: MarkdownLink[] = [];
      INLINE_LINK.lastIndex = 0;
      const rest = tests[1] ?? '';
      let match: RegExpExecArray | null;
      while ((match = INLINE_LINK.exec(rest)) !== null) {
        links.push({
          text: linkText(match[1] ?? ''),
          href: match[2] ?? match[3] ?? '',
          line: index + 1,
        });
      }
      current.tests.push(...links);
      continue;
    }

    current.text.push(line.trim());
  }
  flush();
  return rules;
}

function isExternalHref(href: string): boolean {
  return /^(?:https?:|mailto:|#)/i.test(href);
}

function hrefFile(href: string): string {
  const withoutFragment = href.split('#')[0] ?? href;
  return withoutFragment.split('?')[0] ?? withoutFragment;
}

/**
 * Validate a behavior document against a small file-system abstraction.
 * Returns human-readable errors; an empty array means every rule links to a
 * uniquely declared exact test title and every relative file link resolves.
 */
export function checkBehaviorDocument(
  markdown: string,
  environment: DocCheckEnvironment,
): string[] {
  const errors: string[] = [];
  const rules = extractBehaviorRules(markdown);
  if (rules.length === 0) {
    errors.push('the behavior document contains no top-level behavior rules');
  }

  for (const rule of rules) {
    if (rule.tests.length === 0) {
      errors.push(
        `line ${rule.line}: behavior rule has no test link: ${rule.text.slice(0, 100)}`,
      );
      continue;
    }
    for (const link of rule.tests) {
      if (!hrefFile(link.href).endsWith('.test.ts')) {
        errors.push(
          `line ${link.line}: behavior-rule link must target a .test.ts file: ${link.href}`,
        );
        continue;
      }
      const source = environment.readText(link.href);
      if (source === undefined) {
        errors.push(
          `line ${link.line}: referenced test file does not exist: ${link.href}`,
        );
        continue;
      }
      const matching = extractTestTitles(source).filter((title) => title === link.text);
      if (matching.length === 0) {
        errors.push(
          `line ${link.line}: test title is missing from ${link.href}: ${JSON.stringify(link.text)}`,
        );
      } else if (matching.length > 1) {
        errors.push(
          `line ${link.line}: test title is ambiguous in ${link.href} (${matching.length} declarations): ${JSON.stringify(link.text)}`,
        );
      }
    }
  }

  for (const link of extractMarkdownLinks(markdown)) {
    if (isExternalHref(link.href)) continue;
    const file = hrefFile(link.href);
    if (file === '') continue;
    if (!environment.exists(file)) {
      errors.push(`line ${link.line}: markdown link target does not exist: ${link.href}`);
    }
  }

  return errors;
}
