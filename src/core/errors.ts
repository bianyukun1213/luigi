/** Errors the core raises when an extension breaks the contract. */

/**
 * An extension returned a classification outside the closed vocabulary.
 *
 * The core refuses to render it: a type the core cannot render would become a
 * source page a receiver cannot interpret, and allowing it would reopen the seam
 * the interaction-type table exists to close.
 */
/** The message of any thrown value, for startup and log lines. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class InvalidClassificationError extends Error {
  readonly extensionId: string;
  readonly value: unknown;

  constructor(extensionId: string, value: unknown) {
    super(
      `extension ${extensionId} classified an item as ${JSON.stringify(value)}, ` +
        `which is outside the core's interaction-type table`,
    );
    this.name = 'InvalidClassificationError';
    this.extensionId = extensionId;
    this.value = value;
  }
}
