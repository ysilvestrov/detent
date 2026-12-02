// How a model call goes out. Node's built-in `fetch` gives up after about 300 s without response headers, and a
// non-streamed completion may send none until it is generated, so a long answer would be cut and paid for again on
// every retry (spec 2026-12-02-find-output-limit-design.md, П-2).
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

/** From the start of the request to the last byte of the answer. */
export const MODEL_DEADLINE_MS = 900_000;
const KEEPALIVE_MS = 30_000;
/** The statuses whose `Response` must not be given a body. */
const NULL_BODY = [204, 205, 304];

/** The answer did not end before the deadline. The request may have been billed, so it is never sent again. */
export class DeadlineError extends Error {}

/**
 * A `fetch` for one POST with a string body. It resolves when the headers arrive and streams the body; the deadline
 * runs until the last byte. It follows no redirect, so the key never reaches another host. The agent stays the global
 * one, which is what honours `NODE_USE_ENV_PROXY`.
 */
export function makeModelFetch(deadlineMs: number = MODEL_DEADLINE_MS): typeof fetch {
  return (input, init) =>
    new Promise((resolve, reject) => {
      const url = new URL(String(input));
      const send = url.protocol === 'http:' ? httpRequest : httpsRequest; // https refuses any other scheme itself
      const body = String(init?.body ?? '');
      const headers = {
        // `fetch` sent both; a gateway may refuse a request that names no client.
        'User-Agent': 'detent',
        Accept: 'application/json',
        ...(init?.headers as Record<string, string> | undefined),
        'Content-Length': Buffer.byteLength(body),
      };

      let expired: DeadlineError | null = null;
      const req = send(url, { method: init?.method ?? 'POST', headers });
      const timer = setTimeout(() => {
        expired = new DeadlineError('the model did not answer before the deadline');
        reject(expired); // not left to an event: a request destroyed earlier emits none
        req.destroy(expired);
      }, deadlineMs);

      req.on('error', (err) => {
        clearTimeout(timer);
        reject(expired ?? err);
      });
      // An unasked-for 101 closes the request with neither a response nor an error. A no-op once settled.
      req.on('close', () => {
        clearTimeout(timer);
        reject(new Error('the connection closed without a response'));
      });
      req.on('response', (res) => {
        const status = res.statusCode ?? 0;
        const stream = bodyStream(res, () => expired, () => req.destroy());
        try {
          resolve(new Response(NULL_BODY.includes(status) ? null : stream, { status }));
        } catch (err) {
          // `Response` takes 200-599 only, and a throw here would end the process.
          reject(err);
          req.destroy();
        }
      });
      req.setSocketKeepAlive(true, KEEPALIVE_MS);
      req.end(body);
    });
}

function bodyStream(res: IncomingMessage, expired: () => Error | null, abort: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let done = false;
      res.on('data', (chunk: Buffer) => {
        if (!done) controller.enqueue(new Uint8Array(chunk));
      });
      res.on('end', () => {
        if (!done) controller.close();
        done = true;
      });
      // A connection cut inside the body ends in an error, never in `end`.
      res.on('error', (err) => {
        if (!done) controller.error(expired() ?? err);
        done = true;
      });
    },
    cancel: abort,
  });
}

export const modelFetch: typeof fetch = makeModelFetch();
