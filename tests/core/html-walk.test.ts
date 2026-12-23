import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'parse5';

import { walkHtmlElements } from '../../src/core/html-walk.ts';

test('walks real elements in document order and skips a rejected subtree', () => {
  const document = parse(
    '<!doctype html><body>' +
      '<section id="outer"><p id="inner">text</p></section>' +
      '<p id="after">later</p>' +
      '</body>',
  );
  const visited: string[] = [];

  walkHtmlElements(document, (element) => {
    const id = element.attrs.find((attribute) => attribute.name === 'id')?.value;
    visited.push(id ?? element.tagName);
    if (id === 'outer') return false;
  });

  assert.deepEqual(visited, ['html', 'head', 'body', 'outer', 'after']);
});

test('template contents are never visited and text nodes are ignored', () => {
  const document = parse(
    '<template><a href="/inert">inert</a></template><a href="/real">real</a>',
  );
  const anchors: string[] = [];

  walkHtmlElements(document, (element) => {
    if (element.tagName !== 'a') return;
    const href = element.attrs.find((attribute) => attribute.name === 'href')?.value;
    if (href !== undefined) anchors.push(href);
  });

  assert.deepEqual(anchors, ['/real']);
});
