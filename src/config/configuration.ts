import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isIP } from 'node:net';

import { isUnspecifiedAddress } from '../core/address-guard.ts';
import { errorMessage } from '../core/errors.ts';
import type { CredentialCipher } from '../core/credential-cipher.ts';
import { CredentialCipher as Cipher } from '../core/credential-cipher.ts';
import type { AvatarStorageCredentials } from '../core/avatar-storage.ts';
import { normalizeBasePath } from '../core/opaque-id.ts';

export type { AvatarStorageCredentials } from '../core/avatar-storage.ts';
import { canonicalDomain } from '../core/own-sites.ts';
import type { OutboundProxy } from '../delivery/guarded-fetch.ts';

/**
 * The one hand-written JSON configuration file (ADR-0009).
 *
 * It is read once at startup. `parseConfiguration` is the pure seam: JSON text
 * in, a validated value or an error naming the setting out. The file reader
 * only supplies the text and the directory a relative `dataDir` is resolved
 * against.
 */

/** The documented default location, relative to the working directory. */
export const DEFAULT_CONFIG_PATH = 'luigi.config.json';

export interface ListenAddress {
  readonly host: string;
  readonly port: number;
}

/**
 * Optional object storage for immutable, content-addressed avatars. The
 * endpoint is where uploads go; `publicBaseUrl` is the origin (and optional
 * path) rendered pages use, so a cache in front of the bucket is independent
 * from the upload endpoint.
 */
export interface AvatarStorageSettings {
  readonly endpoint: string;
  readonly bucket: string;
  readonly publicBaseUrl: string;
  readonly region: string;
  readonly keyPrefix: string;
  readonly forcePathStyle: boolean;
  readonly credentials: AvatarStorageCredentials;
}

/** The levels the serving logger accepts; core modules log through {@link Logger}. */
export const LOGGING_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type LoggingLevel = (typeof LOGGING_LEVELS)[number];

/**
 * Optional top-level `logging` settings after validation. The directory is
 * absolute and defaults to `<dataDir>/logs`; every other default matches the
 * documented example, so an absent block still produces rotating files.
 */
export interface LoggingSettings {
  readonly directory: string;
  readonly fileName: string;
  readonly level: LoggingLevel;
  readonly maxSize: string;
  readonly maxFiles: string;
  readonly zippedArchive: boolean;
}

export const DEFAULT_LOG_FILE_NAME = 'luigi-%DATE%.log';
export const DEFAULT_LOG_LEVEL: LoggingLevel = 'info';
export const DEFAULT_LOG_MAX_SIZE = '20m';
export const DEFAULT_LOG_MAX_FILES = '14d';
export const DEFAULT_LOG_ZIPPED_ARCHIVE = true;

export interface Configuration {
  /** Canonical own-site domains, deduplicated, in configured order. */
  readonly ownSites: readonly string[];
  /** The public origin and optional subdirectory source-page URLs are built from. */
  readonly publicUrl: string;
  /** Absolute path of the data directory. */
  readonly dataDir: string;
  readonly listen: ListenAddress;
  readonly adminToken: string;
  /** Parsed, always present; only `serve` builds file transports from it. */
  readonly logging: LoggingSettings;
  /**
   * Optional per-extension settings, keyed by registry id. The core validates
   * only that this is an object; an extension reads its own key.
   */
  readonly extensions?: Readonly<Record<string, unknown>>;
  /**
   * Optional HTTP proxy carrying silo extension requests. Webmention delivery
   * and own-site discovery keep using the direct guarded client.
   */
  readonly outboundProxy?: OutboundProxy;
  /**
   * Optional avatar storage. Absent means no avatar work is performed at all.
   * Credentials come from `avatarStorage.credentials` when present, otherwise
   * from the AWS environment variables.
   */
  readonly avatarStorage?: AvatarStorageSettings;
}

/** A configuration value that cannot be used, naming the setting to fix. */
export class ConfigurationError extends Error {
  readonly setting: string;

  constructor(setting: string, message: string) {
    super(message);
    this.name = 'ConfigurationError';
    this.setting = setting;
  }
}

export interface ParseConfigurationOptions {
  /** Included in messages so an operator knows which file is wrong. */
  readonly configPath?: string;
  /** Base for resolving a relative `dataDir`. Defaults to the config file's directory or cwd. */
  readonly baseDir?: string;
  /**
   * Environment used to read the storage credentials when `avatarStorage` is
   * present and its own `credentials` object is absent or null. Defaults to
   * `process.env`.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Validate one configuration document.
 *
 * Every message names the setting an operator has to edit; invalid JSON names
 * the file. Nothing is trimmed from the management token, because it is used
 * verbatim in the Authorization header and the cookie.
 */
export function parseConfiguration(
  text: string,
  options: ParseConfigurationOptions = {},
): Configuration {
  const where = options.configPath === undefined ? '' : ` (${options.configPath})`;
  let raw: unknown;
  try {
    raw = JSON.parse(stripBom(text));
  } catch (error) {
    throw new ConfigurationError(
      'config',
      `configuration file${where} contains invalid JSON: ${errorMessage(error)}`,
    );
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigurationError('config', `configuration${where} must be a JSON object`);
  }
  const object = raw as Record<string, unknown>;

  const ownSites = parseOwnSites(object['ownSites']);
  const publicUrl = parsePublicUrl(object['publicUrl']);
  const dataDirValue = requireNonEmptyString(object, 'dataDir');
  const listen = parseListen(object['listen']);
  const adminToken = parseAdminToken(object['adminToken']);
  const extensions = parseExtensions(object['extensions']);
  const outboundProxy = parseOutboundProxy(object['outboundProxy']);
  const avatarStorage = parseAvatarStorage(
    object['avatarStorage'],
    options.env ?? process.env,
  );

  const baseDir =
    options.baseDir ??
    (options.configPath === undefined
      ? process.cwd()
      : dirname(resolve(options.configPath)));
  const dataDir = resolve(baseDir, dataDirValue);
  const logging = parseLogging(object['logging'], baseDir, dataDir);

  return {
    ownSites,
    publicUrl,
    dataDir,
    listen,
    adminToken,
    logging,
    ...(extensions === undefined ? {} : { extensions }),
    ...(outboundProxy === undefined ? {} : { outboundProxy }),
    ...(avatarStorage === undefined ? {} : { avatarStorage }),
  };
}

/** Read the configuration file once. A missing or unreadable file is a startup error. */
export function loadConfiguration(
  configPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Configuration {
  const resolved = resolve(configPath);
  let text: string;
  try {
    text = readFileSync(resolved, 'utf8');
  } catch (error) {
    throw new ConfigurationError(
      'config',
      `cannot read configuration file ${resolved}: ${errorMessage(error)}`,
    );
  }
  return parseConfiguration(text, { configPath: resolved, env });
}

/** The validated non-secret settings together with the one credential cipher. */
export interface ServiceSettings {
  readonly config: Configuration;
  readonly credentialCipher: CredentialCipher;
}

/**
 * Startup's validation seam: read the file once, then validate the one
 * environment variable. Configuration is checked first so a bad file names its
 * setting before a missing key is reported.
 */
export function loadServiceSettings(
  configPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ServiceSettings {
  const config = loadConfiguration(configPath, env);
  const credentialCipher = Cipher.fromEnv(env);
  return { config, credentialCipher };
}

/** `host:port`, with brackets around an IPv6 host so it reads as one address. */
export function formatListenAddress(listen: ListenAddress): string {
  const host = isIP(listen.host) === 6 ? `[${listen.host}]` : listen.host;
  return `${host}:${listen.port}`;
}

/**
 * The address a local client can use to reach a listener. An unspecified bind
 * accepts loopback connections too; `127.0.0.1` and `::1` avoid browser and
 * client problems with the wildcard literal itself.
 */
export function formatClientListenAddress(listen: ListenAddress): string {
  const host = isUnspecifiedAddress(listen.host)
    ? isIP(listen.host) === 6
      ? '::1'
      : '127.0.0.1'
    : listen.host;
  return formatListenAddress({ host, port: listen.port });
}

// -- settings -----------------------------------------------------------------

function parseOwnSites(value: unknown): readonly string[] {
  if (value === undefined || value === null) {
    throw new ConfigurationError('ownSites', 'ownSites is required in the configuration');
  }
  if (!Array.isArray(value)) {
    throw new ConfigurationError('ownSites', 'ownSites must be an array of domains');
  }
  if (value.length === 0) {
    throw new ConfigurationError('ownSites', 'ownSites must contain at least one domain');
  }

  const domains: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new ConfigurationError(
        'ownSites',
        `ownSites must contain only domain strings; got ${JSON.stringify(entry)}`,
      );
    }
    const domain = canonicalDomain(entry);
    if (domain === null) {
      throw new ConfigurationError(
        'ownSites',
        `ownSites contains an invalid domain: ${JSON.stringify(entry)}`,
      );
    }
    if (!seen.has(domain)) {
      seen.add(domain);
      domains.push(domain);
    }
  }
  return domains;
}

function parsePublicUrl(value: unknown): string {
  if (value === undefined || value === null) {
    throw new ConfigurationError('publicUrl', 'publicUrl is required in the configuration');
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError(
      'publicUrl',
      'publicUrl must be an absolute http(s) URL, for example https://example.com/luigi',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new ConfigurationError(
      'publicUrl',
      `publicUrl must be an absolute http(s) URL: ${JSON.stringify(value)}`,
    );
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname === '') {
    throw new ConfigurationError(
      'publicUrl',
      `publicUrl must be an absolute http(s) URL: ${JSON.stringify(value)}`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ConfigurationError(
      'publicUrl',
      `publicUrl must name a public origin and optional path without credentials: ${JSON.stringify(value)}`,
    );
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new ConfigurationError(
      'publicUrl',
      `publicUrl must not contain a query string or fragment: ${JSON.stringify(value)}`,
    );
  }
  // A literal semicolon would end the admin cookie's Path attribute early.
  // Percent-encoding it keeps the pathname intact on the wire and in cookies.
  if (parsed.pathname.includes(';')) {
    throw new ConfigurationError(
      'publicUrl',
      `publicUrl pathname must not contain a semicolon; percent-encode it as %3B: ${JSON.stringify(value)}`,
    );
  }
  // Source pages are served at <path>/i/<opaqueId>. A trailing slash is
  // normalized so joining the source-page path never doubles a separator; a
  // root deployment keeps the historical origin-only value.
  return `${parsed.origin}${normalizeBasePath(parsed.pathname)}`;
}

function parseAdminToken(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError(
      'adminToken',
      'adminToken is required in the configuration and must be a non-empty string',
    );
  }
  return value;
}

function parseLogging(
  value: unknown,
  baseDir: string,
  dataDir: string,
): LoggingSettings {
  if (value === undefined) {
    return {
      directory: resolve(dataDir, 'logs'),
      fileName: DEFAULT_LOG_FILE_NAME,
      level: DEFAULT_LOG_LEVEL,
      maxSize: DEFAULT_LOG_MAX_SIZE,
      maxFiles: DEFAULT_LOG_MAX_FILES,
      zippedArchive: DEFAULT_LOG_ZIPPED_ARCHIVE,
    };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigurationError(
      'logging',
      'logging must be a JSON object with optional directory, fileName, level, maxSize, maxFiles and zippedArchive',
    );
  }
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (!LOGGING_FIELDS.has(key)) {
      throw new ConfigurationError(
        `logging.${key}`,
        `logging.${key} is not a recognized logging setting; allowed settings are ${[...LOGGING_FIELDS].join(', ')}`,
      );
    }
  }
  return {
    directory: parseLogDirectory(object['directory'], baseDir, dataDir),
    fileName: parseLogFileName(object['fileName']),
    level: parseLogLevel(object['level']),
    maxSize: parseLogMaxSize(object['maxSize']),
    maxFiles: parseLogMaxFiles(object['maxFiles']),
    zippedArchive: parseLogZippedArchive(object['zippedArchive']),
  };
}

const LOGGING_FIELDS: ReadonlySet<string> = new Set([
  'directory',
  'fileName',
  'level',
  'maxSize',
  'maxFiles',
  'zippedArchive',
]);

function parseLogDirectory(
  value: unknown,
  baseDir: string,
  dataDir: string,
): string {
  const setting = 'logging.directory';
  if (value === undefined) return resolve(dataDir, 'logs');
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError(
      setting,
      `${setting} must be a non-empty directory path`,
    );
  }
  return resolve(baseDir, value.trim());
}

function parseLogFileName(value: unknown): string {
  const setting = 'logging.fileName';
  if (value === undefined) return DEFAULT_LOG_FILE_NAME;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError(
      setting,
      `${setting} must be a plain file name containing %DATE%, for example ${DEFAULT_LOG_FILE_NAME}`,
    );
  }
  const bad = (detail: string): ConfigurationError =>
    new ConfigurationError(
      setting,
      `${setting} must be a plain file name containing %DATE%: ${detail}`,
    );
  if (!value.includes('%DATE%')) {
    throw bad('the %DATE% placeholder is required');
  }
  if (
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    /^[A-Za-z]:/.test(value) ||
    /[\u0000-\u001f\u007f<>:"|?*]/.test(value)
  ) {
    throw bad('path separators, traversal and invalid file-name characters are not allowed');
  }
  return value;
}

function parseLogLevel(value: unknown): LoggingLevel {
  const setting = 'logging.level';
  if (value === undefined) return DEFAULT_LOG_LEVEL;
  if (
    typeof value !== 'string' ||
    !(LOGGING_LEVELS as readonly string[]).includes(value)
  ) {
    throw new ConfigurationError(
      setting,
      `${setting} must be one of ${LOGGING_LEVELS.join(', ')}`,
    );
  }
  return value as LoggingLevel;
}

function parseLogMaxSize(value: unknown): string {
  const setting = 'logging.maxSize';
  if (value === undefined) return DEFAULT_LOG_MAX_SIZE;
  const bad = (detail: string): ConfigurationError =>
    new ConfigurationError(
      setting,
      `${setting} must be a positive size accepted by the rotating transport, for example 20m: ${detail}`,
    );
  if (typeof value !== 'string') {
    throw bad(`expected a string, got ${JSON.stringify(value)}`);
  }
  const text = value.trim();
  const match = /^((?:0\.)?\d+)([kmg])$/i.exec(text);
  if (match === null) {
    throw bad(`${JSON.stringify(value)} is not a positive k/m/g size`);
  }
  if (!(Number(match[1]) > 0)) {
    throw bad(`${JSON.stringify(value)} must be greater than zero`);
  }
  return text.toLowerCase();
}

function parseLogMaxFiles(value: unknown): string {
  const setting = 'logging.maxFiles';
  if (value === undefined) return DEFAULT_LOG_MAX_FILES;
  const bad = (detail: string): ConfigurationError =>
    new ConfigurationError(
      setting,
      `${setting} must be a positive retention count or a day count such as 14d: ${detail}`,
    );
  let text: string;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw bad(`${JSON.stringify(value)} is not a positive whole number`);
    }
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    throw bad(`expected a positive number or a string, got ${JSON.stringify(value)}`);
  }
  const match = /^(\d+)([dD]?)$/.exec(text);
  if (match === null || !(Number(match[1]) > 0) || !Number.isSafeInteger(Number(match[1]))) {
    throw bad(`${JSON.stringify(value)} is not a positive retention value`);
  }
  const amount = Number(match[1]);
  return match[2] === '' ? String(amount) : `${amount}d`;
}

function parseLogZippedArchive(value: unknown): boolean {
  const setting = 'logging.zippedArchive';
  if (value === undefined) return DEFAULT_LOG_ZIPPED_ARCHIVE;
  if (typeof value !== 'boolean') {
    throw new ConfigurationError(setting, `${setting} must be true or false`);
  }
  return value;
}

function parseExtensions(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ConfigurationError(
      'extensions',
      'extensions must be a JSON object keyed by extension id',
    );
  }
  return value as Readonly<Record<string, unknown>>;
}

/**
 * The outbound proxy is an HTTP proxy origin the operator placed on a network
 * the service can reach. CONNECT tunnels carry HTTPS, so the proxy sees the
 * target hostname and encrypted bytes; it needs no path, query, or credentials.
 * Omitting the setting or writing `null` keeps the direct guarded client.
 */
function parseOutboundProxy(value: unknown): OutboundProxy | undefined {
  if (value === undefined || value === null) return undefined;
  const bad = (detail: string): ConfigurationError =>
    new ConfigurationError(
      'outboundProxy',
      `outboundProxy must be an http:// proxy origin such as http://proxy:7890: ${detail}`,
    );
  if (typeof value !== 'string' || value.trim() === '') {
    throw bad(`expected a non-empty string, got ${JSON.stringify(value)}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw bad(`${JSON.stringify(value)} is not an absolute URL`);
  }
  if (parsed.protocol !== 'http:') {
    throw bad(`${JSON.stringify(value)} uses ${parsed.protocol}; only http:// proxies are supported`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw bad('proxy credentials are not supported; keep the proxy on a trusted network');
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw bad('a proxy origin takes no path, query string, or fragment');
  }
  const port = parsed.port === '' ? 80 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw bad('the proxy port must be between 1 and 65535');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (host === '') throw bad('the proxy host is empty');
  return { host, port };
}

/**
 * Validate the optional avatar storage block and resolve its credentials.
 * `avatarStorage.credentials` in the JSON document takes precedence; when that
 * object is absent or null, the AWS environment variables are the fallback.
 * Nothing here opens a socket: a storage outage at startup is discovered by
 * the durable avatar loop, never by a connectivity probe.
 */
function parseAvatarStorage(
  value: unknown,
  env: Readonly<Record<string, string | undefined>>,
): AvatarStorageSettings | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ConfigurationError(
      'avatarStorage',
      'avatarStorage must be a JSON object with endpoint, bucket, and publicBaseUrl',
    );
  }
  const object = value as Record<string, unknown>;

  const endpoint = parseAvatarEndpoint(object['endpoint']);
  const bucket = parseAvatarBucket(object['bucket']);
  const publicBaseUrl = parseAvatarPublicBaseUrl(object['publicBaseUrl']);
  const region = parseAvatarRegion(object['region']);
  const keyPrefix = parseAvatarKeyPrefix(object['keyPrefix']);
  const forcePathStyle = parseAvatarForcePathStyle(object['forcePathStyle']);
  const credentials = resolveAvatarCredentials(object['credentials'], env);

  return {
    endpoint,
    bucket,
    publicBaseUrl,
    region,
    keyPrefix,
    forcePathStyle,
    credentials,
  };
}

function parseAvatarEndpoint(value: unknown): string {
  const setting = 'avatarStorage.endpoint';
  if (value === undefined || value === null) {
    throw new ConfigurationError(setting, `${setting} is required when avatarStorage is configured`);
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError(
      setting,
      `${setting} must be an absolute http(s) URL, for example https://account.r2.cloudflarestorage.com`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new ConfigurationError(
      setting,
      `${setting} must be an absolute http(s) URL: ${JSON.stringify(value)}`,
    );
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname === '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new ConfigurationError(
      setting,
      `${setting} must be an absolute http(s) URL without credentials: ${JSON.stringify(value)}`,
    );
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new ConfigurationError(
      setting,
      `${setting} must not contain a query string or fragment: ${JSON.stringify(value)}`,
    );
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path === '/' ? '' : path}`;
}

function parseAvatarBucket(value: unknown): string {
  const setting = 'avatarStorage.bucket';
  if (value === undefined || value === null) {
    throw new ConfigurationError(setting, `${setting} is required when avatarStorage is configured`);
  }
  if (typeof value !== 'string' || value === '') {
    throw new ConfigurationError(setting, `${setting} must be a non-empty string`);
  }
  if (
    value.trim() !== value ||
    /\s/.test(value) ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..')
  ) {
    throw new ConfigurationError(
      setting,
      `${setting} must not contain whitespace, slashes, or '..': ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function parseAvatarPublicBaseUrl(value: unknown): string {
  const setting = 'avatarStorage.publicBaseUrl';
  if (value === undefined || value === null) {
    throw new ConfigurationError(setting, `${setting} is required when avatarStorage is configured`);
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError(
      setting,
      `${setting} must be an absolute http(s) URL, for example https://avatars.example.com`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new ConfigurationError(
      setting,
      `${setting} must be an absolute http(s) URL: ${JSON.stringify(value)}`,
    );
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname === ''
  ) {
    throw new ConfigurationError(
      setting,
      `${setting} must be an absolute http(s) URL: ${JSON.stringify(value)}`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ConfigurationError(
      setting,
      `${setting} must not contain credentials: ${JSON.stringify(value)}`,
    );
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new ConfigurationError(
      setting,
      `${setting} must not contain a query string or fragment: ${JSON.stringify(value)}`,
    );
  }
  return `${parsed.origin}${normalizeBasePath(parsed.pathname)}`;
}

function parseAvatarRegion(value: unknown): string {
  const setting = 'avatarStorage.region';
  if (value === undefined || value === null) return 'auto';
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError(
      setting,
      `${setting} must be a non-empty string such as "auto"`,
    );
  }
  return value.trim();
}

function parseAvatarKeyPrefix(value: unknown): string {
  const setting = 'avatarStorage.keyPrefix';
  if (value === undefined || value === null) return 'avatars/';
  if (typeof value !== 'string' || value === '') {
    throw new ConfigurationError(setting, `${setting} must be a non-empty relative path prefix`);
  }
  if (
    value.startsWith('/') ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#') ||
    /[\s\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new ConfigurationError(
      setting,
      `${setting} must be a path-safe relative prefix: ${JSON.stringify(value)}`,
    );
  }
  const withoutTrailing = value.replace(/\/+$/, '');
  if (withoutTrailing === '') {
    throw new ConfigurationError(
      setting,
      `${setting} must name at least one path segment: ${JSON.stringify(value)}`,
    );
  }
  const segments = withoutTrailing.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new ConfigurationError(
      setting,
      `${setting} must not contain empty, "." or ".." path segments: ${JSON.stringify(value)}`,
    );
  }
  return `${withoutTrailing}/`;
}

function parseAvatarForcePathStyle(value: unknown): boolean {
  const setting = 'avatarStorage.forcePathStyle';
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    throw new ConfigurationError(setting, `${setting} must be true or false`);
  }
  return value;
}

const AVATAR_CREDENTIAL_FIELDS: ReadonlySet<string> = new Set([
  'accessKeyId',
  'secretAccessKey',
  'sessionToken',
]);

function nonEmptyCredential(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function avatarCredentials(
  accessKeyId: string,
  secretAccessKey: string,
  sessionToken: string | undefined,
): AvatarStorageCredentials {
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken === undefined ? {} : { sessionToken }),
  };
}

/**
 * Pick the credential source: the JSON block wins when present, otherwise the
 * AWS environment variables. The two sources are never mixed.
 */
function resolveAvatarCredentials(
  value: unknown,
  env: Readonly<Record<string, string | undefined>>,
): AvatarStorageCredentials {
  if (value !== undefined && value !== null) {
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new ConfigurationError(
        'avatarStorage.credentials',
        'avatarStorage.credentials must be a JSON object with accessKeyId and secretAccessKey',
      );
    }
    const object = value as Record<string, unknown>;
    for (const name of Object.keys(object)) {
      if (!AVATAR_CREDENTIAL_FIELDS.has(name)) {
        const setting = `avatarStorage.credentials.${name}`;
        throw new ConfigurationError(setting, `${setting} is not a recognized setting`);
      }
    }
    const required = (name: 'accessKeyId' | 'secretAccessKey'): string => {
      const credential = nonEmptyCredential(object[name]);
      if (credential === undefined) {
        const setting = `avatarStorage.credentials.${name}`;
        throw new ConfigurationError(
          setting,
          `${setting} must be a non-empty string when avatarStorage.credentials is present`,
        );
      }
      return credential;
    };
    const accessKeyId = required('accessKeyId');
    const secretAccessKey = required('secretAccessKey');
    const rawSessionToken = object['sessionToken'];
    let sessionToken: string | undefined;
    if (rawSessionToken !== undefined && rawSessionToken !== null) {
      if (typeof rawSessionToken !== 'string') {
        throw new ConfigurationError(
          'avatarStorage.credentials.sessionToken',
          'avatarStorage.credentials.sessionToken must be a string when present',
        );
      }
      sessionToken = nonEmptyCredential(rawSessionToken);
    }
    return avatarCredentials(accessKeyId, secretAccessKey, sessionToken);
  }

  const accessKeyId = nonEmptyCredential(env['AWS_ACCESS_KEY_ID']);
  if (accessKeyId === undefined) {
    throw new ConfigurationError(
      'AWS_ACCESS_KEY_ID',
      'AWS_ACCESS_KEY_ID is required in the environment when avatarStorage is configured without avatarStorage.credentials',
    );
  }
  const secretAccessKey = nonEmptyCredential(env['AWS_SECRET_ACCESS_KEY']);
  if (secretAccessKey === undefined) {
    throw new ConfigurationError(
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SECRET_ACCESS_KEY is required in the environment when avatarStorage is configured without avatarStorage.credentials',
    );
  }
  return avatarCredentials(
    accessKeyId,
    secretAccessKey,
    nonEmptyCredential(env['AWS_SESSION_TOKEN']),
  );
}

function requireNonEmptyString(object: Record<string, unknown>, name: string): string {
  const value = object[name];
  if (value === undefined || value === null) {
    throw new ConfigurationError(name, `${name} is required in the configuration`);
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigurationError(name, `${name} must be a non-empty string`);
  }
  return value.trim();
}

function parseListen(value: unknown): ListenAddress {
  const bad = (detail: string): ConfigurationError =>
    new ConfigurationError(
      'listen',
      `listen must be a host:port address: ${detail}`,
    );

  if (value === undefined || value === null) {
    throw new ConfigurationError('listen', 'listen is required in the configuration');
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw bad('expected host:port');
  }

  const text = value.trim();
  let host: string;
  let portText: string;

  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end === -1 || text[end + 1] !== ':') {
      throw bad(`${JSON.stringify(value)} is not host:port`);
    }
    host = text.slice(1, end);
    portText = text.slice(end + 2);
  } else {
    const colon = text.lastIndexOf(':');
    if (colon <= 0 || text.indexOf(':') !== colon) {
      throw bad(`${JSON.stringify(value)} is not host:port (bracket an IPv6 address)`);
    }
    host = text.slice(0, colon);
    portText = text.slice(colon + 1);
  }

  if (!/^\d+$/.test(portText)) {
    throw bad(`port in ${JSON.stringify(value)} is not a number`);
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw bad(`port in ${JSON.stringify(value)} must be between 0 and 65535`);
  }
  if (host === '') {
    throw bad('host is empty');
  }

  const normalizedHost = host.toLowerCase().replace(/\.$/, '');
  return { host: normalizedHost, port };
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
