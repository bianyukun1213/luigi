import { formatInterval } from './admin/format.ts';
import { ADMIN_TABS, adminTabHref } from './admin/shell.ts';
import type { AdminTab, AdminTabKey } from './admin/shell.ts';

export { ADMIN_TABS, adminTabHref };
export type { AdminTab, AdminTabKey };
export { formatInterval };
export { renderAccountsPage } from './admin/views/accounts.ts';
export type { AdminAccountView } from './admin/views/accounts.ts';
export type { AccountsPageOptions } from './admin/views/accounts.ts';
export { renderOAuthResultPage } from './admin/views/oauth-result.ts';
export { renderMappingsPage } from './admin/views/mappings.ts';
export { renderAuthorsShell } from './admin/views/authors-shell.ts';
export { renderOwnSitesShell } from './admin/views/own-sites-shell.ts';
export {
  BLOCKLIST_NOTICE_TEXT,
  renderBlocklistPage,
} from './admin/views/blocklist.ts';
export type { BlocklistNotice, BlocklistViewState } from './admin/views/blocklist.ts';
export {
  GONE_EXPLANATION,
  NO_TARGETS_EXPLANATION,
  describeTargetReason,
  interactionPath,
  renderInteractionPage,
  renderInteractionsPage,
} from './admin/views/interactions.ts';
export type {
  AdminExaminedView,
  AdminInteractionView,
  InteractionScope,
} from './admin/views/interactions.ts';
export {
  renderTasksPage,
  taskRunPath,
  TASKS_REFRESH_SECONDS,
} from './admin/views/tasks.ts';
export type { AdminTaskView } from './admin/views/tasks.ts';

/**
 * Public compatibility facade for the server-rendered administration views
 * under the configured admin root.
 *
 * ADR-0034 keeps the existing exported pure view functions as thin wrappers
 * over the shared renderer, so callers and focused tests keep addressing the
 * same Eta templates through this module. Production modules import the
 * family modules under `admin/views` directly; these re-exports remain the
 * supported historical import surface for callers and template-loading tests.
 */
