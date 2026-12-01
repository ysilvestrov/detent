import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { ProtectedCapability } from '../mcp/registration.js';
import { sha256 } from '../runtime/contract.js';
import type { ProjectBinding, Scope } from '../runtime/project-record.js';
import type { ProtectedGenerationPlan } from '../runtime/store.js';
import type { CheckoutEdit } from './checkout-journal.js';
import { buildPermissionProposal, matchesPermissionProposal, permissionProposalGenerationHint, type PermissionProposalInput } from './permission-proposal.js';

const h = (letter: string): string => letter.repeat(64);
const paths = process.platform === 'win32' ? {
  main: 'C:\\repo', common: 'C:\\repo\\.git', git: 'C:\\tools\\git.exe', reviewer: 'C:\\tools\\claude.exe',
  node: 'C:\\tools\\node.exe', otherNode: 'C:\\tools\\other-node.exe', entrypoint: 'C:\\data\\packages\\1.2.3\\cli.js',
  registration: 'C:\\data\\registrations\\project.json', expectedHash: '64ea57ec18e8ced4bfd67cd35d768915fd0384d3c493bfb58ef3864608937df0',
} : {
  main: '/repo', common: '/repo/.git', git: '/tools/git', reviewer: '/tools/claude', node: '/tools/node', otherNode: '/tools/other-node',
  entrypoint: '/data/packages/1.2.3/cli.js', registration: '/data/registrations/project.json', expectedHash: '5aac54f6f15c6a7dc77955b03f6104d3e3720400531cf2818d9dab7d7397403a',
};
const binding: ProjectBinding = {
  mainRoot: paths.main, gitCommonDir: paths.common, gitCommonIdentity: { dev: '42', ino: '99' }, gitExecutable: paths.git,
};
const capability: ProtectedCapability = {
  version: '1.2.3', digest: h('a'),
  reviewers: [{ provider: 'anthropic', id: 'claude', executable: paths.reviewer, model: 'claude-haiku-5-5' }],
};
const scope: Scope = { consumerScope: 'codex-local-project', setupPolicy: 'local-config-v1', nodeExecutable: paths.node };
const generationPlan: ProtectedGenerationPlan = { kind: 'publish', previousGeneration: null, generation: '12345678-1234-4123-8123-123456789abc' };
const config = Buffer.from('[mcp_servers.detent-cross-review]\ncommand = "detent-node"\n');
const edit: CheckoutEdit = { subject: 'codexConfig', path: '.codex/config.toml', beforeHash: null, after: config };
const input: PermissionProposalInput = {
  binding, root: paths.main, expectedRevision: null, capability, scope, generationPlan,
  pin: { node: paths.node, entrypoint: paths.entrypoint, registration: paths.registration },
  ownedBlockHashes: { agents: null, claude: null, configIgnore: null, codexConfig: h('b') },
  edits: [edit],
  observed: [
    { path: '.agents/skills/detent-cross-review/SKILL.md', sha256: h('c') },
    { path: '.codex/config.toml', sha256: null },
  ],
  options: { targets: ['claude', 'agents'], hosts: ['codex-cli', 'codex-desktop'], superpowers: 'yes' },
};

describe('permission proposal', () => {
  test('binds a first-install null baseline in the stable schema-v1 hash fixture', () => {
    const proposal = buildPermissionProposal(input);
    expect(proposal.sha256).toBe(paths.expectedHash);
    expect(JSON.parse(proposal.bytes.toString('utf8')).expectedRevision).toBe(null);
    expect(proposal.steps).toEqual([{ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: null, afterHash: createHash('sha256').update(config).digest('hex') }]);
    expect(proposal.bytes.includes(config)).toBe(false);
  });

  test('projects canonical fields and ignores extra enumerable caller properties', () => {
    const decorated = {
      ...input, secret: 'do not serialize', binding: { ...binding, secret: 'binding secret' },
      capability: { ...capability, secret: 'capability secret', reviewers: [{ ...capability.reviewers[0]!, secret: 'reviewer secret' }] },
      pin: { ...input.pin, secret: 'pin secret' }, scope: { ...scope, secret: 'scope secret' },
      generationPlan: { ...generationPlan, secret: 'generation secret' },
      ownedBlockHashes: { ...input.ownedBlockHashes, secret: 'owned hash secret' },
    } as unknown as PermissionProposalInput;
    expect(buildPermissionProposal(decorated).bytes).toEqual(buildPermissionProposal(input).bytes);
  });

  test('fresh matching rejects observed drift, including a non-write dependency', () => {
    const proposal = buildPermissionProposal(input);
    const drifted = buildPermissionProposal({ ...input, observed: [{ ...input.observed[0]!, sha256: h('d') }, input.observed[1]!] });
    expect(matchesPermissionProposal(proposal.bytes, proposal.sha256, proposal)).toBe(true);
    expect(matchesPermissionProposal(proposal.bytes, proposal.sha256, drifted)).toBe(false);
  });

  test('fresh matching rejects revision, registry base and planned-byte drift', () => {
    const proposal = buildPermissionProposal(input);
    const changedRevision = buildPermissionProposal({ ...input, expectedRevision: 7 });
    const changedRegistryBase = buildPermissionProposal({ ...input, generationPlan: {
      ...generationPlan, previousGeneration: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    } });
    const changedBytes = Buffer.from(`${config.toString('utf8')}# changed\n`);
    const changedPlan = buildPermissionProposal({ ...input, edits: [{ ...edit, after: changedBytes }] });
    expect(matchesPermissionProposal(proposal.bytes, proposal.sha256, changedRevision)).toBe(false);
    expect(matchesPermissionProposal(proposal.bytes, proposal.sha256, changedRegistryBase)).toBe(false);
    expect(matchesPermissionProposal(proposal.bytes, proposal.sha256, changedPlan)).toBe(false);
  });

  test('rejects tampered bytes even when an attacker rehashes the saved proposal', () => {
    const proposal = buildPermissionProposal(input);
    const tampered = Buffer.from(proposal.bytes.toString('utf8').replace('codex-cli', 'agy______'));
    expect(matchesPermissionProposal(tampered, sha256(tampered), proposal)).toBe(false);
  });

  test('rejects a retired policy and a Node pin different from the scope', () => {
    expect(() => buildPermissionProposal({ ...input, scope: { ...scope, setupPolicy: 'standard-contract-v2' } })).toThrow(/current setup policy/i);
    expect(() => buildPermissionProposal({ ...input, pin: { ...input.pin, node: paths.otherNode } })).toThrow(/Node.*scope/i);
  });

  test('uses the checkout intent validator for edit order, paths and hashes', () => {
    const nonFinalConfig = [edit, { subject: 'gitignore' as const, path: '.gitignore', beforeHash: null, after: Buffer.from('x') }];
    const unstablePath = [{ ...edit, path: '.codex/../config.toml' }];
    expect(() => buildPermissionProposal({ ...input, edits: nonFinalConfig })).toThrow(/Codex config.*final step/i);
    expect(() => buildPermissionProposal({ ...input, edits: unstablePath })).toThrow(/subject or path/i);
    expect(() => buildPermissionProposal({ ...input, edits: [{ ...edit, after: 'raw config' as unknown as Buffer }] })).toThrow(/Buffer/i);
  });

  test('rejects invalid generation plans, options, observations and revisions', () => {
    expect(() => buildPermissionProposal({ ...input, generationPlan: { kind: 'reuse', previousGeneration: null, generation: generationPlan.generation } })).toThrow(/generation plan/i);
    expect(() => buildPermissionProposal({ ...input, options: { ...input.options, targets: ['agents', 'claude'] } })).toThrow(/target order/i);
    expect(() => buildPermissionProposal({ ...input, observed: [...input.observed, input.observed[0]!] })).toThrow(/duplicate observed path/i);
    expect(() => buildPermissionProposal({ ...input, observed: [input.observed[0]!, { path: '.CODEX/config.toml', sha256: null }] })).toThrow(/observed checkout path|edit baseline/i);
    expect(() => buildPermissionProposal({ ...input, expectedRevision: 0 })).toThrow(/revision/i);
  });

  test('extracts only a valid schema-v1 generation after authenticating the exact bytes', () => {
    const saved = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      packagePin: { generationPlan: { generation: generationPlan.generation } },
      options: { targets: ['anything'] },
      path: 'untrusted/path',
    }));
    expect(permissionProposalGenerationHint(saved, sha256(saved))).toBe(generationPlan.generation);
    expect(permissionProposalGenerationHint(saved, h('f'))).toBeNull();
    expect(permissionProposalGenerationHint(Buffer.concat([saved, Buffer.from(' ')]), sha256(saved))).toBeNull();
  });

  test('returns no generation hint for malformed, oversized, or non-v1 documents', () => {
    const cases = [
      Buffer.from('{'),
      Buffer.from([0xff, 0xfe]),
      Buffer.alloc(1024 * 1024 + 1),
      Buffer.from(JSON.stringify({ schemaVersion: 2, packagePin: { generationPlan: { generation: generationPlan.generation } } })),
      Buffer.from(JSON.stringify({ schemaVersion: 1, packagePin: { generationPlan: { generation: 'not-a-uuid' } } })),
      Buffer.from(JSON.stringify({ schemaVersion: 1, packagePin: { generationPlan: { generation: '12345678-1234-5123-8123-123456789abc' } } })),
      Buffer.from(JSON.stringify({ schemaVersion: 1, packagePin: { generationPlan: null } })),
    ];
    for (const saved of cases) expect(permissionProposalGenerationHint(saved, sha256(saved))).toBeNull();
  });
});
