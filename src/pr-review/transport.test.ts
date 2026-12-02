import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { callStructured, NonRetryableError, type CallInfo } from './openai.js';
import { DeadlineError, makeModelFetch, MODEL_DEADLINE_MS } from './transport.js';

const closers: Array<() => void> = [];
afterEach(() => closers.splice(0).forEach((close) => close()));

/** A local server; `seen` collects the request bodies. */
async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push(Buffer.concat(chunks).toString('utf8'));
      handler(req, res);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const post = (url: string, body = '{}', deadlineMs = 2_000) =>
  makeModelFetch(deadlineMs)(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k' }, body });

const call = (endpoint: string, deadlineMs: number, extra: { onResponse?: (info: CallInfo) => void } = {}) =>
  callStructured(
    { endpoint, apiKey: 'sk-test', model: 'm', fetchFn: makeModelFetch(deadlineMs), sleep: async () => {}, ...extra },
    [{ role: 'user', content: 'hi' }],
    { name: 'review', schema: {} },
  );

describe('makeModelFetch', () => {
  it('gives a request fifteen minutes', () => {
    expect(MODEL_DEADLINE_MS).toBe(900_000);
  });

  it('posts the body and the headers, and returns the answer', async () => {
    const got: unknown[] = [];
    const { url, seen } = await serve((req, res) => {
      got.push(req.method, req.headers.authorization, req.headers['content-length'], req.headers['user-agent'], req.headers.accept);
      res.end('{"a":1}');
    });
    const res = await post(url, '{"ї":1}');
    expect([res.status, await res.json()]).toEqual([200, { a: 1 }]);
    expect(seen).toEqual(['{"ї":1}']);
    expect(got).toEqual(['POST', 'Bearer k', '8', 'detent', 'application/json']);
  });

  it('joins a multibyte character cut between two chunks', async () => {
    const whole = Buffer.from('"ї"', 'utf8');
    const { url } = await serve((_req, res) => {
      res.write(whole.subarray(0, 2));
      setTimeout(() => res.end(whole.subarray(2)), 30);
    });
    expect(await (await post(url)).json()).toBe('ї');
  });

  it('returns a 400 with its body', async () => {
    const { url } = await serve((_req, res) => res.writeHead(400).end('bad'));
    const res = await post(url);
    expect([res.ok, res.status, await res.text()]).toEqual([false, 400, 'bad']);
  });

  it('follows no redirect', async () => {
    const target = await serve((_req, res) => res.end('{}'));
    const { url, seen } = await serve((_req, res) => res.writeHead(307, { Location: target.url }).end());
    expect((await post(url)).status).toBe(307);
    expect([seen.length, target.seen.length]).toEqual([1, 0]);
  });

  it.each([204, 304])('returns a %i without a body', async (status) => {
    const { url } = await serve((_req, res) => res.writeHead(status).end());
    const res = await post(url);
    expect([res.status, await res.text()]).toEqual([status, '']);
  });

  it('rejects a scheme it cannot send', async () => {
    await expect(post('ftp://127.0.0.1/x')).rejects.toThrow('Protocol "ftp:" not supported');
  });

  it('rejects an unasked-for protocol switch at once', async () => {
    const { url } = await serve((req) => req.socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'));
    await expect(post(url)).rejects.toThrow('the connection closed without a response');
  });

  it('rejects a status a Response cannot hold', async () => {
    const { url } = await serve((_req, res) => res.writeHead(999).end());
    await expect(post(url)).rejects.toBeInstanceOf(RangeError);
  });

  it('ends a silent request at the deadline', async () => {
    const { url } = await serve(() => {});
    await expect(post(url, '{}', 60)).rejects.toBeInstanceOf(DeadlineError);
  });
});

describe('callStructured over the transport', () => {
  it('asks once when the deadline passes before the headers', async () => {
    const { url, seen } = await serve(() => {});
    const err = await call(url, 300).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NonRetryableError);
    expect((err as Error).message).toBe('OpenAI did not answer within 15 min');
    expect(seen.length).toBe(1);
  });

  it.each([200, 400, 503])('asks once when the deadline passes inside the body of a %i', async (status) => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(status);
      res.write('{');
    });
    const err = await call(url, 200).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NonRetryableError);
    expect((err as Error).message).toBe('OpenAI did not answer within 15 min');
    expect(seen.length).toBe(1);
  });

  it('records a 200 that passes the deadline inside its body once, and does not retry it, when a hook is set', async () => {
    const { url, seen } = await serve((_req, res) => {
      res.writeHead(200);
      res.write('{');
    });
    const infos: CallInfo[] = [];
    await expect(call(url, 300, { onResponse: (i) => infos.push(i) })).rejects.toThrow('OpenAI returned a response body that could not be read');
    expect([seen.length, infos.length]).toEqual([1, 1]);
  });

  it('retries a connection cut before the headers, three requests in all', async () => {
    const { url, seen } = await serve((req) => req.socket.destroy());
    await expect(call(url, 2_000)).rejects.toThrow('OpenAI request failed after 3 attempts');
    expect(seen.length).toBe(3);
  });

  const cutBody = (_req: IncomingMessage, res: ServerResponse): void => {
    res.writeHead(200, { 'Content-Length': '100' });
    res.write('{');
    setTimeout(() => res.destroy(), 30);
  };

  it('retries a 200 whose body is cut, three requests in all', async () => {
    const { url, seen } = await serve(cutBody);
    await expect(call(url, 2_000)).rejects.toThrow('OpenAI request failed after 3 attempts');
    expect(seen.length).toBe(3);
  });

  it('records a cut 200 once and does not retry it when a hook is set', async () => {
    const { url, seen } = await serve(cutBody);
    const infos: CallInfo[] = [];
    await expect(call(url, 2_000, { onResponse: (i) => infos.push(i) })).rejects.toThrow('OpenAI returned a response body that could not be read');
    expect([seen.length, infos.length]).toEqual([1, 1]);
  });
});
