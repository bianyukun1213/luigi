/**
 * Example canonical spellings shown as placeholders in the admin Blocklist
 * form. They live under the extensions area because the boundary check keeps
 * application names out of the core and the admin surface.
 */

/** Example canonical channel scope: `<extensionId>:<channelKey>`. */
export const BLOCKLIST_SCOPE_EXAMPLE = 'telegram:channel:-1001111';

/** Example canonical extension-wide scope: `<extensionId>:*`. */
export const BLOCKLIST_EXTENSION_WIDE_SCOPE_EXAMPLE = 'telegram:*';

/** Example canonical author identity. */
export const BLOCKLIST_AUTHOR_EXAMPLE = 'telegram:private:520334623';
