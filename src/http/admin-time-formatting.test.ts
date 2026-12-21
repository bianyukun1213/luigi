import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  attributeOf,
  descendantElements,
  elementsOf,
  elementsOfTag,
  refreshContentOf,
  textOf,
  visibleBodyTextOf,
} from '../fixtures/html-dom.ts';
import type { HtmlElement } from '../fixtures/html-dom.ts';
import { renderMappingsPage } from './admin-views.ts';

/**
 * The admin's time display and automatic refresh: a server-rendered page
 * still renders an ISO-8601 fallback in `<time datetime>`, one shared inline
 * script rewrites each timestamp for the browser's locale and local time zone,
 * and the same script honours a meta refresh declaration when a page carries
 * one. Script tests execute the actual inline script.
 */

const NEXT_CHECK = new Date('2026-01-02T03:04:05.000Z');

function pageWithTime(): string {
  return renderMappingsPage(
    [
      {
        id: 'mapping-1',
        siloCopyUrl: 'https://silo.example/@bob/1',
        ownSiteUrl: 'https://own.example/post/1',
        manual: true,
        discovered: false,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: NEXT_CHECK,
      },
    ],
    undefined,
    '/admin',
  );
}

function inlineScriptText(html: string): string {
  const scripts = elementsOfTag(html, 'script');
  assert.equal(scripts.length, 1, 'the page carries exactly one inline script');
  const script = scripts[0] as HtmlElement;
  assert.equal(attributeOf(script, 'src'), undefined, 'the script is inline with no external request');
  return textOf(script);
}

interface FakeTimeElement {
  textContent: string;
  title: string;
  getAttribute(name: string): string | null;
}

function timeElement(datetime: string): FakeTimeElement {
  return {
    textContent: datetime,
    title: '',
    getAttribute(name: string): string | null {
      return name === 'datetime' ? datetime : null;
    },
  };
}

interface FormatCall {
  readonly locales: Intl.LocalesArgument;
  readonly options: Intl.DateTimeFormatOptions;
}

interface ScheduledTimeout {
  readonly callback: () => void;
  readonly milliseconds: number;
}

/** Run the page's script as a browser would, fixing the zone to UTC through Intl. */
function runPageScript(
  html: string,
  language: string,
  elements: readonly FakeTimeElement[],
  refreshContent?: string,
): {
  readonly calls: FormatCall[];
  readonly selectors: string[];
  readonly timeouts: ScheduledTimeout[];
  readonly reloads: () => number;
} {
  const script = inlineScriptText(html);
  const calls: FormatCall[] = [];
  const selectors: string[] = [];
  const timeouts: ScheduledTimeout[] = [];
  let reloadCount = 0;
  class FixedZoneDateTimeFormat extends Intl.DateTimeFormat {
    constructor(locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      calls.push({ locales, options: { ...options } });
      super(locales, { ...options, timeZone: 'UTC' });
    }
  }
  vm.runInNewContext(script, {
    navigator: { language },
    Intl: { DateTimeFormat: FixedZoneDateTimeFormat },
    document: {
      querySelectorAll(selector: string) {
        selectors.push(selector);
        return [...elements];
      },
      querySelector(selector: string) {
        selectors.push(selector);
        return refreshContent === undefined
          ? null
          : {
              getAttribute(name: string) {
                return name === 'content' ? refreshContent : null;
              },
            };
      },
    },
    setTimeout(callback: () => void, milliseconds: number) {
      timeouts.push({ callback, milliseconds });
      return timeouts.length;
    },
    location: {
      reload() {
        reloadCount += 1;
      },
    },
  });
  return { calls, selectors, timeouts, reloads: () => reloadCount };
}

test('a server-rendered admin page keeps ISO-8601 fallbacks in time elements and adds one inline formatting script after the content', () => {
  const html = pageWithTime();
  const iso = NEXT_CHECK.toISOString();

  const times = elementsOfTag(html, 'time');
  assert.equal(times.length, 1);
  assert.equal(attributeOf(times[0] as HtmlElement, 'datetime'), iso);
  assert.equal(textOf(times[0] as HtmlElement), iso, 'the server-rendered fallback remains the exact ISO-8601 instant');

  const script = inlineScriptText(html);
  assert.match(script, /Intl\.DateTimeFormat/);
  const all = elementsOf(html);
  const scriptIndex = all.findIndex((element) => element.tagName === 'script');
  const timeIndex = all.findIndex((element) => element.tagName === 'time');
  assert.ok(scriptIndex > timeIndex, 'the script runs after the time elements exist');
  assert.equal(html.includes('<script src'), false, 'the script is inline with no external request');
  assert.equal(refreshContentOf(html), undefined, 'an all-idle page declares no auto refresh');
});

test("the script formats each datetime with the browser's locale and local time zone, preserving the exact instant in title", () => {
  const html = pageWithTime();
  const iso = NEXT_CHECK.toISOString();
  const zh = timeElement(iso);
  const en = timeElement(iso);
  const invalid = timeElement('not-a-date');

  const zhRun = runPageScript(html, 'zh-CN', [zh, invalid]);
  assert.ok(zhRun.selectors.includes('time[datetime]'), 'only time elements with a datetime are enriched');
  assert.equal(zhRun.calls.length, 1, 'one formatter is built for the page');
  assert.equal(zhRun.calls[0]?.locales, 'zh-CN', 'the browser language chooses the locale');
  assert.deepEqual(
    zhRun.calls[0]?.options,
    { dateStyle: 'medium', timeStyle: 'medium' },
    'the formatter asks for a locale-ordered date and a seconds-precision time; the zone stays the browser default',
  );
  assert.equal(zh.textContent, '2026年1月2日 03:04:05');
  assert.equal(zh.title, iso, 'the exact instant stays available on hover');
  assert.equal(invalid.textContent, 'not-a-date', 'an unparseable datetime keeps its fallback text');
  assert.equal(invalid.title, '', 'an unparseable datetime gets no title');
  assert.deepEqual(zhRun.timeouts, [], 'an idle page schedules no automatic reload');
  assert.equal(zhRun.reloads(), 0);

  runPageScript(html, 'en-US', [en]);
  assert.equal(en.textContent, 'Jan 2, 2026, 3:04:05 AM');
  assert.equal(en.title, iso);
});

test('the shared script still honours an explicit meta refresh declaration without the Tasks shell emitting one', () => {
  const html = pageWithTime();
  assert.equal(refreshContentOf(html), undefined, 'the page declares no auto refresh');
  const running = runPageScript(html, 'en-US', [], '2');
  assert.equal(running.timeouts.length, 1, 'the inline script schedules one automatic reload');
  assert.equal(running.timeouts[0]?.milliseconds, 2_000, 'the reload waits the declared number of seconds');
  assert.equal(running.reloads(), 0, 'no reload before the delay elapses');
  running.timeouts[0]?.callback();
  assert.equal(running.reloads(), 1, 'the scheduled callback reloads the page');

  const idle = runPageScript(html, 'en-US', [], refreshContentOf(html));
  assert.deepEqual(idle.timeouts, [], 'the idle page schedules no reload');
  assert.equal(idle.reloads(), 0);

  // The visible content keeps the ISO fallback when the script has not run.
  assert.match(visibleBodyTextOf(html), new RegExp(NEXT_CHECK.toISOString().replace(/[.]/g, '\\.')));
  assert.equal(
    descendantElements(elementsOfTag(html, 'table')[0] as HtmlElement).some(
      (element) => element.tagName === 'time' && attributeOf(element, 'datetime') === NEXT_CHECK.toISOString(),
    ),
    true,
  );
});
