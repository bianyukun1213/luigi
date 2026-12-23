/**
 * Ports the Fetch standard refuses before any connection ("bad ports").
 *
 * A loopback fixture that is addressed through global `fetch` cannot use one
 * of these ports, and an OS-chosen ephemeral port may land on one. `port 0`
 * means "pick a usable port", so the listener retries until the assignment is
 * outside this set.
 */
export const FETCH_FORBIDDEN_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

/** Whether Fetch refuses to connect to the port. */
export function isFetchForbiddenPort(port: number): boolean {
  return FETCH_FORBIDDEN_PORTS.has(port);
}

/** One bound ephemeral listener: the port the OS chose and how to release it. */
export interface FetchableEphemeralBinding {
  readonly port: number;
  close(): Promise<void>;
}

/** How many OS-chosen ports one ephemeral bind may try before it gives up. */
export const MAX_FETCHABLE_EPHEMERAL_BIND_ATTEMPTS = 8;

/** A listener that can bind an OS-chosen loopback port and then be released. */
export interface FetchableEphemeralServer {
  listen(port: number, host: string, callback?: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  off(event: 'error', listener: (error: Error) => void): unknown;
  address(): unknown;
  closeAllConnections?(): void;
  close(callback?: (error?: Error) => void): unknown;
}

/**
 * Bind an ephemeral listener until Fetch can address it.
 *
 * `attempt` performs one bind and returns it. A binding on a Fetch-forbidden
 * port is closed before the next attempt; a bind error propagates unchanged.
 * After the attempt limit the error names every forbidden port that was
 * released, so a failing run shows what the OS kept handing out.
 */
export async function bindFetchableEphemeralPort<T extends FetchableEphemeralBinding>(
  attempt: () => Promise<T>,
): Promise<T> {
  const released: number[] = [];
  for (let tries = 1; ; tries += 1) {
    const binding = await attempt();
    if (!isFetchForbiddenPort(binding.port)) return binding;
    released.push(binding.port);
    await binding.close();
    if (tries >= MAX_FETCHABLE_EPHEMERAL_BIND_ATTEMPTS) {
      throw new Error(
        `could not bind an ephemeral port Fetch accepts after ${MAX_FETCHABLE_EPHEMERAL_BIND_ATTEMPTS} attempts ` +
          `(forbidden ports: ${released.join(', ')})`,
      );
    }
  }
}

/**
 * Listen on `127.0.0.1` with an OS-chosen port until Fetch accepts the port.
 *
 * The server is re-listened after a forbidden assignment; `beforeClose` runs
 * once per release, for a fixture that tracks its own sockets. The returned
 * binding keeps the listener open and its `close` is idempotent.
 */
export async function listenOnFetchableEphemeralPort(
  server: FetchableEphemeralServer,
  beforeClose?: () => void,
): Promise<FetchableEphemeralBinding> {
  return bindFetchableEphemeralPort(async () => {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('error', onError);
        reject(error);
      };
      server.once('error', onError);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });
    const address = server.address() as { readonly port: number } | null;
    if (address === null || typeof address !== 'object') {
      throw new Error('an ephemeral listener must report its numeric port');
    }
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= new Promise<void>((resolve, reject) => {
        beforeClose?.();
        server.closeAllConnections?.();
        server.close((error) => (error ? reject(error) : resolve()));
      });
      return closing;
    };
    return { port: address.port, close };
  });
}
