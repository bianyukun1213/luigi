import type { SourcePageView } from '../../../src/core/source-page.ts';

/** A realistic root-deployment source page URL used by the source-page tests. */
export const SOURCE_URL = 'https://luigi.example/i/7fK2pQ9vLmZ0aB1cD3eF4g';

/** A complete live source-page view; tests override only the field under test. */
export function sourcePageView(overrides: Partial<SourcePageView> = {}): SourcePageView {
  return {
    sourceUrl: SOURCE_URL,
    type: 'in-reply-to',
    body: 'What a lovely post.',
    authorIdentity: '@bob@fake.example',
    publishedAt: new Date('2026-02-03T04:05:06.000Z'),
    targetUrls: ['https://own.example/post/1'],
    state: 'live',
    ...overrides,
  };
}
