import { Worker } from 'node:worker_threads';

import type { FeedDocumentInput, ParsedFeedDocument } from './feed-parser.ts';
import type { ParseWorkerResponse } from './feed-parser-worker.ts';

/**
 * The main-thread client of the feed parser worker (ADR-0007).
 *
 * A run owns one worker and sends it one page at a time. The worker never sees
 * the repository or the clock, and its result is bounded to the page that was
 * just parsed. Closing the parser terminates the worker and rejects any
 * in-flight parse, which is what makes an aborted crawl stop promptly.
 */

export interface FeedDocumentParser {
  parse(input: FeedDocumentInput): Promise<ParsedFeedDocument>;
  close(): Promise<void>;
}

interface PendingParse {
  readonly resolve: (result: ParsedFeedDocument) => void;
  readonly reject: (error: Error) => void;
}

const WORKER_URL = new URL('./feed-parser-worker.ts', import.meta.url);

export class WorkerFeedParser implements FeedDocumentParser {
  #worker: Worker | undefined;
  readonly #pending = new Map<number, PendingParse>();
  #nextId = 0;
  #closed = false;

  parse(input: FeedDocumentInput): Promise<ParsedFeedDocument> {
    if (this.#closed) {
      return Promise.reject(new Error('the feed parser is closed'));
    }
    const worker = this.#ensureWorker();
    const id = ++this.#nextId;
    return new Promise<ParsedFeedDocument>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, input });
      } catch (error) {
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    const worker = this.#worker;
    this.#worker = undefined;
    this.#rejectPending(new Error('the feed parser was closed'));
    if (worker !== undefined) {
      await worker.terminate();
    }
  }

  #ensureWorker(): Worker {
    if (this.#worker !== undefined) return this.#worker;
    const worker = new Worker(WORKER_URL);
    worker.on('message', (message: unknown) => {
      const response = message as ParseWorkerResponse;
      const pending = this.#pending.get(response.id);
      if (pending === undefined) return;
      this.#pending.delete(response.id);
      if (response.ok) {
        pending.resolve(response.result);
      } else {
        pending.reject(new Error(response.error));
      }
    });
    worker.on('error', (error) => {
      if (this.#worker !== worker) return;
      this.#worker = undefined;
      this.#rejectPending(error instanceof Error ? error : new Error(String(error)));
    });
    worker.on('exit', (code) => {
      if (this.#worker !== worker) return;
      this.#worker = undefined;
      this.#rejectPending(new Error(`the feed parser worker exited with code ${code}`));
    });
    this.#worker = worker;
    return worker;
  }

  #rejectPending(error: Error): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) entry.reject(error);
  }
}
