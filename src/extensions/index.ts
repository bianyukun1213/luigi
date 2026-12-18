import { ExtensionRegistry } from '../extension/registry.ts';

/**
 * The extensions a shipped `luigi serve` process knows.
 *
 * The registry is the single place a built-in silo extension is registered.
 * The core pipeline and this service name none; the Mastodon and Telegram
 * tickets add their extensions here. Until then a running process can serve
 * source pages and run the poll/delivery loops, while tests register fixture
 * extensions directly through the service options.
 */
export function createExtensionRegistry(): ExtensionRegistry {
  return new ExtensionRegistry();
}
