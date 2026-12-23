import { taskView } from '../../../scheduling/task-registry.ts';
import { AdminHttpError } from '../errors.ts';
import { taskJson } from '../views/tasks.ts';
import type { TaskCollection, TaskJson, TaskRunAccepted } from '../schemas/tasks.ts';
import {
  TaskCollectionSchema,
  TaskParamsSchema,
  TaskQuerySchema,
  TaskResourceRef,
  TaskRunAcceptedSchema,
  TaskRunBodySchema,
} from '../schemas/tasks.ts';
import { ErrorEnvelopeRef } from '../schemas/common.ts';
import { renderTasksShell } from '../views/tasks-shell.ts';
import type { LuigiFastifyInstance } from '../../fastify-instance.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The scheduled-tasks family (ticket 48): the Tasks Eta shell, the RESTful
 * task collection and item resources and the runs subresource.
 *
 * The route schemas (ticket 73, ADR-0041) own the request and response shapes:
 * a closed run body with an optional real boolean `force`, a non-blank task id
 * path parameter, an empty closed query string, and the declared task resource
 * for every contractual status. Handlers keep the domain outcomes and the
 * response serializer owns which fields leave the server. A request with
 * neither body nor content type reaches the schema as an absent body; an
 * ordinary run treats it as an empty input object.
 */
export function registerTasksRoutes(
  plugin: LuigiFastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/tasks', async (_request, reply) => {
    return reply
      .type('text/html; charset=utf-8')
      .send(renderTasksShell(adminRoot, admin.navigation?.tabs));
  });

  plugin.get(
    '/api/tasks',
    {
      schema: {
        tags: ['Tasks'],
        summary: 'List scheduled tasks',
        description: 'Returns every registered scheduled task in canonical task order.',
        operationId: 'listTasks',
        querystring: TaskQuerySchema,
        response: {
          200: TaskCollectionSchema,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (): Promise<TaskCollection> => {
      const tasks = await admin.listTaskViews();
      return { items: tasks.map(taskJson) };
    },
  );

  plugin.get(
    '/api/tasks/:taskId',
    {
      schema: {
        tags: ['Tasks'],
        summary: 'Read one scheduled task',
        description: 'Returns one scheduled task by id.',
        operationId: 'getTask',
        params: TaskParamsSchema,
        querystring: TaskQuerySchema,
        response: {
          200: TaskResourceRef,
          400: ErrorEnvelopeRef,
          401: ErrorEnvelopeRef,
          404: ErrorEnvelopeRef,
          default: ErrorEnvelopeRef,
        },
      },
    },
    async (request): Promise<TaskJson> => {
      const id = request.params.taskId;
      const view = (await admin.listTaskViews()).find((task) => task.id === id);
      if (view === undefined) {
        throw new AdminHttpError(404, `no such scheduled task: ${id}`);
      }
      return taskJson(view);
    },
  );

  plugin.post(
    '/api/tasks/:taskId/runs',
    {
      schema: {
        tags: ['Tasks'],
        summary: 'Trigger one scheduled task run',
        description:
          'Wakes the scheduled task loop for an immediate pass and answers before the pass finishes. ' +
          'An absent body or an empty object is an ordinary run.',
        operationId: 'runTask',
        params: TaskParamsSchema,
        querystring: TaskQuerySchema,
        body: TaskRunBodySchema,
        response: {
          202: TaskRunAcceptedSchema,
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
      // absent body; an ordinary run treats it as an empty input object.
      preValidation: async (request) => {
        if (request.body === undefined) request.body = {};
      },
    },
    async (request, reply): Promise<TaskRunAccepted> => {
      const descriptor = admin.triggerTask(request.params.taskId, {
        force: request.body.force === true,
      });
      reply.code(202);
      return { task: taskJson(await taskView(descriptor)) };
    },
  );
}
