import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isIP } from 'node:net';

import { isUnspecifiedAddress } from '../core/address-guard.ts';
import { errorMessage } from '../core/errors.ts';
import type { CredentialCipher } from '../core/credential-cipher.ts';
import { CredentialCipher as Cipher } from '../core/credential-cipher.ts';
import { normalizeBasePath } from '../core/opaque-id.ts';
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

export interface Configuration {
  /** Canonical own-site domains, deduplicated, in configured order. */
  readonly ownSites: readonly string[];
  /** The public origin and optional subdirectory source-page URLs are built from. */
  readonly publicUrl: string;
  /** Absolute path of the data directory. */
  readonly dataDir: string;
  readonly listen: ListenAddress;
  readonly adminToken: string;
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

  const baseDir =
    options.baseDir ??
    (options.configPath === undefined
      ? process.cwd()
      : dirname(resolve(options.configPath)));
  const dataDir = resolve(baseDir, dataDirValue);

  return {
    ownSites,
    publicUrl,
    dataDir,
    listen,
    adminToken,
    ...(extensions === undefined ? {} : { extensions }),
    ...(outboundProxy === undefined ? {} : { outboundProxy }),
  };
}

/** Read the configuration file once. A missing or unreadable file is a startup error. */
export function loadConfiguration(configPath: string): Configuration {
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
  return parseConfiguration(text, { configPath: resolved });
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
  const config = loadConfiguration(configPath);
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
