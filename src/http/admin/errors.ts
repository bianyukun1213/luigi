import type { AdminAuthorView } from './authors.ts';

/**
 * An intentional Luigi administration failure with a public 4xx status and
 * message. The central HTTP error policy renders it in Fastify's standard
 * error envelope and never logs it as an unexpected server failure. The
 * account routes also render it as the Accounts page for browser form
 * submissions and preserve the explicit 502 mapping.
 */
export class AdminHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AdminHttpError';
    this.statusCode = statusCode;
  }
}

/**
 * The one approved domain response with an extra field (ADR-0034): an
 * ambiguous author reference answers 409 with its candidate listing entries
 * beside the standard error fields. The central handler includes `candidates`
 * for this exact class and for no other error.
 */
export class AmbiguousAuthorReferenceError extends AdminHttpError {
  readonly candidates: readonly AdminAuthorView[];

  constructor(message: string, candidates: readonly AdminAuthorView[]) {
    super(409, message);
    this.name = 'AmbiguousAuthorReferenceError';
    this.candidates = candidates;
  }
}
