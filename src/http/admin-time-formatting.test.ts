import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import type { TaskView } from '../scheduling/task-registry.ts';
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
import { renderTasksPage } from './admin-views.ts';

/**
 * The admin's time display and automatic refresh: the server always renders
 * an ISO-8601 fallback in `<time datetime>`, one shared inline script rewrites
 * each timestamp for the browser's locale and local time zone, and the same
 * script honours the Tasks page's meta refresh declaration. Script tests
 * execute the actual inline script.
 */

const NEXT_CHECK = new Date('2026-01-02T03:04:05.000Z');

function task(overrides: Partial<TaskView> = {}): TaskView {
  return {
    id: 'poll',
    label: 'Account poll',
    enabled: true,
    forceSupported: false,
    kind: 'due-driven',
    intervalMs: 30_000,
    running: false,
    pendingWake: false,
    pendingForce: false,
    nextCheckAt: undefined,
    nextDueAt: undefined,
    lastStartedAt: undefined,
    lastFinishedAt: undefined,
    lastSummary: undefined,
    lastError: undefined,
    ...overrides,
  };
}

function pageWithTime(): string {
  return renderTasksPage([task({ nextCheckAt: NEXT_CHECK })], '/admin');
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

test('the Tasks page keeps ISO-8601 fallbacks in time elements and adds one inline formatting script after the content', () => {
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

test('the shared script honours the meta refresh declaration only while work is in flight', () => {
  const runningHtml = renderTasksPage(
    [task({ nextCheckAt: NEXT_CHECK, running: true })],
    '/admin',
  );
  const content = refreshContentOf(runningHtml);
  assert.equal(content, '2', 'the server renders the plain-HTML meta refresh while a pass runs');
  const running = runPageScript(runningHtml, 'en-US', [], content);
  assert.equal(running.timeouts.length, 1, 'the inline script schedules one automatic reload');
  assert.equal(running.timeouts[0]?.milliseconds, 2_000, 'the reload waits the declared number of seconds');
  assert.equal(running.reloads(), 0, 'no reload before the delay elapses');
  running.timeouts[0]?.callback();
  assert.equal(running.reloads(), 1, 'the scheduled callback reloads the page');

  const queuedHtml = renderTasksPage(
    [task({ nextCheckAt: NEXT_CHECK, pendingWake: true })],
    '/admin',
  );
  const queued = runPageScript(queuedHtml, 'en-US', [], refreshContentOf(queuedHtml));
  assert.equal(refreshContentOf(queuedHtml), '2');
  assert.equal(queued.timeouts.length, 1);
  queued.timeouts[0]?.callback();
  assert.equal(queued.reloads(), 1, 'a pending wake also triggers the automatic reload');

  const idleHtml = pageWithTime();
  const idle = runPageScript(idleHtml, 'en-US', [], refreshContentOf(idleHtml));
  assert.deepEqual(idle.timeouts, [], 'the idle page schedules no reload');
  assert.equal(idle.reloads(), 0);

  // The visible content keeps the ISO fallback when the script has not run.
  assert.match(visibleBodyTextOf(runningHtml), new RegExp(NEXT_CHECK.toISOString().replace(/[.]/g, '\\.')));
  assert.equal(
    descendantElements(elementsOfTag(runningHtml, 'table')[0] as HtmlElement).some(
      (element) => element.tagName === 'time' && attributeOf(element, 'datetime') === NEXT_CHECK.toISOString(),
    ),
    true,
  );
});
