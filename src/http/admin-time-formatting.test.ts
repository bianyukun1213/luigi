import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import type { TaskView } from '../scheduling/task-registry.ts';
import { renderTasksPage } from './admin-views.ts';

/**
 * The admin's time display: the server always renders an ISO-8601 fallback in
 * `<time datetime>`, and one shared inline script rewrites each timestamp for
 * the browser's locale and local time zone.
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

function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1] ?? '');
}

function pageWithTime(): string {
  return renderTasksPage([task({ nextCheckAt: NEXT_CHECK })], '/admin');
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

/** Run the page's script as a browser would, fixing the zone to UTC through Intl. */
function runPageScript(
  html: string,
  language: string,
  elements: readonly FakeTimeElement[],
): { readonly calls: FormatCall[]; readonly selectors: string[] } {
  const scripts = inlineScripts(html);
  assert.equal(scripts.length, 1, 'the page carries exactly one inline script');
  const calls: FormatCall[] = [];
  const selectors: string[] = [];
  class FixedZoneDateTimeFormat extends Intl.DateTimeFormat {
    constructor(locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions) {
      calls.push({ locales, options: { ...options } });
      super(locales, { ...options, timeZone: 'UTC' });
    }
  }
  vm.runInNewContext(scripts[0] ?? '', {
    navigator: { language },
    Intl: { DateTimeFormat: FixedZoneDateTimeFormat },
    document: {
      querySelectorAll(selector: string) {
        selectors.push(selector);
        return [...elements];
      },
    },
  });
  return { calls, selectors };
}

test('the Tasks page keeps ISO-8601 fallbacks in time elements and adds one inline formatting script after the content', () => {
  const html = pageWithTime();
  const iso = NEXT_CHECK.toISOString();

  assert.ok(
    html.includes(`<td class="next-check"><time datetime="${iso}">${iso}</time></td>`),
    'the server-rendered fallback remains the exact ISO-8601 instant',
  );
  assert.equal(inlineScripts(html).length, 1, 'exactly one inline script is added');
  assert.equal(/<script\b[^>]*\bsrc=/i.test(html), false, 'the script is inline with no external request');
  const scriptAt = html.indexOf('<script>');
  const contentAt = html.indexOf(`<time datetime="${iso}">`);
  assert.ok(scriptAt > contentAt, 'the script runs after the time elements exist');
  assert.ok(html.endsWith('</script></body></html>'), 'the script is the last element before the body closes');
});

test("the script formats each datetime with the browser's locale and local time zone, preserving the exact instant in title", () => {
  const html = pageWithTime();
  const iso = NEXT_CHECK.toISOString();
  const zh = timeElement(iso);
  const en = timeElement(iso);
  const invalid = timeElement('not-a-date');

  const zhRun = runPageScript(html, 'zh-CN', [zh, invalid]);
  assert.deepEqual(zhRun.selectors, ['time[datetime]'], 'only time elements with a datetime are enriched');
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

  runPageScript(html, 'en-US', [en]);
  assert.equal(en.textContent, 'Jan 2, 2026, 3:04:05 AM');
  assert.equal(en.title, iso);
});
