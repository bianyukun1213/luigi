import type { SiloExtension } from './interface.ts';

/**
 * An extension whose item type has been erased.
 *
 * The core never names a silo's item type: items flow from `fetchItems` into
 * `classify` and `normalize` without the pipeline knowing what they are.
 */
export type AnyExtension = SiloExtension<never>;

/** The registry. Extensions are registered here; third parties fork. */
export class ExtensionRegistry {
  readonly #byId = new Map<string, AnyExtension>();

  register<Item>(extension: SiloExtension<Item>): void {
    if (this.#byId.has(extension.id)) {
      throw new Error(`duplicate extension id: ${extension.id}`);
    }
    // Sound in the direction the core uses it: the core only ever passes an
    // item it received from this same extension back into this extension.
    this.#byId.set(extension.id, extension as unknown as AnyExtension);
  }

  get(id: string): AnyExtension | undefined {
    return this.#byId.get(id);
  }

  ids(): string[] {
    return [...this.#byId.keys()];
  }
}
