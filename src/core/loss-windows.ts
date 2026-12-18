import type { LossWindow } from '../extension/interface.ts';

/**
 * Validate and copy one loss window at a persistence or pipeline boundary.
 *
 * The extension hands the pipeline `Date` objects; SQLite hands back ISO
 * strings decoded from JSON. Both routes accept the same instant spellings and
 * enforce ordered bounds, so a malformed report cannot become a misleading gap.
 */
export function parseLossWindow(value: unknown): LossWindow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('malformed loss window: expected an object');
  }
  const record = value as Record<string, unknown>;
  const fromValue = record['from'];
  const toValue = record['to'];
  const reason = record['reason'];
  if (
    !(fromValue instanceof Date || typeof fromValue === 'string' || typeof fromValue === 'number') ||
    !(toValue instanceof Date || typeof toValue === 'string' || typeof toValue === 'number') ||
    typeof reason !== 'string'
  ) {
    throw new Error('malformed loss window: expected from, to, and a string reason');
  }
  const from = new Date(fromValue);
  const to = new Date(toValue);
  if (
    !Number.isFinite(from.getTime()) ||
    !Number.isFinite(to.getTime()) ||
    from.getTime() > to.getTime()
  ) {
    throw new Error('malformed loss window: bounds must be finite and ordered');
  }
  return { from, to, reason };
}
