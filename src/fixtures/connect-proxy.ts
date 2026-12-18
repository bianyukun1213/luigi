import { STATUS_CODES, createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';

import type { IncomingHttpHeaders } from 'node:http';

/**
 * A tiny local HTTP CONNECT proxy.
 *
 * It does not resolve any target name: a test supplies the address each CONNECT
 * authority maps to. That is what a sidecar proxy does with its own DNS, scaled
 * down to a loopback that can be reached without a certificate for the proxy.
 */

export interface ProxyConnectRecord {
  readonly authority: string;
  readonly headers: IncomingHttpHeaders;
}

export interface ProxyTarget {
  readonly host: string;
  readonly port: number;
}

export interface ConnectProxyOptions {
  /** The address the test proxy dials for a CONNECT authority; undefined refuses the tunnel. */
  readonly route: (authority: string) => ProxyTarget | undefined;
  /** Status line used when `route` refuses; defaults to 502. */
  readonly refusalStatus?: number;
  /** Accept the CONNECT and never answer, so a test can abort while it waits. */
  readonly hold?: boolean;
}

export interface ConnectProxy {
  readonly url: string;
  readonly connects: readonly ProxyConnectRecord[];
  close(): Promise<void>;
}

export async function startConnectProxy(options: ConnectProxyOptions): Promise<ConnectProxy> {
  const connects: ProxyConnectRecord[] = [];
  const sockets = new Set<Socket>();
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  };

  const server = createServer();
  server.on('connect', (request, clientSocket: Socket, head: Buffer) => {
    track(clientSocket);
    const authority = request.url ?? '';
    connects.push({ authority, headers: request.headers });
    if (options.hold === true) return;
    const target = options.route(authority);
    if (target === undefined) {
      const status = options.refusalStatus ?? 502;
      clientSocket.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Proxy Error'}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`,
      );
      return;
    }

    const upstream = netConnect(target.port, target.host);
    track(upstream);
    upstream.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('close', () => upstream.destroy());
    upstream.on('close', () => clientSocket.destroy());
  });
  server.on('clientError', (_error, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${address.port}`,
    connects,
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
