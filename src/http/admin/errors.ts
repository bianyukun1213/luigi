import type { AdminAuthorView } from './authors.ts';

/**
 * Luigi-originated administration failures that the central Fastify error
 * handler may answer with a public message. The status is restricted to 4xx
 * so an unexpected 5xx keeps the generic logged-only treatment.
 */
export class AdminRequestError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode > 499) {
      throw new RangeError(`an admin request error must carry a 4xx status, got ${statusCode}`);
    }
    super(message);
    this.name = 'AdminRequestError';
    this.statusCode = statusCode;
  }
}

/**
 * The one approved domain response with an extra field (ADR-0034): an
 * ambiguous author reference answers 409 with its candidate listing entries
 * beside the standard error fields. The central handler includes `candidates`
 * for this exact class and for no other error.
 */
export class AmbiguousAuthorReferenceError extends AdminRequestError {
  readonly candidates: readonly AdminAuthorView[];

  constructor(message: string, candidates: readonly AdminAuthorView[]) {
    super(409, message);
    this.name = 'AmbiguousAuthorReferenceError';
    this.candidates = candidates;
  }
}
