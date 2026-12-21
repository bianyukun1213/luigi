/**
 * An intentional Luigi administration failure with a public 4xx status and
 * message. The central HTTP error policy renders it in Fastify's standard
 * error envelope and never logs it as an unexpected server failure. The
 * account and authorization-flow routes preserve the explicit 502 mapping.
 */
export class AdminHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AdminHttpError';
    this.statusCode = statusCode;
  }
}
