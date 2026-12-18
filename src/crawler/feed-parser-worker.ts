import { parentPort } from 'node:worker_threads';

import { parseFeedDocument } from './feed-parser.ts';
import type { FeedDocumentInput, ParsedFeedDocument } from './feed-parser.ts';

/**
 * The worker-thread side of feed parsing.
 *
 * One document is parsed per request. The worker owns no crawl state: the
 * crawler sends a page and receives only that page's entries, so the main
 * thread keeps serving and scheduling while HTML microformats or an XML feed
 * are parsed here.
 */

interface ParseRequest {
  readonly id: number;
  readonly input: FeedDocumentInput;
}

export type ParseWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly result: ParsedFeedDocument }
  | { readonly id: number; readonly ok: false; readonly error: string };

if (parentPort !== null) {
  parentPort.on('message', (message: ParseRequest) => {
    let response: ParseWorkerResponse;
    try {
      response = {
        id: message.id,
        ok: true,
        result: parseFeedDocument(message.input),
      };
    } catch (error) {
      response = {
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    parentPort?.postMessage(response);
  });
}
