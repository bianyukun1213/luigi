import type { Fetched } from '../extension/interface.ts';
import type { DeliveryRunSummary } from '../delivery/delivery.ts';
import type {
  AuthorRecord,
  InteractionRecord,
  SourcePageRecord,
  TargetRecord,
} from '../repository/interface.ts';

/**
 * What one offline import observed, or would observe in its dry run.
 *
 * Every observation gets at most one interaction outcome: a new record, an
 * update, no change, classification as nothing, or a visibility/blocklist
 * refusal. Posts, source pages, targets and requeued targets are separate
 * counts of work; they do not partition observations.
 */
export interface ImportOutcomes {
  /** New interactions created, or that a preview would create. */
  readonly new: number;
  readonly updated: number;
  readonly unchanged: number;
  /** Classified as neither an interaction nor a silo post. */
  readonly ignored: number;
  /** An interaction refused by the extension's non-public rule. */
  readonly refusedNotPublic: number;
  /** A new interaction refused by the account blocklist. */
  readonly refusedBlocklist: number;
  /** Bundle observations recorded as silo-post context. */
  readonly siloPosts: number;
  readonly sourcePages: number;
  /** New target rows, whether already delivered or still pending. */
  readonly targets: number;
  /** Existing targets made due again by an observed content edit. */
  readonly requeuedTargets: number;
}

/** The outcomes a dry-run import would produce, with no durable writes. */
export interface PreviewObservedItemsResult {
  readonly fetched: number;
  readonly outcomes: ImportOutcomes;
}

/** What one offline import of already-observed extension items did. */
export interface ImportObservedItemsResult {
  readonly fetched: number;
  readonly outcomes: ImportOutcomes;
  readonly sourcePagesMinted: readonly SourcePageRecord[];
  readonly targetsCreated: readonly TargetRecord[];
  readonly delivery: DeliveryRunSummary;
}

export interface ImportRecordOutcome {
  readonly outcome: 'created' | 'updated' | 'unchanged';
  /** The page, when this observation minted one. */
  readonly page?: SourcePageRecord;
  readonly targets: readonly TargetRecord[];
  /** True when this observation staged existing targets for redelivery. */
  readonly stagedForRedelivery: boolean;
  /** Counts of target rows affected, also filled by a write-free preview. */
  readonly targetCount: number;
  readonly requeuedTargetCount: number;
  readonly mintedPage: boolean;
}

export type OfflineObservationMode = 'import' | 'import-preview';

export type ObservedItemOutcome =
  | { readonly kind: 'dropped' }
  | { readonly kind: 'refresh-skipped' }
  | { readonly kind: 'silo-post' }
  | { readonly kind: 'suppressed'; readonly reason: 'not-public' | 'blocklist' }
  | { readonly kind: 'recorded'; readonly recorded: ImportRecordOutcome };

/** Mutable counters shared by poll and import as observed items come back. */
export interface ObservationTally {
  siloPosts: number;
  created: number;
  updated: number;
  unchanged: number;
  dropped: number;
  refusedNotPublic: number;
  refusedBlocklist: number;
  sourcePages: number;
  targets: number;
  requeuedTargets: number;
  readonly sourcePagesMinted: SourcePageRecord[];
  readonly targetsCreated: TargetRecord[];
}

export function emptyObservationTally(): ObservationTally {
  return {
    siloPosts: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    dropped: 0,
    refusedNotPublic: 0,
    refusedBlocklist: 0,
    sourcePages: 0,
    targets: 0,
    requeuedTargets: 0,
    sourcePagesMinted: [],
    targetsCreated: [],
  };
}

export function tallyObservation(tally: ObservationTally, observed: ObservedItemOutcome): void {
  switch (observed.kind) {
    case 'dropped':
      tally.dropped += 1;
      break;
    case 'silo-post':
      tally.siloPosts += 1;
      break;
    case 'suppressed':
      if (observed.reason === 'not-public') tally.refusedNotPublic += 1;
      else tally.refusedBlocklist += 1;
      break;
    case 'recorded': {
      const recorded = observed.recorded;
      if (recorded.outcome === 'created') tally.created += 1;
      else if (recorded.outcome === 'updated') tally.updated += 1;
      else tally.unchanged += 1;
      if (recorded.mintedPage) tally.sourcePages += 1;
      tally.targets += recorded.targetCount;
      tally.requeuedTargets += recorded.requeuedTargetCount;
      if (recorded.page !== undefined) tally.sourcePagesMinted.push(recorded.page);
      tally.targetsCreated.push(...recorded.targets);
      break;
    }
    case 'refresh-skipped':
      break;
  }
}

export function importOutcomesFromTally(tally: ObservationTally): ImportOutcomes {
  return {
    new: tally.created,
    updated: tally.updated,
    unchanged: tally.unchanged,
    ignored: tally.dropped,
    refusedNotPublic: tally.refusedNotPublic,
    refusedBlocklist: tally.refusedBlocklist,
    siloPosts: tally.siloPosts,
    sourcePages: tally.sourcePages,
    targets: tally.targets,
    requeuedTargets: tally.requeuedTargets,
  };
}

export interface OfflineImportBatchOptions<Item> {
  readonly mode: 'preview' | 'commit';
  readonly items: readonly Fetched<Item>[];
  readonly observe: (
    item: Fetched<Item>,
    mode: OfflineObservationMode,
  ) => Promise<ObservedItemOutcome>;
}

export interface OfflineImportBatchResult {
  readonly fetched: number;
  readonly outcomes: ImportOutcomes;
  readonly sourcePagesMinted: readonly SourcePageRecord[];
  readonly targetsCreated: readonly TargetRecord[];
}

/**
 * Per-batch state a dry run carries between observations. Earlier preview
 * observations can change an author's profile or a live snapshot; later ones
 * must see those effects to predict the same outcomes as the write path.
 * Nothing here is persisted or visible outside the one preview call.
 */
export interface PreviewImportState {
  readonly authorsByNativeId: Map<string, AuthorRecord>;
  readonly authorsById: Map<string, AuthorRecord>;
  readonly interactionsById: Map<string, InteractionRecord>;
  readonly existingInteractionIdBySiloItem: Map<string, string>;
  readonly livePreviewInteractions: Set<string>;
  nextSyntheticId: number;
}

export function createPreviewImportState(): PreviewImportState {
  return {
    authorsByNativeId: new Map(),
    authorsById: new Map(),
    interactionsById: new Map(),
    existingInteractionIdBySiloItem: new Map(),
    livePreviewInteractions: new Set(),
    nextSyntheticId: 0,
  };
}

/**
 * The one batch walk behind both offline import modes. Each item goes through
 * the same observer in the same order; only the observer's mode changes
 * whether writes are persisted. Delivery stays with the caller because a
 * preview never delivers and a commit runs it after the whole walk.
 */
export async function runOfflineImportBatch<Item>(
  options: OfflineImportBatchOptions<Item>,
): Promise<OfflineImportBatchResult> {
  const tally = emptyObservationTally();
  const mode: OfflineObservationMode = options.mode === 'preview' ? 'import-preview' : 'import';
  for (const item of options.items) {
    const observed = await options.observe(item, mode);
    tallyObservation(tally, observed);
  }
  return {
    fetched: options.items.length,
    outcomes: importOutcomesFromTally(tally),
    sourcePagesMinted: tally.sourcePagesMinted,
    targetsCreated: tally.targetsCreated,
  };
}
