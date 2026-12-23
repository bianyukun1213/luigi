import assert from 'node:assert/strict';
import { parse } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';

import { walkHtmlElements } from '../../../src/core/html-walk.ts';

export type HtmlElement = DefaultTreeAdapterTypes.Element;
export type HtmlNode = DefaultTreeAdapterTypes.Node;

/**
 * Typed DOM helpers for tests that read rendered HTML back through parse5.
 *
 * Source pages carry their inline stylesheet in the same document, so raw
 * substring checks for class names can match CSS selectors. These helpers walk
 * real elements with the shared iterative walker, so an assertion about a
 * class, an attribute, or text proves the markup a reader or microformats
 * parser actually receives.
 */

export function elementsOf(html: string): HtmlElement[] {
  const found: HtmlElement[] = [];
  walkHtmlElements(parse(html), (element) => {
    found.push(element);
  });
  return found;
}

export function elementsOfTag(html: string, tagName: string): HtmlElement[] {
  return elementsOf(html).filter((element) => element.tagName === tagName);
}

/** Every element below one element, in document order. */
export function descendantElements(root: HtmlElement): HtmlElement[] {
  const found: HtmlElement[] = [];
  const pending: HtmlNode[] = [...root.childNodes].reverse();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) continue;
    if ('tagName' in current) {
      found.push(current);
      for (let index = current.childNodes.length - 1; index >= 0; index -= 1) {
        const child = current.childNodes[index];
        if (child !== undefined) pending.push(child);
      }
    }
  }
  return found;
}

export function attributesOf(element: HtmlElement): Record<string, string> {
  return Object.fromEntries(
    element.attrs.map((attribute) => [attribute.name, attribute.value]),
  );
}

/** The attributes parse5 read back for every element with this tag name. */
export function attributesOfTag(html: string, tagName: string): Record<string, string>[] {
  return elementsOfTag(html, tagName).map(attributesOf);
}

/** The Interactions list `<tr>` for one interaction id, failing when it is absent. */
export function interactionRow(html: string, interactionId: string): string {
  const row = new RegExp(
    `<tr class="interaction" data-interaction-id="${interactionId}">[\\s\\S]*?</tr>`,
  ).exec(html);
  assert.ok(row !== null, `the interaction row for ${interactionId} is present`);
  return row[0];
}

export function attributeOf(element: HtmlElement, name: string): string | undefined {
  return element.attrs.find((attribute) => attribute.name === name)?.value;
}

export function classesOf(element: HtmlElement): string[] {
  return (attributeOf(element, 'class') ?? '').split(/\s+/).filter((name) => name !== '');
}

export function hasClass(element: HtmlElement, className: string): boolean {
  return classesOf(element).includes(className);
}

export function elementsWithClass(html: string, className: string): HtmlElement[] {
  return elementsOf(html).filter((element) => hasClass(element, className));
}

/** Whether the parsed document has an element carrying this class. */
export function hasElementWithClass(html: string, className: string): boolean {
  return elementsWithClass(html, className).length > 0;
}

function isTextNode(node: HtmlNode): node is DefaultTreeAdapterTypes.TextNode {
  return node.nodeName === '#text';
}

export function textOf(node: HtmlNode): string {
  const parts: string[] = [];
  const pending: HtmlNode[] = [node];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) continue;
    if (isTextNode(current)) {
      parts.push(current.value);
      continue;
    }
    if (!('childNodes' in current)) continue;
    for (let index = current.childNodes.length - 1; index >= 0; index -= 1) {
      const child = current.childNodes[index];
      if (child !== undefined) pending.push(child);
    }
  }
  return parts.join('');
}

export function styleTextOf(html: string): string {
  const styles = elementsOfTag(html, 'style');
  assert.equal(styles.length, 1, 'the page carries one inline style element');
  const style = styles[0];
  assert.ok(style !== undefined);
  return textOf(style);
}

export function viewportContentOf(html: string): string | undefined {
  const viewports = attributesOfTag(html, 'meta').filter(
    (meta) => (meta['name'] ?? '').toLowerCase() === 'viewport',
  );
  assert.equal(viewports.length, 1, 'the page carries one viewport declaration');
  return viewports[0]?.['content'];
}

export function visibleBodyTextOf(html: string): string {
  const bodies = elementsOfTag(html, 'body');
  assert.equal(bodies.length, 1, 'the page has one body');
  const body = bodies[0];
  assert.ok(body !== undefined);
  return textOf(body).replace(/\s+/g, ' ').trim();
}

export function titleOf(html: string): string {
  const titles = elementsOfTag(html, 'title');
  assert.equal(titles.length, 1, 'the page has one title');
  const title = titles[0];
  assert.ok(title !== undefined);
  return textOf(title);
}

export function canonicalOf(html: string): string {
  const canonical = attributesOfTag(html, 'link').filter(
    (link) => (link['rel'] ?? '').toLowerCase() === 'canonical',
  );
  assert.equal(canonical.length, 1, 'the page has one canonical link');
  const href = canonical[0]?.['href'];
  assert.ok(href !== undefined, 'the canonical link has an href');
  return href;
}

export function refreshContentOf(html: string): string | undefined {
  const refreshes = attributesOfTag(html, 'meta').filter(
    (meta) => (meta['http-equiv'] ?? '').toLowerCase() === 'refresh',
  );
  assert.ok(refreshes.length <= 1, 'the page carries at most one refresh declaration');
  return refreshes[0]?.['content'];
}

export function refreshDestinationOf(html: string): string | undefined {
  const content = refreshContentOf(html);
  if (content === undefined) return undefined;
  const match = /^0;url=(.*)$/.exec(content);
  assert.ok(match !== null, `the refresh has zero delay and a destination: ${content}`);
  return match[1];
}

export interface EntryUrlAnchor {
  readonly href: string;
  readonly rel: string | undefined;
  readonly text: string;
}

/** Every visible entry-level `u-url` anchor, skipping the nested author h-card. */
export function entryUrlAnchors(html: string): EntryUrlAnchor[] {
  const found: EntryUrlAnchor[] = [];
  walkHtmlElements(parse(html), (element) => {
    if (hasClass(element, 'h-card')) return false;
    if (element.tagName === 'a' && hasClass(element, 'u-url')) {
      found.push({
        href: attributeOf(element, 'href') ?? '',
        rel: attributeOf(element, 'rel'),
        text: textOf(element),
      });
    }
    return undefined;
  });
  return found;
}
