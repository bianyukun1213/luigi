import { renderTemplate } from '../../template-engine.ts';

/**
 * The OAuth callback's result page, rendered from the shared Eta templates.
 * The outcome title and detail come from the administration surface; Eta
 * escapes both as page text.
 */
export function renderOAuthResultPage(title: string, detail: string): string {
  return renderTemplate('admin/oauth-result', { title, detail });
}
