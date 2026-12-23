import { AdminHttpError } from '../errors.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import { ErrorEnvelopeRef } from '../schemas/common.ts';
import {
  ExaminedInteractionCollectionSchema,
  InteractionCollectionSchema,
  InteractionDetailResourceRef,
  InteractionParamsSchema,
  InteractionQuerySchema,
  InteractionsListQuerySchema,
  SourcePageParamsSchema,
  SourcePageResourceRef,
  TargetParamsSchema,
  TargetResendBodySchema,
  TargetResourceRef,
} from '../schemas/interactions.ts';
import type {
  ExaminedInteractionCollection,
  InteractionCollection,
  InteractionDetailResource,
  SourcePageResource,
  TargetResource,
} from '../schemas/interactions.ts';
import {
  examinedInteractionResource,
  interactionDetailResource,
  interactionSummaryResource,
  sourcePageResource,
  targetResource,
} from '../views/interactions.ts';
import {
  renderInteractionDetailShell,
  renderInteractionsShell,
} from '../views/interactions-shell.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The Interactions family (ticket 49): the Eta page shells, the RESTful
 * interaction resources and the target resend subresource.
 *
 * The route schemas (ticket 78, ADR-0041) own the request and response shapes:
 * the closed scope query with its two exact spellings, non-blank id path
 * parameters, closed empty query strings, the closed empty resend body, every
 * contractual error envelope and the nested interaction, examined, source-page
 * and target resources. Domain data, existence outcomes and the resend state
 * gate stay on the administration surface; trimming and domain messages stay
 * in the application.
 */
export function registerInteractionsRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/interactions', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(renderInteractionsShell(adminRoot, admin.navigation?.tabs)),
  );

  plugin.get('/interactions/:id', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(renderInteractionDetailShell(adminRoot, admin.navigation?.tabs)),
  );

  plugin.get(
    '/api/interactions',
    {
      schema: {
        tags: ['Interactions'],
        summary: 'List recorded interactions',
        description:
          'Returns recorded interactions for the chosen scope. The default scope lists ' +
          'interactions with at least one target; all also lists targetless and gone ' +
          'interactions. An absent scope means default.',
        operationId: 'listInteractions',
        querystring: InteractionsListQuerySchema,
        response: {
          200: InteractionCollectionSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<InteractionCollection> => {
      const scope = request.query.scope ?? 'default';
      const views = await admin.listInteractionViews(scope);
      return { items: views.map(interactionSummaryResource), scope };
    },
  );

  plugin.get(
    '/api/interactions/:interactionId',
    {
      schema: {
        tags: ['Interactions'],
        summary: 'Read one recorded interaction',
        description:
          'Returns one recorded interaction with its account labels, read-only source page ' +
          'and targets. An unknown interaction id answers 404.',
        operationId: 'getInteraction',
        params: InteractionParamsSchema,
        querystring: InteractionQuerySchema,
        response: {
          200: InteractionDetailResourceRef,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<InteractionDetailResource> => {
      const id = request.params.interactionId;
      const view = await admin.getInteractionView(id);
      if (view === undefined) {
        throw new AdminHttpError(404, `no such interaction: ${id}`);
      }
      return interactionDetailResource(view);
    },
  );

  plugin.get(
    '/api/examined-interactions',
    {
      schema: {
        tags: ['Interactions'],
        summary: 'List examined interactions without a Webmention',
        description:
          'Returns the process-local examined-without-a-Webmention window with its account labels.',
        operationId: 'listExaminedInteractions',
        querystring: InteractionQuerySchema,
        response: {
          200: ExaminedInteractionCollectionSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (): Promise<ExaminedInteractionCollection> => ({
      items: (await admin.listExaminedViews()).map(examinedInteractionResource),
    }),
  );

  plugin.post(
    '/api/targets/:targetId/resends',
    {
      schema: {
        tags: ['Interactions'],
        summary: 'Resend one target',
        description:
          'Stages one failed, errored or sent target for immediate redelivery and returns the ' +
          'target after the attempt. An unknown target answers 404 and a non-resendable ' +
          'delivery state answers 409. An absent body or an empty object is accepted.',
        operationId: 'resendTarget',
        params: TargetParamsSchema,
        querystring: InteractionQuerySchema,
        body: TargetResendBodySchema,
        response: {
          200: TargetResourceRef,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          409: ErrorEnvelopeRef,
          413: ErrorEnvelopeRef,
          415: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
      // A request with neither body nor content type reaches the schema as an
      // absent body; an empty resend body is the schema's empty object.
      preValidation: async (request) => {
        if (request.body === undefined) request.body = {};
      },
    },
    async (request): Promise<TargetResource> => {
      const outcome = await admin.resendTarget(request.params.targetId);
      if (outcome.kind === 'not-found') {
        throw new AdminHttpError(404, `no such target: ${request.params.targetId}`);
      }
      if (outcome.kind === 'not-resendable') {
        throw new AdminHttpError(409, outcome.message);
      }
      return targetResource(outcome.target);
    },
  );

  plugin.delete(
    '/api/source-pages/:pageId',
    {
      schema: {
        tags: ['Interactions'],
        summary: 'Tombstone one source page',
        description:
          'Operator-tombstones one source page and returns the updated tombstone resource. ' +
          'Every historical target is queued for redelivery once; a repeated delete of an ' +
          'existing tombstone answers 200 with the same resource and queues nothing further. ' +
          'An unknown or absent source page answers 404.',
        operationId: 'tombstoneSourcePage',
        params: SourcePageParamsSchema,
        querystring: InteractionQuerySchema,
        response: {
          200: SourcePageResourceRef,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<SourcePageResource> => {
      const outcome = await admin.tombstoneSourcePage(request.params.pageId);
      if (outcome.kind === 'not-found') {
        throw new AdminHttpError(404, `no such source page: ${request.params.pageId}`);
      }
      const resource = sourcePageResource(outcome.page, outcome.publicUrl);
      if (resource === null) {
        throw new AdminHttpError(404, `no such source page: ${request.params.pageId}`);
      }
      return resource;
    },
  );
}
