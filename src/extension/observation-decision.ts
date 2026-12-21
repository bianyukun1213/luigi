/**
 * The shared admission cascade for one classified, normalized item.
 *
 * Polling/import (Pipeline) and the history bundle preview both must agree on
 * visibility, existing-record and blocklist decisions. Keeping the order and
 * outcomes here prevents the two from drifting while each caller keeps its own
 * storage side effects and preview counters.
 */

export type ObservationAdmission<Normalized> =
  | { readonly kind: 'existing'; readonly normalized: Normalized }
  | {
      readonly kind: 'refused';
      readonly reason: 'not-public' | 'blocklist';
      readonly normalized: Normalized;
    }
  | { readonly kind: 'admissible'; readonly normalized: Normalized };

export interface ObservationAdmissionInput<Normalized> {
  /** Whether an interaction already exists for this item id. */
  readonly existing: () => boolean | Promise<boolean>;
  readonly normalized: Normalized;
  /** Whether the silo considers the interaction public. */
  readonly isPublic: (normalized: Normalized) => boolean;
  /** Whether the blocklist refuses the new interaction. Checked only when no record exists. */
  readonly isBlocked: (normalized: Normalized) => boolean | Promise<boolean>;
}

/**
 * Decide how one normalized interaction enters the pipeline: visibility first,
 * then an existing record (which keeps updating and bypasses the blocklist),
 * then blocklist admission for a new record.
 */
export async function decideObservationAdmission<Normalized>(
  input: ObservationAdmissionInput<Normalized>,
): Promise<ObservationAdmission<Normalized>> {
  if (!input.isPublic(input.normalized)) {
    return { kind: 'refused', reason: 'not-public', normalized: input.normalized };
  }
  if (await input.existing()) {
    return { kind: 'existing', normalized: input.normalized };
  }
  if (await input.isBlocked(input.normalized)) {
    return { kind: 'refused', reason: 'blocklist', normalized: input.normalized };
  }
  return { kind: 'admissible', normalized: input.normalized };
}
