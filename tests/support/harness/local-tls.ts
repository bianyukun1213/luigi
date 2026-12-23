import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:https';
import { createSecureContext, getCACertificates, setDefaultCACertificates } from 'node:tls';

import type { LocalServer, RecordedRequest, Responder } from './local-server.ts';
import { listenOnFetchableEphemeralPort } from '../../../src/http/fetch-port.ts';

/**
 * An HTTPS server and a test certificate for it.
 *
 * The proxy tests send real TLS through a CONNECT tunnel, so the target needs a
 * certificate this process trusts. The certificate is self-signed for
 * `example.test`, `localhost`, and `127.0.0.1`; it is a fixture, never a secret.
 */

const directory = join(import.meta.dirname, '..', 'fixtures', 'tls');
export const testCertificate = readFileSync(join(directory, 'example.pem'));
export const testPrivateKey = readFileSync(join(directory, 'example.key.pem'));

/** Trust the fixture certificate for this process and return a restore function. */
export function trustTestCertificate(): () => void {
  const before = getCACertificates('default');
  setDefaultCACertificates([...before, testCertificate.toString('utf8')]);
  return () => setDefaultCACertificates(before);
}

export interface TlsLocalServer extends LocalServer {
  /** The SNI names clients offered when the handshake began. */
  readonly servernames: readonly string[];
}

export async function startTlsServer(responder: Responder): Promise<TlsLocalServer> {
  const requests: RecordedRequest[] = [];
  const errors: Error[] = [];
  const servernames: string[] = [];
  const context = createSecureContext({ key: testPrivateKey, cert: testCertificate });

  const server = createServer(
    {
      key: testPrivateKey,
      cert: testCertificate,
      SNICallback: (servername, callback) => {
        servernames.push(servername);
        callback(null, context);
      },
    },
    (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const bodyBytes = Buffer.concat(chunks);
        const recorded: RecordedRequest = {
          method: request.method ?? '',
          path: request.url ?? '',
          headers: request.headers,
          body: bodyBytes.toString('utf8'),
          bodyBytes,
        };
        requests.push(recorded);
        responder(recorded, response);
      });
    },
  );

  server.on('clientError', (error) => errors.push(error));
  server.on('tlsClientError', (error) => errors.push(error));

  const bound = await listenOnFetchableEphemeralPort(server);

  return {
    origin: `https://example.test:${bound.port}`,
    requests,
    errors,
    servernames,
    seen(method, path) {
      return requests.filter(
        (request) => request.method === method && (path === undefined || request.path === path),
      );
    },
    close: bound.close,
  };
}
