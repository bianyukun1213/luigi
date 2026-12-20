import type { DeliveryState } from '../repository/interface.ts';

/**
 * Whether the operator may re-send one target through the existing manual
 * resend flow: a `failed` or `error` delivery, or a `sent` target whose
 * receiver later failed verification. `skipped`, `unsent` and terminal states
 * the flow does not cover are not resendable this way.
 *
 * The core's `resendTarget` gate and the admin view's Resend / Re-send anyway
 * controls share this rule so they can never disagree about which targets
 * offer an action.
 */
export function isResendableTargetState(state: DeliveryState): boolean {
  return state === 'failed' || state === 'error' || state === 'sent';
}
