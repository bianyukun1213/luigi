import { formatChannelScope } from '../core/blocklist.ts';
import { isResendableTargetState } from '../core/delivery-policy.ts';
import { escapeHtml } from '../core/html.ts';
import type { ExaminedItem } from '../core/pipeline.ts';
import type { LossWindow, SiloIdentity } from '../extension/interface.ts';
import {
  BLOCKLIST_AUTHOR_EXAMPLE,
  BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE,
  BLOCKLIST_SCOPE_EXAMPLE,
} from '../extensions/blocklist-examples.ts';
import type {
  AccountBlocklistEntryRecord,
  DeliveryState,
  InteractionRecord,
  SourcePageRecord,
  SyndicationMappingRecord,
  TargetRecord,
} from '../repository/interface.ts';
import { isActiveSyndicationMapping } from '../repository/interface.ts';
import type { TaskView } from '../scheduling/task-registry.ts';

/**
 * The server-rendered read-only views under the configured admin root (ticket 05).
 *
 * The renderers are pure: every value they show is handed in, so nothing here
 * knows the management token, the repository, or the configuration file. A
 * token can therefore never leak into a link, an action, or page text.
 */

/** One silo account as the admin views and API expose it. */
export interface AdminAccountView {
  readonly id: string;
  readonly extensionId: string;
  readonly extensionName?: string;
  readonly identity: SiloIdentity;
  readonly lastPolledAt?: Date;
  readonly lastDeliveryAt?: Date;
  readonly lastDeliveryState?: DeliveryState;
  readonly nextPollAt?: Date;
  readonly pollIntervalMs?: number;
  readonly disabledAt?: Date;
  readonly disabledReason?: string;
  readonly credentialError?: string;
  readonly lossWindows?: readonly LossWindow[];
  readonly createdAt: Date;
  readonly connected: boolean;
}

/** One recorded interaction as an interaction view shows it. */
export interface AdminInteractionView {
  readonly interaction: InteractionRecord;
  readonly extensionId?: string;
  readonly extensionName?: string;
  readonly accountIdentity?: SiloIdentity;
  readonly sourcePage?: SourcePageRecord;
  /** The public `/i/<opaqueId>` URL, when a source page exists. */
  readonly sourceUrl?: string;
  readonly targets: readonly TargetRecord[];
}

/** Which recorded interactions the Interactions list shows. */
export type InteractionScope = 'default' | 'all';

/** One examined item that produced no Webmention, with the account it came from. */
export interface AdminExaminedView {
  readonly item: ExaminedItem;
  readonly extensionName?: string;
  readonly accountIdentity?: SiloIdentity;
}

/** One scheduled task as the Tasks tab shows it. */
export type AdminTaskView = TaskView;

/** The admin tabs the shell can mark as current. */
export type AdminTabKey =
  | 'accounts'
  | 'interactions'
  | 'blocklist'
  | 'mappings'
  | 'tasks'
  | 'own-sites';

/** One entry of the shared tab header. */
export interface AdminTab {
  readonly key: AdminTabKey;
  readonly label: string;
  /** The tab's path relative to the configured admin root; empty for Accounts. */
  readonly path: string;
}

/** The tabs the shared header renders, in display order. */
export const ADMIN_TABS: readonly AdminTab[] = [
  { key: 'accounts', label: 'Accounts', path: '' },
  { key: 'interactions', label: 'Interactions', path: 'interactions' },
  { key: 'blocklist', label: 'Blocklist', path: 'blocklist' },
  { key: 'mappings', label: 'Mappings', path: 'mappings' },
  { key: 'tasks', label: 'Tasks', path: 'tasks' },
  { key: 'own-sites', label: 'Own sites', path: 'own-sites' },
];

/** How often the Tasks page refreshes itself, in seconds, while work is in flight. */
export const TASKS_REFRESH_SECONDS = 2;

/**
 * Progressive enhancement for the admin: show every `<time datetime>` in the
 * browser's locale and local time zone. The server-rendered ISO-8601 text
 * stays in place as the no-script fallback, and the exact instant stays
 * available in `datetime` and, on hover, in `title`. The script is static, so
 * no page value can reach it.
 */
const LOCAL_TIME_SCRIPT = [
  '(() => {',
  "  const format = new Intl.DateTimeFormat(navigator.language, { dateStyle: 'medium', timeStyle: 'medium' });",
  "  for (const element of document.querySelectorAll('time[datetime]')) {",
  "    const iso = element.getAttribute('datetime');",
  '    if (iso === null) continue;',
  '    const instant = new Date(iso);',
  '    if (Number.isNaN(instant.getTime())) continue;',
  '    element.title = iso;',
  '    element.textContent = format.format(instant);',
  '  }',
  '})();',
].join('\n');

/** The waiting wording for a recorded interaction that has no own-site target yet. */
export const NO_TARGETS_EXPLANATION =
  'No own-site target yet; no source page has been created.';

/** The explicit wording for a targetless interaction whose silo subject was deleted. */
export const GONE_EXPLANATION =
  'Gone: the silo subject was deleted before any source page was created.';

/** The path of one interaction view. */
export function interactionPath(interactionId: string, adminRoot = '/admin'): string {
  return `${adminRoot}/interactions/${encodeURIComponent(interactionId)}`;
}

/**
 * The read-only list of silo accounts and their state: the whole Accounts tab.
 * Each tab owns its content, so interaction rows, the examined window, and the
 * mappings summary live on their own tabs. This table is not a form.
 */
export function renderAccountsPage(
  accounts: readonly AdminAccountView[],
  adminRoot = '/admin',
): string {
  const rows =
    accounts.length === 0
      ? '<tr><td colspan="6">No silo accounts have been connected yet.</td></tr>'
      : accounts.map(renderAccountRow).join('');
  return page(
    'Accounts',
    '<h1>Silo accounts</h1>' +
      '<p class="intro">Read-only view of the silo accounts <code>luigi</code> polls. ' +
      'Connect or disconnect an account with the <code>luigi</code> CLI.</p>' +
      '<table class="accounts">' +
      '<thead><tr>' +
      '<th>Extension</th><th>Identity</th><th>Last successful poll</th>' +
      '<th>Last delivery</th><th>Current interval</th><th>State</th>' +
      '</tr></thead>' +
      `<tbody>${rows}</tbody>` +
      '</table>',
    adminRoot,
    'accounts',
  );
}

/** The read-only view of syndication mappings and the discovery schedule. */
export function renderMappingsPage(
  mappings: readonly SyndicationMappingRecord[],
  lastDiscoveryAt?: Date,
  adminRoot = '/admin',
): string {
  const active = mappings.filter(isActiveSyndicationMapping).length;
  const rows =
    mappings.length === 0
      ? '<tr><td colspan="5">No syndication mappings have been discovered or imported yet.</td></tr>'
      : mappings.map((mapping) => renderMappingRow(mapping)).join('');
  return page(
    'Syndication mappings',
    '<h1>Syndication mappings</h1>' +
      '<p class="intro">Each mapping pairs a silo copy with the own-site post it ' +
      'syndicates. The crawler maintains the discovered claims on its own schedule; a manual ' +
      'import stays active alongside them.</p>' +
      mappingsSummaryLine(mappings.length, active, lastDiscoveryAt) +
      '<table class="mappings">' +
      '<thead><tr><th>Own-site post</th><th>Silo copy</th><th>Manual claim</th>' +
      '<th>Discovered claim</th><th>Updated</th></tr></thead>' +
      `<tbody>${rows}</tbody></table>`,
    adminRoot,
    'mappings',
  );
}

function mappingsSummaryLine(
  totalCount: number,
  activeCount: number,
  lastDiscoveryAt: Date | undefined,
): string {
  return (
    '<p class="mappings-summary">Mappings: ' +
    `<span class="mapping-count">${totalCount}</span> total, ` +
    `<span class="active-mapping-count">${activeCount}</span> active. ` +
    `Last discovery run: ${timestamp(lastDiscoveryAt, 'never')}.</p>`
  );
}

function renderMappingRow(mapping: SyndicationMappingRecord): string {
  return (
    `<tr class="mapping" data-mapping-id="${escapeHtml(mapping.id)}">` +
    `<td class="own-site-url"><code>${escapeHtml(mapping.ownSiteUrl)}</code></td>` +
    `<td class="silo-copy-url"><code>${escapeHtml(mapping.siloCopyUrl)}</code></td>` +
    `<td class="manual-claim">${mapping.manual ? 'yes' : 'no'}</td>` +
    `<td class="discovered-claim">${mapping.discovered ? 'yes' : 'no'}</td>` +
    `<td class="updated">${timestamp(mapping.updatedAt, 'unknown')}</td>` +
    '</tr>'
  );
}

/** The read-only list of domains configured as the user's own sites. */
export function renderOwnSitesPage(ownSites: readonly string[], adminRoot = '/admin'): string {
  const entries = ownSites.map((domain) => `<li>${escapeHtml(domain)}</li>`).join('');
  return page(
    'Own sites',
    '<h1>Own sites</h1>' +
      '<p class="intro">The domains <code>luigi</code> accepts as targets. The list comes ' +
      'from the configuration file and is read-only here; change it in the file and restart ' +
      'the service.</p>' +
      `<ul class="own-sites">${entries}</ul>`,
    adminRoot,
    'own-sites',
  );
}

/**
 * The five scheduled tasks with their enabled state, runtime state, next check
 * and persisted due time, last pass facts, summary and error. The page carries
 * a meta refresh only while some task is running or has a pending wake.
 */
export function renderTasksPage(
  tasks: readonly AdminTaskView[],
  adminRoot = '/admin',
): string {
  const rows =
    tasks.length === 0
      ? '<tr><td colspan="10">No scheduled tasks are registered.</td></tr>'
      : tasks.map((task) => renderTaskRow(task, adminRoot)).join('');
  const refreshing = tasks.some((task) => task.running || task.pendingWake);
  return page(
    'Scheduled tasks',
    '<h1>Scheduled tasks</h1>' +
      '<p class="intro">The background passes <code>luigi</code> runs in this process. ' +
      'Runtime state — whether a pass is running or queued, when it last started and finished, ' +
      'its last result and error, and the next check — is kept in memory and clears when the ' +
      'service restarts. A next due time comes from persisted work.</p>' +
      '<table class="tasks">' +
      '<thead><tr>' +
      '<th>Task</th><th>Enabled</th><th>State</th><th>Next check</th><th>Next due</th>' +
      '<th>Last started</th><th>Last finished</th><th>Last result</th><th>Last error</th>' +
      '<th>Actions</th>' +
      '</tr></thead>' +
      `<tbody>${rows}</tbody>` +
      '</table>',
    adminRoot,
    'tasks',
    refreshing ? TASKS_REFRESH_SECONDS : undefined,
  );
}

/** The path a task row's `Run now` form posts to, under the configured admin root. */
export function taskRunPath(taskId: string, adminRoot = '/admin'): string {
  return `${adminRoot}/tasks/${encodeURIComponent(taskId)}/run`;
}

function renderTaskRow(task: AdminTaskView, adminRoot: string): string {
  const state = taskState(task);
  const pendingForce = task.pendingForce
    ? ' <span class="pending-force">forced wake pending</span>'
    : '';
  const enabled = task.enabled
    ? '<span class="task-enabled enabled">enabled</span>'
    : '<span class="task-enabled disabled">disabled</span>' +
      (task.disabledReason === undefined
        ? ''
        : `<p class="disabled-reason">${escapeHtml(task.disabledReason)}</p>`);
  const summary =
    task.lastSummary === undefined
      ? '<span class="never">no successful pass yet</span>'
      : `<span class="task-summary">${escapeHtml(task.lastSummary)}</span>`;
  const error =
    task.lastError === undefined
      ? '<span class="never">none</span>'
      : `<span class="task-error">${escapeHtml(task.lastError)}</span>`;
  const cadence =
    task.kind === 'due-driven' ? 'due-driven, idle ceiling' : 'fixed interval';
  return (
    `<tr class="task" data-task-id="${escapeHtml(task.id)}">` +
    `<td class="task-name"><span class="task-label">${escapeHtml(task.label)}</span> ` +
    `<code class="task-id">${escapeHtml(task.id)}</code>` +
    `<div class="task-meta">${cadence} ${escapeHtml(formatInterval(task.intervalMs))}</div></td>` +
    `<td class="task-enabled">${enabled}</td>` +
    `<td class="task-state">${state}${pendingForce}</td>` +
    `<td class="next-check">${timestamp(task.nextCheckAt, 'not scheduled')}</td>` +
    `<td class="next-due">${timestamp(task.nextDueAt, 'no persisted due time')}</td>` +
    `<td class="last-started">${timestamp(task.lastStartedAt, 'never')}</td>` +
    `<td class="last-finished">${timestamp(task.lastFinishedAt, 'never')}</td>` +
    `<td class="last-summary">${summary}</td>` +
    `<td class="last-error">${error}</td>` +
    `<td class="task-actions">${task.enabled ? taskRunForm(task, adminRoot) : ''}</td>` +
    '</tr>'
  );
}

/**
 * A task's runtime state: a running pass and a queued follow-up are both
 * shown, so an in-flight pass with a requested extra pass reads as both.
 */
function taskState(task: AdminTaskView): string {
  const states: string[] = [];
  if (task.running) states.push('<span class="state running">running</span>');
  if (task.pendingWake) states.push('<span class="state queued">queued</span>');
  if (states.length === 0) states.push('<span class="state idle">idle</span>');
  return states.join(' ');
}

/**
 * One task's `Run now` form: a plain POST that works without JavaScript. A
 * task that supports force also gets an unchecked `Force full run` checkbox.
 */
function taskRunForm(task: AdminTaskView, adminRoot: string): string {
  const force = task.forceSupported
    ? '<label class="task-force"><input type="checkbox" name="force" value="on"> Force full run</label>'
    : '';
  return (
    `<form class="task-run" method="post" action="${escapeHtml(taskRunPath(task.id, adminRoot))}">` +
    '<button type="submit">Run now</button>' +
    force +
    '</form>'
  );
}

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
  const filterLinks =
    filterLink('All', `${adminRoot}/blocklist`, filter === undefined) +
    scopes
      .map((scope) =>
        filterLink(
          scope,
          `${adminRoot}/blocklist?scope=${encodeURIComponent(scope)}`,
          filter === scope,
        ),
      )
      .join(' ');
  const activeFilter =
    filter === undefined
      ? '<p class="active-filter">Showing all blocklist entries.</p>'
      : `<p class="active-filter">Showing entries for channel scope <code>${escapeHtml(filter)}</code>.</p>`;
  const notice =
    state.notice === undefined
      ? ''
      : `<p class="notice notice-${state.notice}" role="status">${escapeHtml(BLOCKLIST_NOTICE_TEXT[state.notice])}</p>`;
  const error =
    state.error === undefined
      ? ''
      : `<p class="error" role="alert">${escapeHtml(state.error)}</p>`;
  const rows =
    entries.length === 0
      ? filter === undefined
        ? '<tr class="blocklist-empty"><td colspan="4">The blocklist is empty. Every public interaction is allowed by default.</td></tr>'
        : '<tr class="blocklist-filtered-empty"><td colspan="4">No blocklist entries match channel scope ' +
          `<code>${escapeHtml(filter)}</code>. Choose All to see every stored entry.</td></tr>`
      : entries.map((entry) => renderBlocklistRow(entry, adminRoot)).join('');
  const hiddenFilter =
    filter === undefined
      ? ''
      : `<input type="hidden" name="filter" value="${escapeHtml(filter)}">`;
  const suggestions = scopes
    .map((scope) => `<option value="${escapeHtml(scope)}"></option>`)
    .join('');
  return page(
    'Blocklist',
    '<h1>Account blocklist</h1>' +
      '<p class="intro">The account blocklist is empty by default, which gives the default ' +
      'allow-all: every public interaction is allowed unless its author is listed ' +
      'for the interaction&#39;s channel scope or in an extension-wide entry for the ' +
      'interaction&#39;s extension. Matching is exact and case-sensitive against the ' +
      'canonical author identity. The extension-wide scope ' +
      `<code>${escapeHtml(BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE)}</code> ` +
      '(native channel key <code>*</code>) is accepted only where the extension declares ' +
      'extension-wide blocklist support; it covers every channel of that extension, while ' +
      'each per-channel entry stays independent. The connected account&#39;s own author identity is an ordinary ' +
      'entry: add it or remove it with the same forms to suppress or admit your own new ' +
      'interactions. Entries apply only to newly observed interactions; existing ' +
      'interactions, source pages, targets, and deliveries stay untouched. Blocked observations ' +
      'appear in the examined-without-a-Webmention window on the ' +
      `<a href="${escapeHtml(`${adminRoot}/interactions`)}">Interactions</a> tab.</p>` +
      notice +
      error +
      '<h2>Filter by channel scope</h2>' +
      `<nav class="blocklist-filters" aria-label="Blocklist scope filters">${filterLinks}</nav>` +
      activeFilter +
      '<table class="blocklist">' +
      '<thead><tr><th>Channel scope</th><th>Author identity</th><th>Created</th>' +
      '<th>Remove</th></tr></thead>' +
      `<tbody>${rows}</tbody></table>` +
      '<h2>Add an entry</h2>' +
      '<form class="add-entry" method="post" ' +
      `action="${escapeHtml(`${adminRoot}/blocklist`)}">` +
      hiddenFilter +
      '<p><label for="blocklist-scope">Channel scope</label><br>' +
      '<input id="blocklist-scope" name="scope" type="text" list="blocklist-scopes" ' +
      `placeholder="${escapeHtml(BLOCKLIST_SCOPE_EXAMPLE)}" ` +
      `value="${escapeHtml(state.submittedScope ?? '')}" size="40"></p>` +
      `<datalist id="blocklist-scopes">${suggestions}</datalist>` +
      '<p><label for="blocklist-author">Author identity</label><br>' +
      '<input id="blocklist-author" name="authorIdentity" type="text" ' +
      `placeholder="${escapeHtml(BLOCKLIST_AUTHOR_EXAMPLE)}" ` +
      `value="${escapeHtml(state.submittedAuthorIdentity ?? '')}" size="40"></p>` +
      '<p><button type="submit">Add entry</button></p>' +
      '</form>',
    adminRoot,
    'blocklist',
  );
}

function filterLink(label: string, href: string, active: boolean): string {
  return (
    `<a class="filter${active ? ' active' : ''}"` +
    (active ? ' aria-current="page"' : '') +
    ` href="${escapeHtml(href)}">${escapeHtml(label)}</a>`
  );
}

function renderBlocklistRow(
  entry: AccountBlocklistEntryRecord,
  adminRoot: string,
): string {
  const scope = formatChannelScope(entry.scope);
  return (
    '<tr class="blocklist-entry">' +
    `<td class="scope"><code class="blocklist-scope">${escapeHtml(scope)}</code></td>` +
    `<td class="author"><code class="blocklist-author">${escapeHtml(entry.authorIdentity)}</code></td>` +
    `<td class="created">${timestamp(entry.createdAt, 'unknown')}</td>` +
    '<td class="remove">' +
    `<form class="remove-entry" method="post" action="${escapeHtml(`${adminRoot}/blocklist/remove`)}">` +
    `<input type="hidden" name="scope" value="${escapeHtml(scope)}">` +
    `<input type="hidden" name="authorIdentity" value="${escapeHtml(entry.authorIdentity)}">` +
    '<button type="submit">Remove</button></form></td>' +
    '</tr>'
  );
}

/** The read-only list of recorded interactions, plus examined items that sent nothing. */
export function renderInteractionsPage(
  interactions: readonly AdminInteractionView[],
  examined: readonly AdminExaminedView[],
  adminRoot = '/admin',
  scope: InteractionScope = 'default',
): string {
  const scopeNavigation =
    '<nav class="interaction-scope" aria-label="Interaction scope">' +
    filterLink(
      'Own-site interactions',
      `${adminRoot}/interactions`,
      scope === 'default',
    ) +
    ' ' +
    filterLink(
      'All interactions',
      `${adminRoot}/interactions?scope=all`,
      scope === 'all',
    ) +
    '</nav>';
  return page(
    'Interactions',
    '<h1>Interactions and deliveries</h1>' +
      '<p class="intro">Read-only view of what <code>luigi</code> examined and delivered. ' +
      'Open an interaction to see each target and resend a failed or errored delivery, ' +
      'or re-send a sent one whose receiver failed verification.</p>' +
      scopeNavigation +
      interactionsTable(interactions, adminRoot, scope) +
      '<h2>Examined without a Webmention</h2>' +
      '<p class="intro">A recent, process-local window of interactions <code>luigi</code> examined ' +
      'that produced no Webmention. They have no stored interaction record; this window keeps the ' +
      'latest 200 explanations in memory and is cleared on restart.</p>' +
      examinedTable(examined),
    adminRoot,
    'interactions',
  );
}

function interactionsTable(
  interactions: readonly AdminInteractionView[],
  adminRoot: string,
  scope: InteractionScope,
): string {
  const rows =
    interactions.length === 0
      ? scope === 'all'
        ? '<tr><td colspan="5">No interactions have been recorded yet.</td></tr>'
        : '<tr><td colspan="5">No own-site interactions have been recorded yet.</td></tr>'
      : interactions.map((view) => renderInteractionRow(view, adminRoot)).join('');
  return (
    '<table class="interactions">' +
    '<thead><tr><th>Interaction</th><th>Author</th><th>Account</th>' +
    '<th>Targets</th><th>Outcome</th></tr></thead>' +
    `<tbody>${rows}</tbody></table>`
  );
}

function examinedTable(examined: readonly AdminExaminedView[]): string {
  const rows =
    examined.length === 0
      ? '<tr><td colspan="5">No examined items were refused or dropped.</td></tr>'
      : examined.map(renderExaminedRow).join('');
  return (
    '<table class="examined">' +
    '<thead><tr><th>Classification</th><th>Item</th><th>Author</th>' +
    '<th>Reason</th><th>Account</th></tr></thead>' +
    `<tbody>${rows}</tbody></table>`
  );
}

/** One interaction's view: its content, source page, and every target's delivery state. */
export function renderInteractionPage(
  view: AdminInteractionView,
  adminRoot = '/admin',
): string {
  const interaction = view.interaction;
  const accountParts: string[] = [];
  if (view.extensionName !== undefined && view.extensionName !== view.extensionId) {
    accountParts.push(escapeHtml(view.extensionName));
  }
  if (view.extensionId !== undefined) {
    accountParts.push(`<code>${escapeHtml(view.extensionId)}</code>`);
  }
  if (view.accountIdentity !== undefined) {
    accountParts.push(identityLabel(view.accountIdentity));
  }
  const account =
    accountParts.length === 0 ? '<span class="never">unknown account</span>' : accountParts.join(' ');

  const links =
    interaction.links.length === 0
      ? '<p class="links none">No links were reported on the silo.</p>'
      : '<ul class="links">' +
        interaction.links
          .map(
            (link) =>
              `<li><code>${escapeHtml(link.url)}</code> <span class="link-role">(${escapeHtml(link.role)})</span></li>`,
          )
          .join('') +
        '</ul>';

  let sourcePage: string;
  if (view.sourcePage === undefined) {
    sourcePage =
      '<p class="source-page">No source page has been minted for this item.' +
      (interaction.goneAt === undefined
        ? ''
        : ` <span class="interaction-state gone">${escapeHtml(GONE_EXPLANATION)}</span>`) +
      '</p>';
  } else {
    const localPath = `/i/${encodeURIComponent(view.sourcePage.opaqueId)}`;
    const publicUrl = view.sourceUrl;
    sourcePage =
      '<p class="source-page">Source page: ' +
      `<a href="${escapeHtml(localPath)}">${escapeHtml(localPath)}</a> ` +
      `<span class="source-state">(${escapeHtml(view.sourcePage.state)})</span>` +
      (publicUrl === undefined ? '' : ` — public URL <code>${escapeHtml(publicUrl)}</code>`) +
      '</p>';
  }

  let targetRows: string;
  if (view.targets.length === 0) {
    const explanation =
      interaction.goneAt === undefined ? NO_TARGETS_EXPLANATION : GONE_EXPLANATION;
    targetRows = `<tr class="no-targets"><td colspan="9">${escapeHtml(explanation)}</td></tr>`;
  } else {
    targetRows = view.targets.map((target) => renderTargetRow(target, adminRoot)).join('');
  }
  const targets =
    '<table class="targets"><thead><tr><th>Target</th><th>State</th><th>Attempts</th>' +
    '<th>Last reason or error</th><th>Status code</th><th>Endpoint</th>' +
    '<th>Last attempt</th><th>Next attempt</th><th>Resend</th></tr></thead>' +
    `<tbody>${targetRows}</tbody></table>`;

  return page(
    'Interaction',
    `<h1>Interaction <code>${escapeHtml(interaction.type)}</code></h1>` +
      '<dl class="interaction-meta">' +
      `<dt>Author</dt><dd>${escapeHtml(interaction.authorIdentity)}</dd>` +
      `<dt>Account</dt><dd>${account}</dd>` +
      `<dt>Silo item</dt><dd><code>${escapeHtml(interaction.siloItemId)}</code></dd>` +
      `<dt>Published</dt><dd>${timestamp(interaction.publishedAt, 'unknown')}</dd>` +
      (interaction.siloPermalink === undefined
        ? ''
        : `<dt>Silo permalink</dt><dd><code>${escapeHtml(interaction.siloPermalink)}</code></dd>`) +
      `<dt>Body</dt><dd class="body">${escapeHtml(interaction.body)}</dd>` +
      `<dt>Links</dt><dd>${links}</dd>` +
      '</dl>' +
      sourcePage +
      '<h2>Targets</h2>' +
      targets,
    adminRoot,
    'interactions',
  );
}

/**
 * What a target's state means, in words that distinguish no endpoint found,
 * destination rejection, and temporary unreachability.
 */
export function describeTargetReason(target: TargetRecord): string {
  if (target.state === 'sent') {
    return 'the destination accepted it (2xx).';
  }
  if (target.state === 'unsent') {
    return 'due for delivery; no attempt has finished yet.';
  }
  switch (target.lastReason) {
    case 'no-endpoint':
      return 'no Webmention endpoint was found for this target.';
    case 'malformed-url':
      return 'the target URL is malformed, so there is no URL to send to.';
    case 'delivery-disabled':
      return 'delivery is disabled in this configuration.';
    case 'client-error':
      return 'the destination rejected it (client error).';
    case 'dns':
      return 'the destination host name did not resolve (DNS failure).';
    case 'ineligible-address':
      return 'the destination address is not permitted for delivery.';
    case 'oversized-response':
      return 'the response from the destination was too large.';
    case 'server-error':
      return 'the destination was temporarily unreachable (server error).';
    case 'timeout':
      return 'the destination was temporarily unreachable (timed out).';
    case 'rate-limited':
      return 'the destination was temporarily unreachable (rate limited).';
    default:
      if (target.state === 'error') {
        return 'the destination was temporarily unreachable; a retry is scheduled.';
      }
      if (target.state === 'failed') {
        return 'the destination rejected it.';
      }
      if (target.state === 'skipped') {
        return 'delivery was skipped.';
      }
      return 'no reason was recorded.';
  }
}

function renderInteractionRow(view: AdminInteractionView, adminRoot: string): string {
  const interaction = view.interaction;
  const gone = interaction.goneAt !== undefined;
  const author = `<span class="author">${escapeHtml(interaction.authorIdentity)}</span>`;
  let account: string;
  if (view.extensionName !== undefined || view.extensionId !== undefined) {
    const extension =
      view.extensionName !== undefined && view.extensionName !== view.extensionId
        ? `${escapeHtml(view.extensionName)} <code>${escapeHtml(view.extensionId ?? '')}</code>`
        : `<code>${escapeHtml(view.extensionId ?? '')}</code>`;
    account =
      extension +
      (view.accountIdentity === undefined ? '' : `<br>${identityLabel(view.accountIdentity)}`);
  } else {
    account = '<span class="never">unknown account</span>';
  }
  const targetStates =
    view.targets.length === 0
      ? gone
        ? '<span class="never">gone</span>'
        : '<span class="never">no targets</span>'
      : view.targets
          .map(
            (target) =>
              `<span class="delivery-state">${escapeHtml(target.state)}</span>` +
              (target.lastReason === undefined
                ? ''
                : ` <code class="reason-code">${escapeHtml(target.lastReason)}</code>`),
          )
          .join('<br>');
  const outcome =
    view.targets.length === 0
      ? gone
        ? `<span class="gone-state">${escapeHtml(GONE_EXPLANATION)}</span>`
        : `<span class="no-webmention">${escapeHtml(NO_TARGETS_EXPLANATION)}</span>`
      : `<span class="target-count">${view.targets.length} target${view.targets.length === 1 ? '' : 's'}</span>`;
  return (
    `<tr class="interaction" data-interaction-id="${escapeHtml(interaction.id)}">` +
    `<td class="interaction"><a href="${escapeHtml(interactionPath(interaction.id, adminRoot))}">` +
    `<code>${escapeHtml(interaction.type)}</code></a>` +
    `<div class="body">${escapeHtml(excerpt(interaction.body))}</div>` +
    `<code class="silo-item-id">${escapeHtml(interaction.siloItemId)}</code></td>` +
    `<td class="author">${author}</td>` +
    `<td class="account">${account}</td>` +
    `<td class="targets">${targetStates}</td>` +
    `<td class="outcome">${outcome}</td>` +
    '</tr>'
  );
}

function renderExaminedRow(view: AdminExaminedView): string {
  const item = view.item;
  const author =
    item.authorIdentity === undefined
      ? '<span class="never">unknown</span>'
      : escapeHtml(item.authorIdentity);
  let account: string;
  if (view.extensionName !== undefined) {
    account =
      escapeHtml(view.extensionName) +
      (view.accountIdentity === undefined ? '' : `<br>${identityLabel(view.accountIdentity)}`);
  } else {
    account = '<span class="never">unknown account</span>';
  }
  const classification = `<code>${escapeHtml(item.type)}</code>`;
  return (
    `<tr class="examined-item" data-silo-item-id="${escapeHtml(item.siloItemId)}">` +
    `<td class="kind">${classification}</td>` +
    `<td class="item"><code>${escapeHtml(item.siloItemId)}</code>` +
    (item.body === undefined || item.body === ''
      ? ''
      : `<div class="body">${escapeHtml(excerpt(item.body))}</div>`) +
    '</td>' +
    `<td class="author">${author}</td>` +
    `<td class="reason">${escapeDisplayText(item.reason)}</td>` +
    `<td class="account">${account}</td>` +
    '</tr>'
  );
}

function renderTargetRow(target: TargetRecord, adminRoot: string): string {
  const reasonCode =
    target.lastReason === undefined
      ? '<span class="never">none</span>'
      : `<code class="reason-code">${escapeHtml(target.lastReason)}</code>`;
  const lastError =
    target.lastError === undefined
      ? ''
      : `<p class="last-error">${escapeHtml(target.lastError)}</p>`;
  const statusCode =
    target.statusCode === undefined
      ? '<span class="never">none</span>'
      : String(target.statusCode);
  const endpoint =
    target.endpoint === undefined
      ? '<span class="never">none</span>'
      : `<code>${escapeHtml(target.endpoint)}</code>`;
  const action = escapeHtml(`${adminRoot}/targets/${encodeURIComponent(target.id)}/resend`);
  const resend = isResendableTargetState(target.state)
    ? target.state === 'sent'
      ? `<form class="resend" method="post" action="${action}">` +
        '<button type="submit">Re-send anyway</button></form>'
      : `<form class="resend" method="post" action="${action}">` +
        '<button type="submit">Resend</button></form>'
    : '<span class="never">not resendable</span>';
  return (
    `<tr class="target" data-target-id="${escapeHtml(target.id)}">` +
    `<td class="target-url"><code>${escapeHtml(target.targetUrl)}</code></td>` +
    `<td class="state"><span class="delivery-state">${escapeHtml(target.state)}</span></td>` +
    `<td class="attempts">${target.attempts}</td>` +
    `<td class="reason">${reasonCode}<p class="reason-text">${escapeDisplayText(describeTargetReason(target))}</p>${lastError}</td>` +
    `<td class="status-code">${statusCode}</td>` +
    `<td class="endpoint">${endpoint}</td>` +
    `<td class="last-attempt">${timestamp(target.lastAttemptAt, 'never')}</td>` +
    `<td class="next-attempt">${timestamp(target.nextAttemptAt, 'none')}</td>` +
    `<td class="resend">${resend}</td>` +
    '</tr>'
  );
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= 160 ? flat : `${flat.slice(0, 157)}…`;
}

/** Escape text-node content while keeping an apostrophe readable in the markup. */
function escapeDisplayText(value: string): string {
  return escapeHtml(value).replace(/&#39;/g, "'");
}

function renderAccountRow(account: AdminAccountView): string {
  const state = accountState(account);
  return (
    `<tr class="account" data-account-id="${escapeHtml(account.id)}">` +
    `<td class="extension">${extensionLabel(account)}</td>` +
    `<td class="identity">${identityLabel(account.identity)}</td>` +
    `<td class="last-poll">${timestamp(account.lastPolledAt, 'never')}</td>` +
    `<td class="last-delivery">${lastDelivery(account)}</td>` +
    `<td class="interval">${interval(account.pollIntervalMs)}</td>` +
    `<td class="state">${state}</td>` +
    '</tr>'
  );
}

function extensionLabel(account: AdminAccountView): string {
  const id = `<code>${escapeHtml(account.extensionId)}</code>`;
  if (account.extensionName === undefined || account.extensionName === account.extensionId) {
    return id;
  }
  return `${escapeHtml(account.extensionName)} ${id}`;
}

function identityLabel(identity: SiloIdentity): string {
  const account = `<code>${escapeHtml(identity.accountId)}</code>`;
  if (identity.displayName === '' || identity.displayName === identity.accountId) {
    return account;
  }
  return `${escapeHtml(identity.displayName)} ${account}`;
}

function lastDelivery(account: AdminAccountView): string {
  if (account.lastDeliveryAt === undefined) {
    return timestamp(undefined, 'never');
  }
  const state =
    account.lastDeliveryState === undefined
      ? ''
      : ` <span class="delivery-state">(${escapeHtml(account.lastDeliveryState)})</span>`;
  return `${timestamp(account.lastDeliveryAt, 'never')}${state}`;
}

function accountState(account: AdminAccountView): string {
  const parts: string[] = [];
  if (account.disabledAt !== undefined) {
    const reason = account.disabledReason ?? 'no reason was recorded';
    parts.push(
      '<p class="account-state state-disabled"><strong>Disabled</strong> since ' +
        `${timestamp(account.disabledAt, 'an unrecorded time')}: ${escapeHtml(reason)}</p>`,
    );
  }
  if (account.credentialError !== undefined) {
    parts.push(
      '<p class="account-state state-credential-error">' +
        '<strong>Needs its credential entered again</strong>: ' +
        `${escapeHtml(account.credentialError)}</p>`,
    );
  }
  if (parts.length === 0) {
    parts.push(
      account.connected
        ? '<p class="account-state state-connected"><strong>Connected</strong></p>'
        : '<p class="account-state state-disabled"><strong>Disabled</strong>: ' +
            'no reason was recorded</p>',
    );
  }
  for (const window of account.lossWindows ?? []) {
    parts.push(
      '<p class="loss-window"><strong>Loss window</strong>: interactions may have been lost from ' +
        `${timestamp(window.from, 'an unrecorded time')} to ` +
        `${timestamp(window.to, 'an unrecorded time')} — ${escapeHtml(window.reason)}</p>`,
    );
  }
  return parts.join('');
}

function timestamp(instant: Date | undefined, fallback: string): string {
  if (instant === undefined) {
    return `<span class="never">${escapeHtml(fallback)}</span>`;
  }
  const iso = instant.toISOString();
  return `<time datetime="${iso}">${iso}</time>`;
}

/** A cadence as a person reads it, with the exact milliseconds kept visible. */
export function formatInterval(ms: number): string {
  const seconds = ms / 1000;
  let human: string;
  if (seconds < 60) {
    human = `${round(seconds)}s`;
  } else {
    const minutes = seconds / 60;
    if (minutes < 60) {
      human = `${round(minutes)} min`;
    } else {
      const hours = minutes / 60;
      human = hours < 24 ? `${round(hours)} h` : `${round(hours / 24)} d`;
    }
  }
  return `${human} (${ms} ms)`;
}

function round(value: number): string {
  return String(Number(value.toFixed(1)));
}

function interval(ms: number | undefined): string {
  if (ms === undefined) {
    return '<span class="never">not set yet</span>';
  }
  return escapeHtml(formatInterval(ms));
}

/** One tab's public URL under the configured admin root. */
export function adminTabHref(tab: AdminTab, adminRoot: string): string {
  return tab.path === '' ? adminRoot : `${adminRoot}/${tab.path}`;
}

function tabHeader(adminRoot: string, activeTab: AdminTabKey): string {
  const links = ADMIN_TABS.map((tab) => {
    const active = tab.key === activeTab;
    return (
      `<a class="tab${active ? ' active' : ''}"` +
      (active ? ' aria-current="page"' : '') +
      ` href="${escapeHtml(adminTabHref(tab, adminRoot))}">${escapeHtml(tab.label)}</a>`
    );
  }).join(' ');
  return `<header><nav class="tabs" aria-label="Admin views">${links}</nav></header>`;
}

function page(
  title: string,
  content: string,
  adminRoot: string,
  activeTab: AdminTabKey,
  refreshSeconds?: number,
): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    (refreshSeconds === undefined
      ? ''
      : `<meta http-equiv="refresh" content="${refreshSeconds}">`) +
    `<title>luigi admin — ${escapeHtml(title)}</title>` +
    '<style>' +
    'body{font-family:system-ui,sans-serif;margin:2rem;line-height:1.5}' +
    'table{border-collapse:collapse}' +
    'th,td{text-align:left;padding:.4rem .8rem;border-bottom:1px solid #ddd;vertical-align:top}' +
    'code{font-size:.9em}' +
    '.account-state{margin:0}' +
    '.tabs{display:flex;gap:.25rem;border-bottom:1px solid #bbb;margin-bottom:1.5rem}' +
    '.tabs a{display:block;padding:.4rem .8rem;text-decoration:none;color:#0645ad;' +
    'border-bottom:2px solid transparent;margin-bottom:-1px}' +
    '.tabs a.active{font-weight:600;color:#000;border-bottom-color:#000}' +
    '</style></head><body>' +
    tabHeader(adminRoot, activeTab) +
    `<main>${content}</main>` +
    `<script>${LOCAL_TIME_SCRIPT}</script>` +
    '</body></html>'
  );
}
