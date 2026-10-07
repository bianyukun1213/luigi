import type { DeliveryContext, DeliveryOutcome, DeliveryRequest, DeliveryTransport } from './transport.ts';

/**
 * A transport that performs no I/O.
 *
 * A deployment with delivery switched off records every target as skipped with
 * the reason `delivery-disabled`: nothing was delivered, and nothing was
 * consulted to find out where to deliver it. The record says exactly that,
 * rather than claiming an endpoint was missing. The transport that does the work
 * is `WebmentionTransport`; this stays for the operator who wants a poll loop
 * that studies interactions before it starts notifying anyone.
 */
export class NoopTransport implements DeliveryTransport {
  async deliver(request: DeliveryRequest, ctx: DeliveryContext): Promise<DeliveryOutcome> {
    ctx.logger.debug('delivery disabled; nothing sent', {
      source: request.source,
      target: request.target,
    });
    return { kind: 'skipped', reason: 'delivery-disabled' };
  }
}
