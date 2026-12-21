import type { SourcePagePresentation } from '../core/source-page.ts';
import { renderTemplate } from './template-engine.ts';

/**
 * The web layer's pure synchronous renderer for the public source page. The
 * service injects this function into the pipeline; focused tests and fixtures
 * call the same Eta-backed function.
 */
export function renderSourcePageHtml(page: SourcePagePresentation): string {
  return renderTemplate('source-page', page);
}
