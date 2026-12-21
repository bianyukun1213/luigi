import { renderTemplate } from '../../template-engine.ts';
import { adminPageShell } from '../shell.ts';

/** The read-only list of domains configured as the user's own sites. */
export function renderOwnSitesPage(ownSites: readonly string[], adminRoot = '/admin'): string {
  return renderTemplate('admin/own-sites', {
    ...adminPageShell({ title: 'Own sites', adminRoot, activeTab: 'own-sites' }),
    ownSites,
  });
}
