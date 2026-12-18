import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { S3ClientConfig } from '@aws-sdk/client-s3';

import type { GuardedFetch, GuardedResponse } from '../delivery/guarded-fetch.ts';
import type { AvatarMediaType } from './avatar.ts';
import { errorMessage } from './errors.ts';

/**
 * Public object storage for avatars, written through the official S3 SDK.
 *
 * The SDK signs the one PutObject request it is asked for; a custom request
 * handler carries that already-prepared request (path, query, signed headers,
 * exact body bytes) through the guarded transport, so uploads follow the same
 * direct address rules or operator-configured CONNECT proxy as every other
 * request. The SDK's own retries are disabled: the durable avatar job queue is
 * the single retry owner.
 */

export const IMMUTABLE_AVATAR_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export const defaultAvatarUploadTimeoutMs = 30_000;
export const defaultAvatarUploadResponseLimitBytes = 1_048_576;

export interface AvatarUploadInput {
  readonly bytes: Uint8Array;
  readonly mediaType: AvatarMediaType;
  /** `${contentHash}.${extension}`, without the configured key prefix. */
  readonly key: string;
  readonly contentHash: string;
}

export interface AvatarUploadResult {
  readonly url: string;
}

export interface AvatarUploader {
  upload(avatar: AvatarUploadInput): Promise<AvatarUploadResult>;
  /**
   * The public URL for a content key, without the configured key prefix. The
   * shipped S3 store always provides it; injectable uploaders may omit it and
   * rely on the URL their upload resolves with.
   */
  publicUrl?(key: string): string;
}

export interface AvatarStorageCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface S3AvatarStorageOptions {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly publicBaseUrl: string;
  readonly keyPrefix: string;
  readonly forcePathStyle: boolean;
  readonly credentials: AvatarStorageCredentials;
  /** The proxy-aware guarded client. */
  readonly guarded: GuardedFetch;
  readonly timeoutMs?: number;
  readonly responseSizeLimitBytes?: number;
}

/** A failed upload, carrying only status/code/message safe to log. */
export class AvatarUploadError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, options: { status?: number; code?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AvatarUploadError';
    this.status = options.status;
    this.code = options.code;
  }
}

export class S3AvatarStorage implements AvatarUploader {
  readonly #endpoint: string;
  readonly #region: string;
  readonly #bucket: string;
  readonly #publicBaseUrl: string;
  readonly #keyPrefix: string;
  readonly #forcePathStyle: boolean;
  readonly #credentials: AvatarStorageCredentials;
  readonly #guarded: GuardedFetch;
  readonly #timeoutMs: number;
  readonly #responseSizeLimitBytes: number;
  #client: S3Client | undefined;

  constructor(options: S3AvatarStorageOptions) {
    this.#endpoint = options.endpoint;
    this.#region = options.region;
    this.#bucket = options.bucket;
    this.#publicBaseUrl = options.publicBaseUrl;
    this.#keyPrefix = options.keyPrefix;
    this.#forcePathStyle = options.forcePathStyle;
    this.#credentials = options.credentials;
    this.#guarded = options.guarded;
    this.#timeoutMs = options.timeoutMs ?? defaultAvatarUploadTimeoutMs;
    this.#responseSizeLimitBytes =
      options.responseSizeLimitBytes ?? defaultAvatarUploadResponseLimitBytes;
  }

  /** The public URL for a content key. No network request is made. */
  publicUrl(key: string): string {
    return `${this.#publicBaseUrl}/${this.#keyPrefix}${key}`;
  }

  /** Send one PutObject. One attempt; any thrown error is sanitized for logs. */
  async upload(avatar: AvatarUploadInput): Promise<AvatarUploadResult> {
    const client = this.#client ?? (this.#client = this.#buildClient());
    const command = new PutObjectCommand({
      Bucket: this.#bucket,
      Key: `${this.#keyPrefix}${avatar.key}`,
      Body: avatar.bytes,
      ContentType: avatar.mediaType,
      CacheControl: IMMUTABLE_AVATAR_CACHE_CONTROL,
    });
    try {
      await client.send(command);
    } catch (error) {
      throw sanitizedUploadError(error, this.#credentials);
    }
    return { url: this.publicUrl(avatar.key) };
  }

  destroy(): void {
    this.#client?.destroy();
    this.#client = undefined;
  }

  #buildClient(): S3Client {
    const handler = createGuardedS3Handler(
      this.#guarded,
      this.#timeoutMs,
      this.#responseSizeLimitBytes,
    );
    const credentials = this.#credentials;
    return new S3Client({
      endpoint: this.#endpoint,
      region: this.#region,
      forcePathStyle: this.#forcePathStyle,
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        ...(credentials.sessionToken === undefined
          ? {}
          : { sessionToken: credentials.sessionToken }),
      },
      maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      // The handler implements the smithy HttpHandler contract structurally;
      // the SDK's public input type is a wider union that includes plain
      // objects, so the assertion is only to name that contract here.
      requestHandler: handler as unknown as S3ClientConfig['requestHandler'],
    });
  }
}

// -- the SDK request handler -------------------------------------------------

interface S3SdkRequest {
  readonly method: string;
  readonly protocol: string;
  readonly hostname: string;
  readonly port?: number;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | readonly string[] | null>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

interface S3SdkResponse {
  readonly statusCode: number;
  readonly reason?: string;
  readonly headers: Record<string, string>;
  readonly body?: Uint8Array;
}

interface S3HandlerOptions {
  readonly abortSignal?: AbortSignal;
}

interface S3SdkHandler {
  readonly metadata: { readonly handlerProtocol: string };
  handle(request: S3SdkRequest, options?: S3HandlerOptions): Promise<{ response: S3SdkResponse }>;
}

function createGuardedS3Handler(
  guarded: GuardedFetch,
  timeoutMs: number,
  sizeLimitBytes: number,
): S3SdkHandler {
  return {
    metadata: { handlerProtocol: 'http/1.1' },
    async handle(request, options) {
      if (request.method !== 'PUT') {
        throw new Error(`the avatar storage client only supports PUT, not ${request.method}`);
      }
      const url = sdkRequestUrl(request);
      const body = await requestBodyBytes(request.body);
      const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
      if (options?.abortSignal !== undefined) signals.push(options.abortSignal);
      const signal = signals.length === 1 ? (signals[0] as AbortSignal) : AbortSignal.any(signals);

      const response: GuardedResponse = await guarded.putObject(url, {
        headers: { ...request.headers },
        body,
        signal,
        sizeLimitBytes,
      });

      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined) headers[name] = value;
      }
      return {
        response: {
          statusCode: response.status,
          headers,
          body: response.bytes,
        },
      };
    },
  };
}

/**
 * Rebuild the URL from the fields the SDK prepared, without re-encoding or
 * otherwise altering its path or query. `request.path` already carries the
 * percent-encoded S3 key; `request.query` is serialized in the same sorted,
 * RFC-3986-escaped form the SDK's Node handler uses.
 */
function sdkRequestUrl(request: S3SdkRequest): string {
  let hostname = request.hostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }
  const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname;
  const port = request.port === undefined || request.port === null ? '' : `:${request.port}`;
  const path = request.path.startsWith('/') ? request.path : `/${request.path}`;
  const query = request.query === undefined ? '' : buildSdkQueryString(request.query);
  return `${request.protocol}//${host}${port}${path}${query === '' ? '' : `?${query}`}`;
}

function buildSdkQueryString(
  query: Readonly<Record<string, string | readonly string[] | null>>,
): string {
  const parts: string[] = [];
  for (const key of Object.keys(query).sort()) {
    const value = query[key];
    const escapedKey = escapeUriComponent(key);
    if (Array.isArray(value)) {
      for (const entry of value) parts.push(`${escapedKey}=${escapeUriComponent(String(entry))}`);
    } else if (value !== null && value !== undefined) {
      parts.push(`${escapedKey}=${escapeUriComponent(String(value))}`);
    } else {
      parts.push(escapedKey);
    }
  }
  return parts.join('&');
}

function escapeUriComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

async function requestBodyBytes(body: unknown): Promise<Uint8Array> {
  if (body === undefined || body === null) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (typeof body === 'object' && Symbol.asyncIterator in body) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  throw new Error('the S3 request body is not a byte sequence the guarded transport can send');
}

// -- sanitized errors --------------------------------------------------------

export function sanitizedUploadError(
  error: unknown,
  credentials: AvatarStorageCredentials,
): AvatarUploadError {
  if (error instanceof AvatarUploadError) {
    return error;
  }
  const record =
    typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
  const metadata =
    typeof record['$metadata'] === 'object' && record['$metadata'] !== null
      ? (record['$metadata'] as Record<string, unknown>)
      : {};
  const status = firstInteger(metadata['httpStatusCode'], record['statusCode'], record['status']);
  const rawCode = record['Code'] ?? record['code'] ?? record['name'];
  const code =
    typeof rawCode === 'string' && rawCode !== '' && rawCode !== 'Error' ? rawCode : undefined;
  let message = errorMessage(error);
  for (const secret of [
    credentials.accessKeyId,
    credentials.secretAccessKey,
    credentials.sessionToken,
  ]) {
    if (typeof secret === 'string' && secret !== '') {
      message = message.split(secret).join('[redacted]');
    }
  }
  message = message
    .replace(/authorization\s*[:=]\s*[^\r\n]+/gi, 'authorization: [redacted]')
    .replace(/Credential=[^,\s]+/gi, 'Credential=[redacted]')
    .replace(/Signature=[0-9a-f]+/gi, 'Signature=[redacted]');
  if (message.length > 500) message = `${message.slice(0, 500)}…`;
  if (message === '') {
    message = status === undefined ? 'the storage endpoint did not answer successfully' : 'the storage endpoint refused the upload';
  }
  const prefix = [status === undefined ? undefined : `status ${status}`, code]
    .filter((part): part is string => part !== undefined)
    .join(', ');
  return new AvatarUploadError(
    `avatar upload failed${prefix === '' ? '' : ` (${prefix})`}: ${message}`,
    {
      ...(status === undefined ? {} : { status }),
      ...(code === undefined ? {} : { code }),
      cause: error,
    },
  );
}

function firstInteger(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}
