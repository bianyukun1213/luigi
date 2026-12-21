/**
 * An intentional HTTP failure raised by a migrated administration route. The
 * shared error handler sends this status and public message in Fastify's
 * standard error envelope; unexpected failures stay generic and are logged.
 */
export class AdminRouteError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AdminRouteError';
    this.statusCode = statusCode;
  }
}
