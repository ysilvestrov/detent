import { describe, it, expect } from 'vitest';
import { callStructured, describeCompletion, NonRetryableError, type CallInfo } from './openai.js';

const SCHEMA = { type: 'object', properties: {}, additionalProperties: false };

const deps = (fetchFn: typeof fetch) => ({
  endpoint: 'https://api.openai.com/v1',
  apiKey: 'sk-test',
  model: 'gpt-5.4-mini',
  fetchFn,
  sleep: async () => {},
});

const ok = (content: string) =>
  ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
  }) as unknown as Response;

describe('describeCompletion', () => {
  const spent = { completion_tokens: 8000, completion_tokens_details: { reasoning_tokens: 8000 } };
  it.each([
    ['a spent limit', { finishReason: 'length', usage: spent, refusal: null }, '(finish_reason: length; output 8000 tokens, 8000 of them reasoning; limit 8000)'],
    ['no usage', { finishReason: 'stop', usage: undefined, refusal: undefined }, '(finish_reason: stop; tokens not reported; limit 8000)'],
    ['no reasoning count', { finishReason: 'stop', usage: { completion_tokens: 7, completion_tokens_details: null }, refusal: '' }, '(finish_reason: stop; output 7 tokens; limit 8000)'],
    ['a refusal, never quoted', { finishReason: 'stop', usage: null, refusal: 'SECRET WORDS' }, '(finish_reason: stop; tokens not reported; limit 8000; refused)'],
    ['a hostile finish_reason', { finishReason: '@all <b>x', usage: null, refusal: null }, '(finish_reason: unknown; tokens not reported; limit 8000)'],
    ['a finish_reason past 32 characters', { finishReason: 'a'.repeat(33), usage: null, refusal: null }, '(finish_reason: unknown; tokens not reported; limit 8000)'],
    ['a finish_reason that is not a string', { finishReason: 5, usage: null, refusal: null }, '(finish_reason: unknown; tokens not reported; limit 8000)'],
  ])('describes %s', (_name, p, text) => {
    expect(describeCompletion({ ...p, limit: 8000 })).toBe(text);
  });
});

describe('callStructured', () => {
  it('names the cause and the tokens of an empty completion', async () => {
    const fetchFn = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ finish_reason: 'length', message: { content: '' } }],
          usage: { prompt_tokens: 36117, completion_tokens: 8000, completion_tokens_details: { reasoning_tokens: 8000 } },
        }),
      }) as unknown as Response) as unknown as typeof fetch;
    const err = await callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], { name: 'review', schema: SCHEMA }).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      'OpenAI returned an empty completion (finish_reason: length; output 8000 tokens, 8000 of them reasoning; limit 8000)',
    );
  });

  it('sends max_completion_tokens and never max_tokens or temperature', async () => {
    let body: Record<string, unknown> = {};
    const fetchFn = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return ok('{}');
    }) as unknown as typeof fetch;

    await callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], {
      name: 'review',
      schema: SCHEMA,
    });

    expect(body.max_completion_tokens).toBe(8000);
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'review', strict: true, schema: SCHEMA },
    });
  });

  it('returns the completion content on success', async () => {
    const fetchFn = (async () => ok('{"a":1}')) as unknown as typeof fetch;
    const out = await callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], {
      name: 'review',
      schema: SCHEMA,
    });
    expect(out.content).toBe('{"a":1}');
  });

  it('retries a 500 then succeeds', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 500, text: async () => 'boom' } as unknown as Response;
      return ok('{}');
    }) as unknown as typeof fetch;

    await callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], {
      name: 'review',
      schema: SCHEMA,
    });
    expect(calls).toBe(2);
  });

  it('does not retry a 400 and surfaces the API message', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return {
        ok: false,
        status: 400,
        text: async () => "Unsupported parameter: 'max_tokens'",
      } as unknown as Response;
    }) as unknown as typeof fetch;

    await expect(
      callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], {
        name: 'review',
        schema: SCHEMA,
      }),
    ).rejects.toThrow(/Unsupported parameter/);
    expect(calls).toBe(1);
  });

  it('treats an empty completion as non-retryable', async () => {
    const fetchFn = (async () =>
      ({ ok: true, status: 200, json: async () => ({ choices: [] }) }) as unknown as Response) as unknown as typeof fetch;

    await expect(
      callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], {
        name: 'review',
        schema: SCHEMA,
      }),
    ).rejects.toBeInstanceOf(NonRetryableError);
  });

  // warsaw-beer-bot#691: a reasoning model can burn the whole completion budget and return no
  // content. That call is billed, so the tokens must survive the failure — a
  // caller that swallows the error to keep going has no other source for them.
  it('carries the billed usage on an empty completion', async () => {
    const fetchFn = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: {} }],
          usage: {
            prompt_tokens: 7100,
            completion_tokens: 2400,
            completion_tokens_details: { reasoning_tokens: 2400 },
          },
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const err = await callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], {
      name: 'review',
      schema: SCHEMA,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NonRetryableError);
    expect((err as NonRetryableError).usage).toEqual({
      calls: 1,
      promptTokens: 7100,
      cachedTokens: 0,
      completionTokens: 2400,
      reasoningTokens: 2400,
      cacheWriteTokens: 0,
      reportedUsd: null,
      maxPromptTokens: 7100,
    });
  });

  // The other non-retryable paths report no token count at all, so they must not
  // invent one: an HTTP failure priced as zero tokens is the same silent
  // under-report, arriving from the other direction.
  it('leaves usage undefined when the call never reported tokens', async () => {
    const fetchFn = (async () =>
      ({ ok: false, status: 400, text: async () => 'bad request' }) as unknown as Response) as unknown as typeof fetch;

    const err = await callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], {
      name: 'review',
      schema: SCHEMA,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NonRetryableError);
    expect((err as NonRetryableError).usage).toBeUndefined();
  });
});

describe('callStructured — 429 handling', () => {
  const SCHEMA429 = { type: 'object', properties: {}, additionalProperties: false };

  it('does not retry an exhausted quota and names it plainly', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return {
        ok: false,
        status: 429,
        text: async () =>
          '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}',
      } as unknown as Response;
    }) as unknown as typeof fetch;

    await expect(
      callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], {
        name: 'review',
        schema: SCHEMA429,
      }),
    ).rejects.toThrow(/quota exhausted/);
    expect(calls).toBe(1);
  });

  it('still retries a genuine rate limit and surfaces the body', async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return {
        ok: false,
        status: 429,
        text: async () => '{"error":{"code":"rate_limit_exceeded"}}',
      } as unknown as Response;
    }) as unknown as typeof fetch;

    await expect(
      callStructured(deps(fetchFn), [{ role: 'user', content: 'hi' }], {
        name: 'review',
        schema: SCHEMA429,
      }),
    ).rejects.toThrow(/rate_limit_exceeded/);
    expect(calls).toBe(3);
  });
});

import { callStructured as callWithUsage } from './openai.js';

describe('callStructured usage', () => {
  const schema = { type: 'object', additionalProperties: false, required: [], properties: {} };

  it('returns the usage block alongside the content', async () => {
    const fetchFn = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{}' } }],
          usage: {
            prompt_tokens: 900,
            completion_tokens: 40,
            prompt_tokens_details: { cached_tokens: 128 },
            completion_tokens_details: { reasoning_tokens: 32 },
          },
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const out = await callWithUsage(
      { endpoint: 'https://api.openai.com/v1', apiKey: 'sk', model: 'gpt-5.5', fetchFn, sleep: async () => {} },
      [{ role: 'user', content: 'hi' }],
      { name: 'x', schema },
    );
    expect(out.content).toBe('{}');
    expect(out.usage).toEqual({
      calls: 1,
      promptTokens: 900,
      cachedTokens: 128,
      completionTokens: 40,
      reasoningTokens: 32,
      cacheWriteTokens: 0,
      reportedUsd: null,
      maxPromptTokens: 900,
    });
  });

  it('still returns a counted call when the response omits usage', async () => {
    const fetchFn = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: '{}' } }] }),
      }) as unknown as Response) as unknown as typeof fetch;

    const out = await callWithUsage(
      { endpoint: 'https://api.openai.com/v1', apiKey: 'sk', model: 'gpt-5.5', fetchFn, sleep: async () => {} },
      [{ role: 'user', content: 'hi' }],
      { name: 'x', schema },
    );
    expect(out.usage.calls).toBe(1);
    expect(out.usage.promptTokens).toBe(0);
  });
});

describe('callStructured: onResponse', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }];
  const fmt = { name: 'review', schema: SCHEMA };
  const respond = (body: unknown) =>
    (async () => ({ ok: true, status: 200, json: async () => body }) as unknown as Response) as unknown as typeof fetch;

  it('reports every response to onResponse, raw usage included', async () => {
    const seen: CallInfo[] = [];
    const fetchFn = respond({
      id: 'gen-1',
      model: 'm',
      provider: 'Moonshot AI',
      choices: [{ finish_reason: 'stop', message: { content: 'abc' } }],
      usage: { prompt_tokens: 5, prompt_tokens_details: { cache_write_tokens: 3 } },
    });
    await callStructured({ ...deps(fetchFn), onResponse: (info) => seen.push(info) }, msgs, fmt);
    expect(seen).toEqual([
      {
        id: 'gen-1',
        model: 'm',
        provider: 'Moonshot AI',
        finishReason: 'stop',
        contentLength: 3,
        usage: { prompt_tokens: 5, prompt_tokens_details: { cache_write_tokens: 3 } },
      },
    ]);
  });

  it('reports an empty completion before throwing, because it was billed', async () => {
    const seen: CallInfo[] = [];
    const fetchFn = respond({ choices: [{ message: { content: '' } }], usage: { prompt_tokens: 7 } });
    const err = await callStructured({ ...deps(fetchFn), onResponse: (info) => seen.push(info) }, msgs, fmt).catch((e) => e);
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(seen[0]!.contentLength).toBe(0);
  });

  it('fails at once, without a retry, when the hook throws', async () => {
    let fetches = 0;
    let hookCalls = 0;
    const fetchFn = (async () => {
      fetches++;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'abc' } }] }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const onResponse = () => {
      hookCalls++;
      throw new Error('disk full');
    };
    const err = (await callStructured({ ...deps(fetchFn), onResponse }, msgs, fmt).catch((e) => e)) as Error;
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(err.message).toContain('disk full');
    expect(fetches).toBe(1);
    expect(hookCalls).toBe(1);
  });

  const unreadable = (counter: { fetches: number }) =>
    (async () => {
      counter.fetches++;
      return {
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected end of JSON input');
        },
      } as unknown as Response;
    }) as unknown as typeof fetch;
  const NULLS: CallInfo = { id: null, model: null, provider: null, finishReason: null, contentLength: 0, usage: null };

  it('reports a body it cannot read to the hook and does not retry', async () => {
    const seen: CallInfo[] = [];
    const counter = { fetches: 0 };
    const err = (await callStructured({ ...deps(unreadable(counter)), onResponse: (info) => seen.push(info) }, msgs, fmt).catch(
      (e) => e,
    )) as Error;
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(counter.fetches).toBe(1);
    expect(seen).toEqual([NULLS]);
  });

  it('treats a body of JSON null like a body it cannot read, when there is a hook', async () => {
    const seen: CallInfo[] = [];
    let fetches = 0;
    const fetchFn = (async () => {
      fetches++;
      return { ok: true, status: 200, json: async () => null } as unknown as Response;
    }) as unknown as typeof fetch;
    const err = (await callStructured({ ...deps(fetchFn), onResponse: (info) => seen.push(info) }, msgs, fmt).catch((e) => e)) as Error;
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(fetches).toBe(1);
    expect(seen).toEqual([NULLS]);
  });

  it('keeps retrying a body it cannot read when there is no hook', async () => {
    const counter = { fetches: 0 };
    const err = (await callStructured(deps(unreadable(counter)), msgs, fmt).catch((e) => e)) as Error;
    expect(err.message).toContain('request failed after 3 attempts');
    expect(counter.fetches).toBe(3);
  });

  it('keeps retrying a body of JSON null when there is no hook', async () => {
    let fetches = 0;
    const fetchFn = (async () => {
      fetches++;
      return { ok: true, status: 200, json: async () => null } as unknown as Response;
    }) as unknown as typeof fetch;
    const err = (await callStructured(deps(fetchFn), msgs, fmt).catch((e) => e)) as Error;
    expect(err.message).toContain('request failed after 3 attempts');
    expect(fetches).toBe(3);
  });

  it('gives null for the fields a response leaves out', async () => {
    const seen: CallInfo[] = [];
    const fetchFn = respond({ choices: [{ message: { content: 'a' } }] });
    await callStructured({ ...deps(fetchFn), onResponse: (info) => seen.push(info) }, msgs, fmt);
    expect(seen).toEqual([
      { id: null, model: null, provider: null, finishReason: null, contentLength: 1, usage: null },
    ]);
  });
});

describe('callStructured: provider name, extraBody, key scrubbing', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }];
  const fmt = { name: 'review', schema: SCHEMA };

  it('uses a custom providerName in error messages instead of OpenAI', async () => {
    const fetchFn = (async () =>
      ({ ok: false, status: 400, text: async () => 'bad' }) as unknown as Response) as unknown as typeof fetch;
    const err = (await callStructured({ ...deps(fetchFn), providerName: 'Anthropic' }, msgs, fmt).catch((e) => e)) as Error;
    expect(err.message).toContain('Anthropic HTTP 400');
    expect(err.message).not.toContain('OpenAI');
  });

  it('serializes a request without extraBody byte for byte as before', async () => {
    let raw = '';
    const fetchFn = (async (_u: string, init: RequestInit) => {
      raw = String(init.body);
      return ok('{}');
    }) as unknown as typeof fetch;
    await callStructured(deps(fetchFn), msgs, fmt);
    expect(raw).toBe(
      '{"model":"gpt-5.4-mini","max_completion_tokens":8000,"response_format":{"type":"json_schema","json_schema":{"name":"review","strict":true,"schema":{"type":"object","properties":{},"additionalProperties":false}}},"messages":[{"role":"user","content":"hi"}]}',
    );
  });

  it('replaces every occurrence of the API key with *** in a thrown error', async () => {
    const fetchFn = (async () =>
      ({ ok: false, status: 401, text: async () => 'bad key sk-test, again sk-test' }) as unknown as Response) as unknown as typeof fetch;
    const err = (await callStructured(deps(fetchFn), msgs, fmt).catch((e) => e)) as Error;
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(err.message).not.toContain('sk-test');
    expect(err.message).toContain('bad key ***, again ***');
  });

  it('scrubs the key from a retried transport failure too', async () => {
    const fetchFn = (async () => {
      throw new Error('connect failed for Bearer sk-test');
    }) as unknown as typeof fetch;
    const err = (await callStructured(deps(fetchFn), msgs, fmt).catch((e) => e)) as Error;
    expect(err.message).toContain('after 3 attempts');
    expect(err.message).not.toContain('sk-test');
  });

  it('keeps the usage of a billed empty completion when scrubbing', async () => {
    const fetchFn = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: '' } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
      }) as unknown as Response) as unknown as typeof fetch;
    const err = (await callStructured(deps(fetchFn), msgs, fmt).catch((e) => e)) as NonRetryableError;
    expect(err.usage?.promptTokens).toBe(7);
  });

  it('sends only the standard fields when there is no extraBody', async () => {
    let sentBody: Record<string, unknown> = {};
    const fetchFn = (async (_u: string, init: RequestInit) => {
      sentBody = JSON.parse(String(init.body));
      return ok('{}');
    }) as unknown as typeof fetch;
    await callStructured(deps(fetchFn), msgs, fmt);
    expect(Object.keys(sentBody)).toEqual(['model', 'max_completion_tokens', 'response_format', 'messages']);
  });

  it('an empty key replaces nothing', async () => {
    const fetchFn = (async () =>
      ({ ok: false, status: 400, text: async () => 'abc' }) as unknown as Response) as unknown as typeof fetch;
    const err = (await callStructured({ ...deps(fetchFn), apiKey: '' }, msgs, fmt).catch((e) => e)) as Error;
    expect(err.message).toBe('OpenAI HTTP 400: abc');
  });
});
