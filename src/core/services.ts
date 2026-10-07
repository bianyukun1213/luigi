import type { Clock } from './clock.ts';
import type { Logger } from './logger.ts';
import type { Repository } from '../repository/interface.ts';

/**
 * What every core component is given, whatever it does.
 *
 * Stated once so a component's own options describe only what is particular to
 * it, and so a new ambient service is added in one place.
 */
export interface CoreServices {
  readonly repo: Repository;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /** Aborted on shutdown. Defaults to a signal that never aborts. */
  readonly signal?: AbortSignal;
}
