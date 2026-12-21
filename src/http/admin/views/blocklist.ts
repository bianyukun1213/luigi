import { formatChannelScope } from '../../../core/blocklist.ts';
import {
  BLOCKLIST_AUTHOR_EXAMPLE,
  BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE,
  BLOCKLIST_SCOPE_EXAMPLE,
} from '../../../extensions/blocklist-examples.ts';
import type { AccountBlocklistEntryRecord } from '../../../repository/interface.ts';
import { renderTemplate } from '../../template-engine.ts';
import type { AdminTimestampView } from '../format.ts';
import { timestampView } from '../format.ts';
import { adminPageShell } from '../shell.ts';

/**
 * The Blocklist family view (ticket 40): a pure wrapper over the shared Eta
 * administration shell. It owns the presentation model (canonical scopes,
 * filter links, notice text, example placeholders) and the template owns
 * document structure, attributes and automatic escaping.
 */

/** The fixed confirmation codes the add and remove redirects may carry. */
export type BlocklistNotice = 'added' | 'exists' | 'removed' | 'absent';

/** The fixed English confirmation shown for each {@link BlocklistNotice}. */
export const BLOCKLIST_NOTICE_TEXT: Readonly<Record<BlocklistNotice, string>> = {
  added: 'The blocklist entry was added.',
  exists: 'That blocklist entry already exists; its creation time is unchanged.',
  removed: 'The blocklist entry was removed.',
  absent: 'That blocklist entry was not present; nothing was removed.',
};

/** The one-time state a Blocklist page render carries besides the stored entries. */
export interface BlocklistViewState {
  /** The active valid channel scope filter, absent when showing every entry. */
  readonly filter?: string;
  readonly notice?: BlocklistNotice;
  readonly error?: string;
  /** The submitted add-form values, retained when validation failed. */
  readonly submittedScope?: string;
  readonly submittedAuthorIdentity?: string;
}

interface BlocklistRowView {
  readonly scope: string;
  readonly authorIdentity: string;
  readonly createdAt: AdminTimestampView;
}

interface BlocklistFilterLinkView {
  readonly label: string;
  readonly href: string;
  readonly active: boolean;
}

/**
 * The Blocklist tab: the stored entries with their canonical scope, canonical
 * author identity, creation time, and a per-row Remove form, plus the scope
 * filter links and the add form. The renderer is pure and embeds no token.
 */
export function renderBlocklistPage(
  entries: readonly AccountBlocklistEntryRecord[],
  scopes: readonly string[],
  state: BlocklistViewState = {},
  adminRoot = '/admin',
): string {
  const filter = state.filter;
  const rows: BlocklistRowView[] = entries.map((entry) => ({
    scope: formatChannelScope(entry.scope),
    authorIdentity: entry.authorIdentity,
    createdAt: timestampView(entry.createdAt, 'unknown'),
  }));
  const filterLinks: BlocklistFilterLinkView[] = [
    { label: 'All', href: `${adminRoot}/blocklist`, active: filter === undefined },
    ...scopes.map((scope) => ({
      label: scope,
      href: `${adminRoot}/blocklist?scope=${encodeURIComponent(scope)}`,
      active: filter === scope,
    })),
  ];
  return renderTemplate('admin/blocklist', {
    ...adminPageShell({ title: 'Blocklist', adminRoot, activeTab: 'blocklist' }),
    rows,
    scopes,
    filter,
    filterLinks,
    notice:
      state.notice === undefined
        ? undefined
        : { kind: state.notice, text: BLOCKLIST_NOTICE_TEXT[state.notice] },
    error: state.error,
    addAction: `${adminRoot}/blocklist`,
    removeAction: `${adminRoot}/blocklist/remove`,
    interactionsHref: `${adminRoot}/interactions`,
    submittedScope: state.submittedScope ?? '',
    submittedAuthorIdentity: state.submittedAuthorIdentity ?? '',
    examples: {
      scope: BLOCKLIST_SCOPE_EXAMPLE,
      author: BLOCKLIST_AUTHOR_EXAMPLE,
      extensionWide: BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE,
    },
  });
}
