import type { FastifyInstance } from 'fastify';

import { taskJson, taskView } from '../../../scheduling/task-registry.ts';
import { renderTasksPage } from '../views/tasks.ts';
import type { AdminRouteContext } from './context.ts';
import { firstRequestValue } from './request-values.ts';

/**
 * The scheduled-tasks family (ticket 39): the Tasks page, the JSON task list,
 * the browser `Run now` form and the JSON trigger API.
 *
 * The JSON trigger keeps its strict schema: `force` is an optional real
 * boolean, extra fields are ignored, an empty object is an ordinary run and an
 * absent body (no content type) is validated as an empty object too. The form
 * route keeps the HTML checkbox semantics over the first submitted value.
 */
export function registerTasksRoutes(
  plugin: FastifyInstance,
  context: AdminRouteContext,
): void {
  const { admin, adminRoot } = context;

  plugin.get('/tasks', async (_request, reply) => {
    const tasks = await admin.listTaskViews();
    return reply.type('text/html; charset=utf-8').send(renderTasksPage(tasks, adminRoot));
  });

  plugin.get('/api/tasks', async () => ({
    tasks: (await admin.listTaskViews()).map(taskJson),
  }));

  plugin.post<{
    Params: { id: string };
    Body: { force?: boolean };
  }>(
    '/api/tasks/:id/run',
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
      const descriptor = admin.triggerTask(request.params.id, {
        force: request.body.force === true,
      });
      return reply.code(202).send({ task: taskJson(await taskView(descriptor)) });
    },
  );

  plugin.post<{
    Params: { id: string };
    Body: Record<string, unknown> | undefined;
  }>('/tasks/:id/run', async (request, reply) => {
    const force = formForce(firstRequestValue(request.body, 'force'));
    admin.triggerTask(request.params.id, { force });
    return reply.redirect(`${adminRoot}/tasks`, 303);
  });
}

/**
 * Read a submitted checkbox: absence is ordinary, and the usual "not checked"
 * spellings stay ordinary too. Any checked value (`on`, `true`, `1`, …) forces.
 */
function formForce(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return !['', 'false', '0', 'off', 'no'].includes(normalized);
}
