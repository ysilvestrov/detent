import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { CheckoutIntent } from '../runtime/project-record.js';
import type { CheckoutEdit } from './checkout-journal.js';
import { rebuildPendingCheckoutEdits } from './checkout-replay.js';

const hash = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');
const uuid = '12345678-1234-4123-8123-123456789abc';
const agentsBefore = Buffer.from('# foreign\r\n');
const agentsAfter = Buffer.from('# foreign\r\n\nmanaged\n');
const configBefore = Buffer.from('# user config\n');
const configAfter = Buffer.from('# user config\n\nmanaged config\n');
const ownedBlockHashes = { agents: hash('block'), claude: null, configIgnore: hash('ignore'), codexConfig: hash('config') };

function intent(overrides: Partial<CheckoutIntent> = {}): CheckoutIntent {
  return {
    root: '/repo',
    pin: { version: '1.2.3', digest: 'a'.repeat(64), generation: uuid, nodeExecutable: '/node' },
    scopeHash: 'b'.repeat(64), startedRevision: 4, revokedAt: null,
    previousPin: null, previousReceiptHash: null, id: 'c'.repeat(64), completed: 1,
    steps: [
      { subject: 'block', path: 'AGENTS.md', beforeHash: hash(agentsBefore), afterHash: hash(agentsAfter) },
      { subject: 'codexConfig', path: '.codex/config.toml', beforeHash: hash(configBefore), afterHash: hash(configAfter) },
    ],
    ownedBlockHashes, approval: null, ...overrides,
  };
}

describe('pending checkout edit reconstruction', () => {
  test('keeps completed intent steps in original order when replanning marks them unchanged', () => {
    const result = rebuildPendingCheckoutEdits({ intent: intent(),
      observed: [{ path: 'AGENTS.md', bytes: agentsAfter }, { path: '.codex/config.toml', bytes: configBefore }],
      planned: [{ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: hash(configBefore), after: configAfter }] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.edits.map(edit => edit.path)).toEqual(['AGENTS.md', '.codex/config.toml']);
    expect(result.edits[0]?.beforeHash).toBe(hash(agentsBefore));
    expect(result.edits[0]?.after).toEqual(agentsAfter);
    expect(result.edits[1]?.after).toEqual(configAfter);
  });

  test('uses the verified on-disk after-image when a write finished before its checkpoint', () => {
    const pending = intent({ completed: 0 });
    const result = rebuildPendingCheckoutEdits({ intent: pending,
      observed: [{ path: 'AGENTS.md', bytes: agentsAfter }, { path: '.codex/config.toml', bytes: configBefore }],
      planned: [{ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: hash(configBefore), after: configAfter }] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.edits[0]?.after).toEqual(agentsAfter);
    expect(result.edits[0]?.beforeHash).toBe(hash(agentsBefore));
  });

  test('rejects completed-step drift instead of trusting a replanned image', () => {
    const result = rebuildPendingCheckoutEdits({ intent: intent(),
      observed: [{ path: 'AGENTS.md', bytes: Buffer.from('drift') }, { path: '.codex/config.toml', bytes: configBefore }],
      planned: [{ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: hash(configBefore), after: configAfter }] });
    expect(result).toMatchObject({ ok: false });
  });

  test('rejects planned bytes that differ from the intent after-hash', () => {
    const result = rebuildPendingCheckoutEdits({ intent: intent(),
      observed: [{ path: 'AGENTS.md', bytes: agentsAfter }, { path: '.codex/config.toml', bytes: configBefore }],
      planned: [{ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: hash(configBefore), after: Buffer.from('changed') }] });
    expect(result).toMatchObject({ ok: false });
  });

  test('rejects a replanned image whose before-hash no longer describes current bytes', () => {
    const result = rebuildPendingCheckoutEdits({ intent: intent({ completed: 0 }),
      observed: [{ path: 'AGENTS.md', bytes: agentsAfter }, { path: '.codex/config.toml', bytes: configBefore }],
      planned: [
        { subject: 'block', path: 'AGENTS.md', beforeHash: hash(agentsBefore), after: agentsAfter },
        { subject: 'codexConfig', path: '.codex/config.toml', beforeHash: hash(configBefore), after: configAfter },
      ] });
    expect(result).toMatchObject({ ok: false });
  });

  test('rejects missing observations, duplicate plans, and paths outside the intent', () => {
    const pending = intent();
    const observed = [{ path: 'AGENTS.md', bytes: agentsAfter }, { path: '.codex/config.toml', bytes: configBefore }];
    const configEdit: CheckoutEdit = { subject: 'codexConfig', path: '.codex/config.toml', beforeHash: hash(configBefore), after: configAfter };
    expect(rebuildPendingCheckoutEdits({ intent: pending, observed: observed.slice(1), planned: [configEdit] }).ok).toBe(false);
    expect(rebuildPendingCheckoutEdits({ intent: pending, observed, planned: [configEdit, configEdit] }).ok).toBe(false);
    expect(rebuildPendingCheckoutEdits({ intent: pending, observed, planned: [configEdit,
      { subject: 'manifest', path: '.detent/manifest.json', beforeHash: null, after: Buffer.from('{}') }] }).ok).toBe(false);
  });
});
