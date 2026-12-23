/**
 * Retired vocabulary spellings, assembled from fragments so the rejected names
 * never appear verbatim in living source text.
 *
 * These exist only for rejection checks and negative assertions; they are never
 * accepted aliases.
 */

/** The mapping import field that was renamed to `siloCopyUrl`. */
export const RETIRED_LINK_FIELD = ['silo', 'Url'].join('');

/** The plural form of the retired link field, formerly carried in log payloads. */
export const RETIRED_LINK_FIELDS = ['silo', 'Urls'].join('');

/** The retired poll count field, renamed to `siloPosts`. */
export const RETIRED_COUNT_FIELD = ['own', 'Posts'].join('');

/** The retired prose term for a silo post. */
export const RETIRED_POST_PHRASE = ['own', 'post'].join(' ');

/** The retired interaction classification literal, replaced by `'silo-post'`. */
export const RETIRED_CLASSIFICATION = ['own', 'post'].join('-');
