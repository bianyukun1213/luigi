import { RESPONSE_TRUNCATED_HEADER } from './guarded-fetch.ts';
import type { GuardedFetch, GuardedResponse } from './guarded-fetch.ts';

export { RESPONSE_TRUNCATED_HEADER } from './guarded-fetch.ts';

/**
 * The instrumented client handed to extensions as `ExtensionContext.fetch`.
 *
 * Extensions get the same guarded transport the Webmention sender uses, so
 * HTTP/HTTPS only, public addresses only, a pinned checked address, bounded
 * redirects, a user agent, a timeout, and a response ceiling arrive without an
 * extension having to reimplement any of it (spec "Injected HTTP").
 *
 * The standard `fetch` shape is a small adapter over `GuardedFetch`. It admits
 * the two methods a silo extension needs to read: GET (including query strings
 * and auth headers) and a form-encoded POST. Anything else is refused rather
 * than silently turned into a GET.
 */

export interface SafeFetchOptions {
  readonly timeoutMs?: number;
  readonly sizeLimitBytes?: number;
}

export const defaultSafeFetchTimeoutMs = 15_000;
export const defaultSafeFetchSizeLimitBytes = 1_048_576;

export function createSafeFetch(
  guarded: GuardedFetch,
  options: SafeFetchOptions = {},
): typeof globalThis.fetch {
  const timeoutMs = options.timeoutMs ?? defaultSafeFetchTimeoutMs;
  const sizeLimitBytes = options.sizeLimitBytes ?? defaultSafeFetchSizeLimitBytes;

  const safeFetch = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : undefined;
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const headers = {
      ...headerRecord(request?.headers),
      ...headerRecord(init?.headers),
    };

    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (request?.signal !== undefined) signals.push(request.signal);
    if (init?.signal !== undefined && init.signal !== null) signals.push(init.signal);
    const signal = signals.length === 1 ? (signals[0] as AbortSignal) : AbortSignal.any(signals);

    if (method === 'GET') {
      const response = await guarded.fetchDocument(url, { headers, signal, sizeLimitBytes });
      return toResponse(response);
    }

    if (method === 'POST') {
      const form = formValues(init?.body ?? null);
      const response = await guarded.postForm(url, form, { headers, signal, sizeLimitBytes });
      return toResponse(response);
    }

    throw new TypeError(`the luigi HTTP client supports GET and form POST, not ${method}`);
  };

  return safeFetch as typeof globalThis.fetch;
}

type FetchInit = NonNullable<Parameters<typeof globalThis.fetch>[1]>;
type FetchHeaders = NonNullable<FetchInit['headers']>;
type FetchBody = FetchInit['body'];

function formValues(body: FetchBody): Record<string, string> {
  const values: Record<string, string> = {};
  if (body === undefined || body === null) return values;
  if (body instanceof URLSearchParams) {
    for (const [name, value] of body) values[name] = value;
    return values;
  }
  if (typeof body === 'string') {
    for (const [name, value] of new URLSearchParams(body)) values[name] = value;
    return values;
  }
  throw new TypeError(
    'the luigi HTTP client accepts a string or URLSearchParams body for a form POST',
  );
}

function headerRecord(headers: FetchHeaders | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (headers === undefined) return record;
  if (headers instanceof Headers) {
    headers.forEach((value, name) => {
      record[name] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) record[name] = value;
    return record;
  }
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value === 'string') record[name] = value;
  }
  return record;
}

function toResponse(response: GuardedResponse): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (value !== undefined) headers.set(name, value);
  }
  if (!response.complete) headers.set(RESPONSE_TRUNCATED_HEADER, '1');
  const bodyless = response.status === 204 || response.status === 205 || response.status === 304;
  // The binary bytes, not the UTF-8 text view, so an extension reading an image
  // with arrayBuffer() gets the exact bytes the server sent.
  return new Response(bodyless ? null : response.bytes, {
    status: response.status,
    headers,
  });
}
