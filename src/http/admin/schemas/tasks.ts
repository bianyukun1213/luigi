import { Type, type Static } from '@sinclair/typebox';

import { TASK_IDS } from '../../../scheduling/task-registry.ts';
import { EmptyQuerySchema, NonBlankStringSchema } from './common.ts';

/**
 * The Tasks family route schemas (ADR-0041).
 *
 * These declarations own the Tasks request and response shapes. TypeScript
 * resource and handler types below come from the same schemas (`Static`).
 */

const NullableStringSchema = Type.Union([Type.String(), Type.Null()]);

export const TaskIdSchema = Type.Union(TASK_IDS.map((id) => Type.Literal(id)));

export const TaskKindSchema = Type.Union([
  Type.Literal('due-driven'),
  Type.Literal('fixed'),
]);

/** One task resource, with absent runtime values as explicit nulls. */
export const TaskResourceSchema = Type.Object(
  {
    id: TaskIdSchema,
    label: Type.String(),
    enabled: Type.Boolean(),
    forceSupported: Type.Boolean(),
    kind: TaskKindSchema,
    intervalMs: Type.Number(),
    running: Type.Boolean(),
    pendingWake: Type.Boolean(),
    pendingForce: Type.Boolean(),
    nextCheckAt: NullableStringSchema,
    nextDueAt: NullableStringSchema,
    lastStartedAt: NullableStringSchema,
    lastFinishedAt: NullableStringSchema,
    lastSummary: NullableStringSchema,
    lastError: NullableStringSchema,
    disabledReason: NullableStringSchema,
  },
  {
    $id: 'Task',
    title: 'Task',
    additionalProperties: false,
  },
);

/** A typed reference to the registered shared Task resource component. */
export const TaskResourceRef = Type.Ref(TaskResourceSchema);

/** `GET /api/tasks` */
export const TaskCollectionSchema = Type.Object(
  { items: Type.Array(TaskResourceRef) },
  { additionalProperties: false },
);

/** The task id path parameter for `GET /api/tasks/{taskId}` and run triggers. */
export const TaskParamsSchema = Type.Object(
  { taskId: NonBlankStringSchema },
  { additionalProperties: false },
);

/** `POST /api/tasks/{taskId}/runs`: optional real boolean, no other keys. */
export const TaskRunBodySchema = Type.Object(
  { force: Type.Optional(Type.Boolean()) },
  { additionalProperties: false },
);

/** The accepted run trigger answers 202 with the current task resource. */
export const TaskRunAcceptedSchema = Type.Object(
  { task: TaskResourceRef },
  { additionalProperties: false },
);

/** Shared closed query shape for the read and run operations. */
export const TaskQuerySchema = EmptyQuerySchema;

export type TaskId = Static<typeof TaskIdSchema>;
export type TaskKind = Static<typeof TaskKindSchema>;
export type TaskJson = Static<typeof TaskResourceSchema>;
export type TaskCollection = Static<typeof TaskCollectionSchema>;
export type TaskParams = Static<typeof TaskParamsSchema>;
export type TaskRunBody = Static<typeof TaskRunBodySchema>;
export type TaskRunAccepted = Static<typeof TaskRunAcceptedSchema>;
