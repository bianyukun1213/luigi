/**
 * Application names the source-tree boundary check looks for outside this
 * directory.
 *
 * Keeping the list here lets the check itself live with the other boundary
 * tests and contain no application name.
 */
export const APPLICATION_NAMES = [
  'mastodon',
  'telegram',
  'bluesky',
  'bsky',
  'github',
  'twitter',
  'flickr',
  'reddit',
  'facebook',
  'instagram',
  'linkedin',
  'youtube',
  'tiktok',
  'substack',
  'nostr',
  'activitypub',
  'atproto',
] as const;
