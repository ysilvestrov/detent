// A model call without an injected `fetchFn` must go out over the model transport, not over the built-in `fetch`.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callStructured } from './openai.js';
import { runReplay } from './replay.js';

const sent = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('./transport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./transport.js')>()),
  modelFetch: async (url: unknown) => {
    sent.urls.push(String(url));
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"findings":[]}' } }] }));
  },
}));

beforeEach(() => {
  sent.urls = [];
});

describe('the default transport', () => {
  it('carries a structured call', async () => {
    await callStructured({ endpoint: 'https://example.invalid/v1', apiKey: 'k', model: 'm' }, [{ role: 'user', content: 'hi' }], { name: 'r', schema: {} });
    expect(sent.urls).toEqual(['https://example.invalid/v1/chat/completions']);
  });

  it('carries the calls of a replay', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'detent-wiring-'));
    const git = (...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(join(cwd, 'a.ts'), 'export const a = 0;\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    writeFileSync(join(cwd, 'a.ts'), 'export const a = 1;\n');
    git('commit', '-q', '-am', 'second');
    const gh = (): string => JSON.stringify({ title: 't', body: '', headRefOid: git('rev-parse', 'HEAD'), baseRefName: 'main' });

    const code = await runReplay({ pr: '1' }, { cwd, env: { OPENAI_API_KEY: 'k' }, out: () => {}, err: () => {}, gh });

    expect([code, sent.urls]).toEqual([0, ['https://api.openai.com/v1/chat/completions']]);
  });
});
