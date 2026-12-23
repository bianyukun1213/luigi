import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { SourcePageView } from '../../src/core/source-page.ts';
import { sourcePagePresentation } from '../../src/core/source-page.ts';
import { renderSourcePageHtml } from '../../src/http/source-page-renderer.ts';
import { sourcePageView as view } from '../support/fixtures/source-page.ts';
import {
  attributeOf,
  attributesOfTag,
  elementsOfTag,
  elementsWithClass,
  styleTextOf,
  viewportContentOf,
  visibleBodyTextOf,
} from '../support/assertions/html-dom.ts';

/** The shared runtime path: core builds the model, the web layer renders it. */
function renderSourcePage(page: SourcePageView): string {
  return renderSourcePageHtml(sourcePagePresentation(page));
}

interface StyleRule {
  readonly selectors: readonly string[];
  readonly declarations: ReadonlyMap<string, string>;
  readonly media: string | undefined;
}

function parseDeclarations(body: string): Map<string, string> {
  const declarations = new Map<string, string>();
  for (const piece of body.split(';')) {
    const colon = piece.indexOf(':');
    if (colon < 0) continue;
    const property = piece.slice(0, colon).trim().toLowerCase();
    const value = piece.slice(colon + 1).trim();
    if (property !== '' && value !== '') declarations.set(property, value);
  }
  return declarations;
}

/** Split a test stylesheet into leaf rules, keeping their enclosing media query. */
function parseStyleRules(css: string, media?: string): StyleRule[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: StyleRule[] = [];
  let index = 0;
  while (index < source.length) {
    const open = source.indexOf('{', index);
    if (open < 0) break;
    const prelude = source.slice(index, open).trim();
    let depth = 1;
    let cursor = open + 1;
    while (cursor < source.length && depth > 0) {
      const char = source[cursor];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
      cursor += 1;
    }
    const body = source.slice(open + 1, cursor - 1);
    if (prelude.startsWith('@media')) {
      rules.push(...parseStyleRules(body, prelude));
    } else if (prelude !== '' && !prelude.startsWith('@')) {
      rules.push({
        selectors: prelude
          .split(',')
          .map((selector) => selector.trim())
          .filter((selector) => selector !== ''),
        declarations: parseDeclarations(body),
        media,
      });
    }
    index = cursor;
  }
  return rules;
}

function valuesOf(rules: readonly StyleRule[], property: string): string[] {
  return rules.flatMap((rule) => {
    const value = rule.declarations.get(property);
    return value === undefined ? [] : [value];
  });
}

function variablesUsedIn(
  rules: readonly StyleRule[],
  matches: (property: string) => boolean,
): string[] {
  const names = new Set<string>();
  for (const rule of rules) {
    for (const [property, value] of rule.declarations) {
      if (!matches(property)) continue;
      for (const match of value.matchAll(/var\((--[\w-]+)\)/g)) {
        if (match[1] !== undefined) names.add(match[1]);
      }
    }
  }
  return [...names];
}

function lengthInPx(value: string): number | undefined {
  const match = /^(-?[\d.]+)(px|rem|em)$/.exec(value.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return undefined;
  const unit = match[2];
  return unit === 'px' ? amount : amount * 16;
}

function customPropertiesOf(rules: readonly StyleRule[]): Map<string, string> {
  const properties = new Map<string, string>();
  for (const rule of rules) {
    if (!rule.selectors.includes(':root')) continue;
    for (const [name, value] of rule.declarations) {
      if (name.startsWith('--')) properties.set(name, value);
    }
  }
  assert.ok(properties.size > 0, 'the colour scope has a :root block');
  return properties;
}

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function colourOf(value: string | undefined): Rgb | undefined {
  if (value === undefined) return undefined;
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (match === null) return undefined;
  const hex = match[1] ?? '';
  const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex;
  return {
    r: Number.parseInt(full.slice(0, 2), 16),
    g: Number.parseInt(full.slice(2, 4), 16),
    b: Number.parseInt(full.slice(4, 6), 16),
  };
}

function relativeLuminance(colour: Rgb): number {
  const channel = (value: number): number => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(colour.r) + 0.7152 * channel(colour.g) + 0.0722 * channel(colour.b);
}

function contrastRatio(first: Rgb, second: Rgb): number {
  const lighter = Math.max(relativeLuminance(first), relativeLuminance(second));
  const darker = Math.min(relativeLuminance(first), relativeLuminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

test('every public source page state shares one inline stylesheet and responsive viewport', () => {
  const states: Record<string, string> = {
    'live with a silo permalink': renderSourcePage(
      view({ siloPermalink: 'https://fake.example/@bob/123' }),
    ),
    'live fallback': renderSourcePage(view()),
    tombstone: renderSourcePage(view({ state: 'tombstone' })),
  };
  const styles = new Set<string>();

  for (const [name, html] of Object.entries(states)) {
    assert.equal(
      viewportContentOf(html),
      'width=device-width, initial-scale=1',
      `${name} declares a responsive viewport`,
    );
    const style = styleTextOf(html);
    assert.ok(style.trim().length > 0, `${name} carries an inline stylesheet`);
    styles.add(style);
  }

  assert.equal(styles.size, 1, 'every state carries the same stylesheet');
});

test('the shared stylesheet centers a narrow bordered card with fluid spacing that lets long content wrap', () => {
  const css = styleTextOf(renderSourcePage(view()));
  const rules = parseStyleRules(css);

  assert.ok(
    valuesOf(rules, 'max-width').some((value) => lengthInPx(value) !== undefined),
    'the reading column is width-limited',
  );
  assert.ok(
    rules.some((rule) => {
      const margin = rule.declarations.get('margin');
      return (
        (margin !== undefined && /\bauto\b/.test(margin)) ||
        rule.declarations.get('justify-content') === 'center'
      );
    }),
    'the reading card is centered horizontally',
  );
  const backgroundVars = variablesUsedIn(
    rules,
    (property) => property === 'background' || property === 'background-color',
  );
  assert.ok(backgroundVars.length >= 2, 'the page and paper surfaces use separate colour variables');

  const borderWidths = [...valuesOf(rules, 'border'), ...valuesOf(rules, 'border-top')].flatMap(
    (value) => {
      const match = /^([\d.]+)(px|rem|em)\s+solid\b/.exec(value.trim());
      if (match === null) return [];
      const width = lengthInPx(`${match[1]}${match[2]}`);
      return width === undefined ? [] : [width];
    },
  );
  assert.ok(
    borderWidths.some((width) => width > 0 && width <= 2),
    'the card has a fine hairline border',
  );
  assert.ok(
    valuesOf(rules, 'border-radius').some((value) => {
      const px = lengthInPx(value);
      return px !== undefined && px > 0 && px <= 24;
    }),
    'the card has a small corner radius',
  );
  assert.ok(
    rules.some((rule) =>
      [...rule.declarations].some(
        ([property, value]) =>
          property.startsWith('padding') && /\b\d+(?:\.\d+)?vw\b/.test(value),
      ),
    ),
    'page padding responds to the viewport width',
  );
  assert.ok(
    valuesOf(rules, 'overflow-wrap').some((value) =>
      /^(?:anywhere|break-word)$/.test(value.trim()),
    ),
    'long words and links can wrap',
  );
});

test('the shared stylesheet uses local system typography, quieter metadata, blue links, and visible keyboard focus', () => {
  const css = styleTextOf(renderSourcePage(view()));
  const rules = parseStyleRules(css);

  assert.ok(
    valuesOf(rules, 'font-family').some((value) => /\bsystem-ui\b/i.test(value)),
    'a local system sans-serif stack',
  );
  assert.doesNotMatch(css, /@font-face|@import|url\(/i, 'no downloaded font or imported resource');

  const fontSizes = valuesOf(rules, 'font-size').flatMap((value) =>
    [...value.matchAll(/([\d.]+)rem\b/g)].map((match) => Number(match[1])),
  );
  assert.ok(fontSizes.length > 0, 'typography sets explicit sizes');
  assert.ok(Math.max(...fontSizes) >= 1.2, 'the interaction body is larger than default text');
  assert.ok(Math.min(...fontSizes) <= 0.95, 'author and time metadata are quieter');

  const lineHeights = valuesOf(rules, 'line-height')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isFinite(value));
  assert.ok(
    lineHeights.some((value) => value >= 1.5),
    'reading text has comfortable line height',
  );

  const textVars = variablesUsedIn(rules, (property) => property === 'color');
  assert.ok(textVars.length >= 3, 'body, metadata, and links use distinct text colours');
  assert.ok(
    valuesOf(rules, 'text-decoration').some((value) => /\bunderline\b/.test(value)),
    'links are underlined as well as coloured',
  );
  assert.ok(
    rules.some(
      (rule) =>
        rule.selectors.some((selector) => /:hover\b/.test(selector)) &&
        rule.declarations.has('color'),
    ),
    'links respond on hover',
  );
  assert.ok(
    rules.some((rule) => {
      if (!rule.selectors.some((selector) => /:focus-visible\b/.test(selector))) return false;
      const outline = rule.declarations.get('outline');
      return outline !== undefined && !/^(?:none|0)\b/i.test(outline.trim());
    }),
    'keyboard focus has a visible outline',
  );
});

test('a dark-mode media query automatically switches shared colour variables with readable contrast', () => {
  const html = renderSourcePage(view({ siloPermalink: 'https://fake.example/@bob/123' }));
  const css = styleTextOf(html);
  const rules = parseStyleRules(css);
  const darkRules = rules.filter(
    (rule) => rule.media !== undefined && /prefers-color-scheme\s*:\s*dark\b/.test(rule.media),
  );
  assert.ok(darkRules.length > 0, 'the stylesheet follows the system dark preference automatically');
  const light = customPropertiesOf(rules.filter((rule) => rule.media === undefined));
  const dark = customPropertiesOf(darkRules);

  const backgroundVars = variablesUsedIn(
    rules,
    (property) => property === 'background' || property === 'background-color',
  );
  const textVars = variablesUsedIn(rules, (property) => property === 'color');
  assert.ok(backgroundVars.length >= 2, 'page and card surfaces come from colour variables');
  assert.ok(textVars.length >= 3, 'different text roles come from colour variables');

  const changed = [...dark.keys()].filter(
    (name) => light.has(name) && dark.get(name) !== light.get(name),
  );
  assert.ok(changed.length >= 2, 'dark mode overrides shared colour variables');

  const luminanceOf = (scope: Map<string, string>, name: string): number => {
    const colour = colourOf(scope.get(name));
    assert.ok(colour !== undefined, `${name} is a concrete colour in both themes`);
    return relativeLuminance(colour);
  };

  for (const name of backgroundVars) {
    assert.ok(light.has(name) && dark.has(name), `${name} is defined in both themes`);
    const lightSurface = colourOf(light.get(name));
    const darkSurface = colourOf(dark.get(name));
    assert.ok(lightSurface !== undefined && darkSurface !== undefined);
    assert.ok(
      relativeLuminance(lightSurface) > 0.75,
      `${name} is a pale background in the light appearance`,
    );
    assert.ok(
      relativeLuminance(darkSurface) < 0.08,
      `${name} is a dark background in the dark appearance`,
    );
  }
  const lightSurfaces = backgroundVars.map((name) => luminanceOf(light, name));
  const darkSurfaces = backgroundVars.map((name) => luminanceOf(dark, name));
  assert.ok(
    Math.max(...lightSurfaces) > Math.min(...lightSurfaces),
    'the light card is lighter than the page behind it',
  );
  assert.ok(
    Math.max(...darkSurfaces) > Math.min(...darkSurfaces),
    'the dark card is slightly lighter than the page behind it',
  );
  assert.ok(
    Math.max(...darkSurfaces) < Math.min(...lightSurfaces),
    'the dark appearance is darker than the light appearance',
  );

  for (const scope of [light, dark]) {
    for (const textName of textVars) {
      const textColour = colourOf(scope.get(textName));
      assert.ok(textColour !== undefined, `${textName} is a concrete text colour`);
      for (const backgroundName of backgroundVars) {
        const background = colourOf(scope.get(backgroundName));
        assert.ok(background !== undefined);
        assert.ok(
          contrastRatio(textColour, background) >= 4.5,
          `${textName} on ${backgroundName} keeps readable contrast`,
        );
      }
    }
  }

  const brighterBlue = textVars.some((name) => {
    const lightColour = colourOf(light.get(name));
    const darkColour = colourOf(dark.get(name));
    return (
      lightColour !== undefined &&
      darkColour !== undefined &&
      lightColour.b > lightColour.r &&
      darkColour.b > darkColour.r &&
      relativeLuminance(darkColour) > relativeLuminance(lightColour)
    );
  });
  assert.ok(brighterBlue, 'the blue link colour is brighter in dark mode');

  assert.equal(html.includes('<script'), false, 'no script switches the theme');
  for (const control of ['button', 'input', 'select', 'form']) {
    assert.deepEqual(elementsOfTag(html, control), [], `no ${control} toggles the theme`);
  }
});

test('the styling is self-contained: the existing avatar is the only possible image and nothing is fetched or animated', () => {
  const withAvatar = renderSourcePage(
    view({
      authorDisplayName: 'Bob',
      authorAvatarUrl: 'https://avatars.example.com/a.jpg',
    }),
  );
  const withoutAvatar = renderSourcePage(view());
  const css = styleTextOf(withAvatar);

  assert.doesNotMatch(css, /@import|@font-face|url\s*\(/i, 'no imported stylesheet, font, or asset');
  assert.doesNotMatch(css, /@keyframes|\banimation(?:-name)?\s*:|\btransition\s*:/, 'no animation');
  assert.doesNotMatch(css, /(?:^|[;{\s])content\s*:/, 'the style adds no generated copy');

  const images = attributesOfTag(withAvatar, 'img');
  assert.equal(images.length, 1, 'the existing avatar is the only image');
  assert.equal(images[0]?.['src'], 'https://avatars.example.com/a.jpg');
  assert.equal(attributesOfTag(withoutAvatar, 'img').length, 0);

  for (const [name, html] of Object.entries({
    'with avatar': withAvatar,
    'without avatar': withoutAvatar,
    tombstone: renderSourcePage(view({ state: 'tombstone' })),
  })) {
    assert.deepEqual(
      attributesOfTag(html, 'link').map((link) => link['rel']),
      ['canonical'],
      `${name} links no stylesheet`,
    );
    for (const tag of ['script', 'iframe', 'object', 'embed', 'svg']) {
      assert.deepEqual(elementsOfTag(html, tag), [], `${name} carries no ${tag} element`);
    }
  }
});

test('an existing author avatar is styled as a small circle while an absent avatar leaves no placeholder', () => {
  const css = styleTextOf(renderSourcePage(view()));
  const rules = parseStyleRules(css);
  const avatarDeclarations = new Map<string, string>();
  for (const rule of rules) {
    const targetsAvatar = rule.selectors.some(
      (selector) => /\.u-photo\b/.test(selector) || /(^|[\s>+~])img(?![-\w])/.test(selector),
    );
    if (!targetsAvatar) continue;
    for (const [property, value] of rule.declarations) {
      avatarDeclarations.set(property, value);
    }
  }
  assert.ok(avatarDeclarations.size > 0, 'the avatar image has a style rule');

  const width = lengthInPx(avatarDeclarations.get('width') ?? '');
  const height = lengthInPx(avatarDeclarations.get('height') ?? '');
  assert.ok(width !== undefined && height !== undefined, 'the avatar declares both dimensions');
  assert.equal(width, height, 'the avatar is square before the circle clip');
  assert.ok(width <= 64, 'the avatar stays small');
  assert.equal(
    avatarDeclarations.get('object-fit'),
    'cover',
    'the avatar fills its circle without distortion',
  );
  const radius = (avatarDeclarations.get('border-radius') ?? '').trim();
  const percentage = /^([\d.]+)%$/.exec(radius);
  const circular =
    percentage !== null
      ? Number(percentage[1]) >= 50
      : (lengthInPx(radius) ?? 0) >= width / 2;
  assert.ok(circular, 'the avatar is clipped to a circle');

  const withAvatar = renderSourcePage(
    view({
      authorDisplayName: 'Bob',
      authorAvatarUrl: 'https://avatars.example.com/a.jpg',
    }),
  );
  assert.deepEqual(
    elementsWithClass(withAvatar, 'u-photo').map((node) => attributeOf(node, 'src')),
    ['https://avatars.example.com/a.jpg'],
  );

  const withoutAvatar = renderSourcePage(view({ authorDisplayName: 'Bob' }));
  assert.equal(attributesOfTag(withoutAvatar, 'img').length, 0);
  assert.deepEqual(elementsWithClass(withoutAvatar, 'u-photo'), []);
  assert.ok(visibleBodyTextOf(withoutAvatar).includes('Bob'), 'the author presentation stays intact');
});

test('a linked author name centers on its avatar and lines up with the handle', () => {
  const css = styleTextOf(
    renderSourcePage(
      view({
        authorDisplayName: 'Bob',
        authorHandle: '@bob@fake.example',
        authorProfileUrl: 'https://fake.example/@bob',
        authorAvatarUrl: 'https://avatars.example.com/a.jpg',
      }),
    ),
  );
  const rules = parseStyleRules(css);

  const author = rules.find((rule) => rule.selectors.includes('.p-author'));
  assert.equal(
    author?.declarations.get('align-items'),
    'center',
    'the handle centers vertically in the author row',
  );

  const linkedName = rules.find((rule) => rule.selectors.includes('.p-author a'));
  assert.equal(
    linkedName?.declarations.get('display'),
    'inline-flex',
    'the linked avatar and name share one centered row',
  );
  assert.equal(linkedName?.declarations.get('align-items'), 'center');
});

test('the stylesheet leaves visible whitespace to the browser default', () => {
  const css = styleTextOf(renderSourcePage(view()));
  const rules = parseStyleRules(css);

  assert.equal(
    rules.some((rule) =>
      [...rule.declarations.keys()].some(
        (property) => property === 'white-space' || property === 'white-space-collapse',
      ),
    ),
    false,
    'no rule preserves or normalizes visible whitespace',
  );
  assert.doesNotMatch(css, /\bwhite-space(?:-collapse)?\s*:/i);
});

test('presentational wrappers preserve the visible wording and order of every public page state', () => {
  const timestamp = '2026-02-03T04:05:06.000Z';
  const cases: { name: string; html: string; text: string }[] = [
    {
      name: 'live with a silo permalink',
      html: renderSourcePage(view({ siloPermalink: 'https://fake.example/@bob/123' })),
      text: `${timestamp} @bob@fake.example What a lovely post. Happened on fake.example. own.example`,
    },
    {
      name: 'live fallback',
      html: renderSourcePage(view()),
      text: `${timestamp} @bob@fake.example luigi.example What a lovely post. own.example`,
    },
    {
      name: 'tombstone',
      html: renderSourcePage(view({ state: 'tombstone' })),
      text: `${timestamp} @bob@fake.example luigi.example This interaction was deleted on the application it came from.`,
    },
  ];

  for (const { name, html, text } of cases) {
    assert.equal(visibleBodyTextOf(html), text, `${name} keeps its visible wording and order`);
    for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
      assert.deepEqual(elementsOfTag(html, tag), [], `${name} adds no visible heading`);
    }
  }
});
