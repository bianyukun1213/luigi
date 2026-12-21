/**
 * An expected administration failure that carries the HTTP status Luigi maps
 * it to. The central Fastify error handler keeps the public message of these
 * 4xx results; the account routes also render them as the Accounts page for
 * browser form submissions and preserve the explicit 502 mapping.
 */
export class AdminRouteError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AdminRouteError';
    this.statusCode = statusCode;
  }
}
