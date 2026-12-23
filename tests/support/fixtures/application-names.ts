/**
 * Application names the production source-tree boundary check looks for outside
 * src/extensions/.
 *
 * Keeping the list in test support keeps the boundary test free of application
 * names.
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
