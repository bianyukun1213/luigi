import type { FastifyInstance } from 'fastify';

import { taskJson, taskView } from '../../../scheduling/task-registry.ts';
import { AdminHttpError } from '../errors.ts';
import { renderTasksShell } from '../views/tasks-shell.ts';
import type { AdminRouteContext } from './context.ts';

/**
 * The scheduled-tasks family (ticket 48): the Tasks Eta shell, the RESTful
 * task collection and item resources and the runs subresource.
 *
 * The run body keeps its strict schema: `force` is an optional real boolean,
 * extra fields are ignored, an empty object is an ordinary run and an absent
 * body (no content type) is validated as an empty object too. The old HTML
 * form route and the old `/run` RPC shape are removed without aliases.
 */
export function registerTasksRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/tasks', async (_request, reply) => {
    return reply.type('text/html; charset=utf-8').send(renderTasksShell(adminRoot));
  });

  plugin.get('/api/tasks', async () => {
    const tasks = await admin.listTaskViews();
    return { items: tasks.map(taskJson) };
  });

  plugin.get<{ Params: { taskId: string } }>('/api/tasks/:taskId', async (request) => {
    const id = request.params.taskId;
    const view = (await admin.listTaskViews()).find((task) => task.id === id);
    if (view === undefined) {
      throw new AdminHttpError(404, `no such scheduled task: ${id}`);
    }
    return taskJson(view);
  });

  plugin.post<{
    Params: { taskId: string };
    Body: { force?: boolean };
  }>(
    '/api/tasks/:taskId/runs',
    {
      schema: {
        body: {
          type: 'object',
          properties: { force: { type: 'boolean' } },
          additionalProperties: true,
        },
      },
      // A request with neither body nor content type reaches the schema as an
      // absent body; an ordinary run treats it as an empty input object.
      preValidation: async (request) => {
        if (request.body === undefined) request.body = {};
      },
    },
    async (request, reply) => {
      const descriptor = admin.triggerTask(request.params.taskId, {
        force: request.body.force === true,
      });
      return reply.code(202).send({ task: taskJson(await taskView(descriptor)) });
    },
  );
}
