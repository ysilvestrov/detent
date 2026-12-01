// End to end: install in a fresh git repository, with a fresh `home`. The expected skill texts
// are the package's own files in skills/ and constitution/ (the source being copied).
// Leftover temp directories are not removed: recursive deletion is not used in this repository.
import { describe, test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { install, inspectInstalledDelivery, USAGE, type InstallIo } from './install.js';
import { makeContract, sha256 } from '../runtime/contract.js';
import { planProtectedGeneration } from '../runtime/store.js';
import { projectIdFor } from '../runtime/project-record.js';
import type { ProtectedCapability } from '../mcp/registration.js';
import type { CheckoutEdit, LocalCheckoutVerification } from '../install/checkout-journal.js';
import type { LocalPermissionVerificationRequest } from '../install/local-permissions.js';
import { planConfigIgnore, planLocalCodexConfig } from '../install/codex-config.js';
import { PermissionPlanningConflict } from '../install/local-permission-assembly.js';

const E2E_TIMEOUT = 60_000;

const BEGIN = '<!-- detent:constitution v1 begin — edit outside these markers; `npx -y @ysilvestrov/detent install` rewrites this block -->';
const END = '<!-- detent:constitution end -->';
const DEV = 'Without Superpowers, start any behaviour change with `detent-dev-cycle`';
const CLAUDE_AUTHOR = 'You are Claude: pass --author claude.';
const AGENTS_AUTHOR =
  'You are Codex or Antigravity: pass --author codex in Codex and --author agy in Antigravity on a Gemini model; if Antigravity runs you on a Claude model, pass --author claude, because the rule is about the model family that wrote the work.';

const SKILL_FILES = ['cross-review/SKILL.md', 'design-spec/SKILL.md', 'design-spec/spec-format.md', 'dev-cycle/SKILL.md', 'pr-slicing/SKILL.md'];
const CLAUDE_SKILLS = SKILL_FILES.map((f) => `.claude/skills/detent-${f}`);
const AGENTS_SKILLS = SKILL_FILES.map((f) => `.agents/skills/detent-${f}`);

const DETENT_JSON = `{
  "language": "uk",
  "specFile": "spec.md",
  "specsDir": "docs/specs",
  "plansDir": "docs/plans",
  "gate": "npm test && npm run typecheck",
  "baseBranch": "origin/main",
  "tmpDir": "tmp",
  "reviewers": [
    "codex",
    "claude",
    "agy"
  ],
  "models": {
    "codex": "gpt-6.1-sol",
    "agy": "gemini-4-argon"
  }
}
`;

const packageFile = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
const VERSION = (JSON.parse(packageFile('package.json')) as { version: string }).version;
const CONSTITUTION = packageFile('constitution/constitution.md').replace(/\s+$/, '');
const INNER_DEV = `${CONSTITUTION}\n\n${DEV}\n`;
const INNER_NO_DEV = `${CONSTITUTION}\n`;
const BLOCK_DEV = `${BEGIN}\n${INNER_DEV}${END}\n`;
const BLOCK_NO_DEV = `${BEGIN}\n${INNER_NO_DEV}${END}\n`;

// Independently specified target fragment: the surrounding constitution must stay unchanged.
const AGENTS_RULE = `6. **The reviewer is not the author.** Before a PR, and before a spec goes to the owner, a model
   of another family reviews it. In Codex, use \`cross_review\` on server \`detent\`: spec arguments
   \`{author:"codex",kind:"spec",path,revision:"HEAD"}\`; code arguments
   \`{author:"codex",kind:"code",base,head:"HEAD"}\`, with base defaulting to \`baseBranch\` in \`detent.json\`.
   Use requested refs unchanged in Codex MCP arguments: a requested spec commit goes in \`revision\`, and requested code refs go in \`base\` and \`head\`. Only unspecified revision/head default to \`HEAD\`; unspecified base defaults to \`baseBranch\` from \`detent.json\`. These examples are defaults, not fixed refs.
   Codex CLI, Desktop, and IDE use the shared project MCP grant. Call the tool when available.
   If the tool is missing, pause the review. Have the operator run setup in this checkout with
   \`detent install --agents --hosts codex-cli\` for CLI or
   \`detent install --agents --hosts codex-desktop\` for Desktop. For IDE, use one of those supported
   setup routes for the shared project grant. The readiness target covers the selected CLI or Desktop
   context. IDE readiness remains unverified. After successful setup, refresh the requesting client:
   start a new Codex session in the same checkout. If the tool is still missing, report that it is
   unavailable. If access is denied, respect the host decision and report the reason to the operator.
   In both cases, leave the review pending. No shell fallback (including Node or npx) and no automatic
   paid retry.
   Take the marker and report from the completed response.
   In Antigravity, use \`npx -y @ysilvestrov/detent cross-review --author <id>\` (add
   \`--spec <file>\` for a spec), --author agy on Gemini or --author claude on Claude.
   The protocol is in \`detent-cross-review\`. CI's \`detent pr-review\` complements this review;
   the rule of another family applies only to cross-review.\n`;
const AGENTS_CONSTITUTION = CONSTITUTION.replace(
  /(?<=<!-- detent:run constitution begin -->\n)[\s\S]*?(?=<!-- detent:run constitution end -->)/,
  AGENTS_RULE,
);
const AGENTS_INNER_DEV = `${AGENTS_CONSTITUTION}\n\n${DEV}\n`;
const AGENTS_BLOCK_DEV = `${BEGIN}\n${AGENTS_INNER_DEV}${END}\n`;
const AGENTS_BLOCK_NO_DEV = `${BEGIN}\n${AGENTS_CONSTITUTION}\n${END}\n`;

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'detent-install-'));
  const repo = join(base, 'repo');
  const home = join(base, 'home');
  const plain = join(base, 'plain'); // not a git repository
  mkdirSync(repo);
  mkdirSync(home);
  mkdirSync(plain);
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: base } as Record<string, string>;
  const r = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git init: ${r.stderr}`);

  let out: string[] = [];
  let err: string[] = [];
  const run = (argv: string[], cwd = repo, chooseHosts?: InstallIo['chooseHosts'], extra: Partial<InstallIo> = {}) => {
    out = [];
    err = [];
    return install(argv, { cwd, env, home, chooseHosts, ...extra, out: (l) => out.push(l), err: (l) => err.push(l) });
  };
  const put = (dir: string, path: string, text: string) => {
    const file = join(dir, ...path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const read = (path: string) => readFileSync(join(repo, ...path.split('/')), 'utf8');
  // Every file of the repository outside .git, sorted.
  const tree = (dir = repo, prefix = ''): string[] => readdirSync(dir, { withFileTypes: true })
    .filter((e) => !(prefix === '' && e.name === '.git'))
    .flatMap((e) => (e.isDirectory() ? tree(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]))
    .sort();
  // Path → bytes (base64) of every file outside .git.
  const snapshot = () => Object.fromEntries(tree().map((p) => [p, readFileSync(join(repo, ...p.split('/'))).toString('base64')]));
  return {
    repo, home, plain, env, run, read, tree, snapshot,
    putRepo: (path: string, text: string) => put(repo, path, text),
    putHome: (path: string, text: string) => put(home, path, text),
    out: () => out,
    err: () => err,
  };
}

const FULL_TREE = [...AGENTS_SKILLS, ...CLAUDE_SKILLS, '.detent/manifest.json', '.gitignore', 'AGENTS.md', 'CLAUDE.md', 'detent.json'];
const PLAN_ORDER = [...CLAUDE_SKILLS, ...AGENTS_SKILLS, 'CLAUDE.md', 'AGENTS.md', 'detent.json', '.gitignore', '.detent/manifest.json'];
const NO_HOST_STATUS = 'agents: files delivered; no host selected; permission setup incomplete; runtime and live review unverified';
const NO_SUPERPOWERS = [
  'claude: Superpowers not found; detent-dev-cycle line in CLAUDE.md: yes',
  'agents: Superpowers not found; detent-dev-cycle line in AGENTS.md: yes',
];

describe('install: first install', () => {
  test('delivers requested-ref precedence alongside the default Codex examples', async () => {
    const s = setup();
    expect(await s.run([])).toBe(6);
    for (const path of [
      '.agents/skills/detent-cross-review/SKILL.md',
      '.agents/skills/detent-design-spec/SKILL.md',
      '.agents/skills/detent-design-spec/spec-format.md',
      'AGENTS.md',
    ]) {
      expect(s.read(path)).toContain('Use requested refs unchanged in Codex MCP arguments');
      expect(s.read(path)).toContain('Only unspecified revision/head default to `HEAD`');
      expect(s.read(path)).toContain('{author:"codex",kind:"spec",path,revision:"HEAD"}');
    }
    expect(s.read('.agents/skills/detent-cross-review/SKILL.md')).toContain('{author:"codex",kind:"code",base,head:"HEAD"}');
    expect(s.read('.agents/skills/detent-cross-review/SKILL.md')).toContain('base defaults to `baseBranch` from `detent.json`');
    expect(s.read('.claude/skills/detent-cross-review/SKILL.md')).toBe(packageFile('skills/cross-review/SKILL.md'));
  }, E2E_TIMEOUT);
  test('real delivered review instructions separate Codex MCP from Antigravity and Claude CLI', async () => {
    const s = setup();
    expect(await s.run([])).toBe(6);
    const review = s.read('.agents/skills/detent-cross-review/SKILL.md');
    expect(review).toContain('server `detent`');
    expect(review).toContain('{author:"codex",kind:"spec",path,revision:"HEAD"}');
    expect(review).toContain('{author:"codex",kind:"code",base,head:"HEAD"}');
    expect(review).toContain('`baseBranch`');
    expect(review).toContain('detent install --agents --hosts codex-cli');
    expect(review).toContain('detent install --agents --hosts codex-desktop');
    expect(review).toContain('No shell fallback');
    expect(review).toContain('No automatic paid retry');
    expect(review).toContain('completed response');
    expect(review).toContain('npx -y @ysilvestrov/detent cross-review --author <id> --spec <file>');
    expect(review).toContain('--author agy');
    expect(review).toContain('<!-- detent:author begin -->\nIn Codex, declare author:"codex" in the MCP arguments below.\nIn Antigravity on a Gemini model, pass --author agy; on a Claude model, pass --author claude.');
    expect(review).not.toContain(AGENTS_AUTHOR);
    expect(review).not.toContain('cross-review --author codex');
    expect(s.read('.agents/skills/detent-design-spec/SKILL.md')).toContain('{author:"codex",kind:"spec",path,revision:"HEAD"}');
    expect(s.read('.agents/skills/detent-design-spec/spec-format.md')).toContain('completed response');
    expect(s.read('AGENTS.md')).toContain('cross_review');
    expect(s.read('CLAUDE.md')).toContain('npx -y @ysilvestrov/detent cross-review');
    expect(s.read('.claude/skills/detent-cross-review/SKILL.md')).toBe(packageFile('skills/cross-review/SKILL.md'));
    expect(s.read('.agents/skills/detent-pr-slicing/SKILL.md')).toBe(packageFile('skills/pr-slicing/SKILL.md'));
    expect(s.read('.agents/skills/detent-dev-cycle/SKILL.md')).not.toContain('cross-review --spec');
    for (const path of [...AGENTS_SKILLS, ...CLAUDE_SKILLS, 'AGENTS.md', 'CLAUDE.md']) {
      expect(s.read(path)).not.toMatch(/npx detent\b/);
    }
  }, E2E_TIMEOUT);
  test('the delivered review skill and constitution give IDE a project MCP route even when the tool is missing or denied', async () => {
    const s = setup();
    expect(await s.run(['--agents'])).toBe(6);
    for (const path of ['.agents/skills/detent-cross-review/SKILL.md', 'AGENTS.md']) {
      const text = s.read(path);
      expect(text).toMatch(/IDE[\s\S]*shared project MCP grant/);
      expect(text).toMatch(/IDE[\s\S]*start a new Codex session.*same checkout/);
      expect(text).toMatch(/denied[\s\S]*report the reason/);
      expect(text).not.toContain('--hosts codex-ide');
    }
  }, E2E_TIMEOUT);
  test('both targets: the file tree, the copied skills, both blocks, detent.json, .gitignore and the output', async () => {
    const s = setup();
    expect(await s.run([])).toBe(6);
    expect(s.err()).toEqual([]);
    expect(s.tree()).toEqual(FULL_TREE);
    expect(s.out()).toEqual([...PLAN_ORDER.map((p) => `create    ${p}`), ...NO_SUPERPOWERS, NO_HOST_STATUS]);

    expect(CLAUDE_SKILLS.map((p) => s.read(p))).toEqual(SKILL_FILES.map((f) => packageFile(`skills/${f}`)));
    expect(AGENTS_SKILLS.slice(3).map((p) => s.read(p))).toEqual(SKILL_FILES.slice(3).map((f) => packageFile(`skills/${f}`)));
    expect(s.read('.claude/skills/detent-cross-review/SKILL.md')).toContain(`<!-- detent:author begin -->\n${CLAUDE_AUTHOR}\n<!-- detent:author end -->`);
    expect(s.read('.agents/skills/detent-cross-review/SKILL.md')).toContain('In Codex, declare author:"codex" in the MCP arguments below.');

    expect(s.read('CLAUDE.md')).toBe(BLOCK_DEV);
    expect(s.read('AGENTS.md')).toBe(AGENTS_BLOCK_DEV);
    expect(s.read('detent.json')).toBe(DETENT_JSON);
    expect(s.read('.gitignore')).toBe('tmp\n');
  }, E2E_TIMEOUT);

  test('the manifest: the version, a hash of every written skill file, and of each block\'s inner text', async () => {
    const s = setup();
    expect(await s.run([])).toBe(6);
    const manifest = JSON.parse(s.read('.detent/manifest.json')) as { detentVersion: string; files: Record<string, unknown>; blocks: Record<string, unknown> };
    expect(manifest.detentVersion).toBe(VERSION);
    expect(Object.keys(manifest.files)).toEqual([...AGENTS_SKILLS, ...CLAUDE_SKILLS]);
    expect(Object.values(manifest.files)).toEqual([...AGENTS_SKILLS, ...CLAUDE_SKILLS].map((p) => ({ sha256: sha(s.read(p)), version: VERSION })));
    expect(manifest.blocks).toEqual({
      'AGENTS.md': { sha256: sha(AGENTS_INNER_DEV), version: VERSION },
      'CLAUDE.md': { sha256: sha(INNER_DEV), version: VERSION },
    });
  }, E2E_TIMEOUT);

  test('--claude: only .claude/ and CLAUDE.md, plus detent.json, .gitignore and the manifest', async () => {
    const s = setup();
    expect(await s.run(['--claude'])).toBe(0);
    expect(s.tree()).toEqual([...CLAUDE_SKILLS, '.detent/manifest.json', '.gitignore', 'CLAUDE.md', 'detent.json']);
    expect(s.out()).toEqual([
      ...[...CLAUDE_SKILLS, 'CLAUDE.md', 'detent.json', '.gitignore', '.detent/manifest.json'].map((p) => `create    ${p}`),
      NO_SUPERPOWERS[0],
    ]);
    const manifest = JSON.parse(s.read('.detent/manifest.json')) as { files: Record<string, unknown>; blocks: Record<string, unknown> };
    expect(Object.keys(manifest.files)).toEqual(CLAUDE_SKILLS);
    expect(Object.keys(manifest.blocks)).toEqual(['CLAUDE.md']);
  }, E2E_TIMEOUT);

  test('--dry-run prints the exact list and writes nothing', async () => {
    const s = setup();
    expect(await s.run(['--claude', '--dry-run'])).toBe(0);
    expect(s.tree()).toEqual([]);
    expect(s.out()).toEqual([
      ...[...CLAUDE_SKILLS, 'CLAUDE.md', 'detent.json', '.gitignore', '.detent/manifest.json'].map((p) => `dry-run: create    ${p}`),
      `dry-run: ${NO_SUPERPOWERS[0]}`,
      'dry-run: nothing written',
    ]);
    expect(s.err()).toEqual([]);
  }, E2E_TIMEOUT);
});

describe('install: read-only delivery inspection', () => {
  test('derives only the target named by the installed manifest', async () => {
    const s = setup();
    expect(await s.run(['--agents'])).toBe(6);
    expect(inspectInstalledDelivery(s.repo, s.home)).toEqual({ filesInstalled: true, reasons: [], targets: ['agents'] });
    const claude = inspectInstalledDelivery(s.repo, s.home, ['claude']);
    expect(claude.filesInstalled).toBe(false);
    expect(claude.targets).toEqual(['claude']);
    expect(claude.reasons.join('\n')).toContain('CLAUDE.md');
  }, E2E_TIMEOUT);

  test('reports missing manifest target data instead of assuming both targets', () => {
    const s = setup();
    expect(inspectInstalledDelivery(s.repo, s.home)).toEqual({
      filesInstalled: false, reasons: ['.detent/manifest.json is missing; installed target selection is unknown'],
    });
  });
});

describe('install: again', () => {
  test('legacy manifest-owned shared instructions upgrade once, keeping foreign constitution bytes', async () => {
    const s = setup();
    expect(await s.run([])).toBe(6);
    const legacy: Record<string, string> = {
      '.agents/skills/detent-cross-review/SKILL.md': '# Cross-review\nYou are Codex: pass --author codex.\nnpx -y @ysilvestrov/detent cross-review --author <id>\n',
      '.agents/skills/detent-design-spec/SKILL.md': '# Spec\nnpx -y @ysilvestrov/detent cross-review --spec <file>\n',
      '.agents/skills/detent-design-spec/spec-format.md': '# Format\nSpec-review: from CLI stdout\n',
    };
    const manifest = JSON.parse(s.read('.detent/manifest.json')) as {
      detentVersion: string; files: Record<string, { sha256: string; version: string }>;
      blocks: Record<string, { sha256: string; version: string }>;
    };
    for (const [path, content] of Object.entries(legacy)) {
      s.putRepo(path, content);
      manifest.files[path] = { sha256: sha(content), version: '0.4.0' };
    }
    const oldInner = '## Rules\nReview through npx -y @ysilvestrov/detent cross-review\n';
    const head = '# Own rules\r\n\r\n';
    const tail = '\r\nOwn tail\r\n';
    s.putRepo('AGENTS.md', `${head}${BEGIN}\n${oldInner}${END}\n${tail}`);
    manifest.blocks['AGENTS.md'] = { sha256: sha(oldInner), version: '0.4.0' };
    manifest.detentVersion = '0.4.0';
    s.putRepo('.detent/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);

    expect(await s.run([])).toBe(6);
    expect(s.out().filter((line) => line.startsWith('update'))).toEqual([
      'update    .agents/skills/detent-cross-review/SKILL.md',
      'update    .agents/skills/detent-design-spec/SKILL.md',
      'update    .agents/skills/detent-design-spec/spec-format.md',
      'update    AGENTS.md', 'update    .detent/manifest.json',
    ]);
    expect(s.read('AGENTS.md')).toBe(`${head}${AGENTS_BLOCK_DEV}${tail}`);
    expect(s.read('.agents/skills/detent-cross-review/SKILL.md')).toContain('server `detent`');
    const upgraded = s.snapshot();
    expect(await s.run([])).toBe(6);
    expect(s.snapshot()).toEqual(upgraded);
    expect(s.out()).toEqual([...PLAN_ORDER.map((p) => `unchanged ${p}`), ...NO_SUPERPOWERS, NO_HOST_STATUS]);
  }, E2E_TIMEOUT);

  test('a user edit to legacy shared instructions blocks migration with exit 4 and no writes', async () => {
    const s = setup();
    expect(await s.run([])).toBe(6);
    const path = '.agents/skills/detent-cross-review/SKILL.md';
    const legacy = 'npx -y @ysilvestrov/detent cross-review --author codex\n';
    const manifest = JSON.parse(s.read('.detent/manifest.json')) as { files: Record<string, { sha256: string; version: string }> };
    manifest.files[path] = { sha256: sha(legacy), version: '0.4.0' };
    s.putRepo('.detent/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
    s.putRepo(path, `${legacy}My own rule\n`);
    s.putRepo('.gitignore', 'node_modules/\n');
    const before = s.snapshot();
    expect(await s.run([])).toBe(4);
    expect(s.snapshot()).toEqual(before);
    expect(s.err()).toEqual([
      `install: conflict: ${path}: changed since detent wrote it (sha256 differs from the manifest)`,
      'install: nothing written; restore this file by hand or move the change outside the markers, then run install again',
    ]);
  }, E2E_TIMEOUT);
  test('a second install changes no byte and reports everything unchanged', async () => {
    const s = setup();
    expect(await s.run([])).toBe(6);
    const before = s.snapshot();
    expect(await s.run([])).toBe(6);
    expect(s.snapshot()).toEqual(before);
    expect(s.out()).toEqual([...PLAN_ORDER.map((p) => `unchanged ${p}`), ...NO_SUPERPOWERS, NO_HOST_STATUS]);
  }, E2E_TIMEOUT);

  test('a block the previous version wrote (old marker, old command, its manifest record): rewritten, the text outside stays', async () => {
    const s = setup();
    const head = '# Acme\n\nOur own rules.\n';
    const tail = '\n## After the block\nStill ours.\n';
    s.putRepo('CLAUDE.md', head);
    expect(await s.run(['--claude'])).toBe(0);
    // What the previous version wrote: the old command in the marker and in the constitution text,
    // and the manifest record, a hash of that inner text.
    const OLD = (text: string) => text.replaceAll('npx -y @ysilvestrov/detent', 'npx detent');
    const oldInner = OLD(INNER_DEV);
    expect(oldInner).not.toBe(INNER_DEV);
    s.putRepo('CLAUDE.md', `${head}\n${OLD(BEGIN)}\n${oldInner}${END}\n${tail}`);
    const manifest = JSON.parse(s.read('.detent/manifest.json')) as { blocks: Record<string, { sha256: string; version: string }> };
    manifest.blocks['CLAUDE.md'] = { sha256: sha(oldInner), version: '0.2.0' };
    s.putRepo('.detent/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);

    expect(await s.run(['--claude'])).toBe(0);
    expect(s.read('CLAUDE.md')).toBe(`${head}\n${BLOCK_DEV}${tail}`);
    expect(s.out()).toContain('update    CLAUDE.md');
  }, E2E_TIMEOUT);

  test('a skill edited by hand: exit 4, the list, and every file byte-identical (an outdated .gitignore not appended)', async () => {
    const s = setup();
    expect(await s.run([])).toBe(6);
    s.putRepo('.claude/skills/detent-design-spec/SKILL.md', 'my own version\n');
    s.putRepo('.gitignore', 'node_modules/\n');
    const before = s.snapshot();
    expect(await s.run([])).toBe(4);
    expect(s.snapshot()).toEqual(before);
    expect(s.read('.gitignore')).toBe('node_modules/\n');
    expect(s.out()).toEqual([]);
    expect(s.err()).toEqual([
      'install: conflict: .claude/skills/detent-design-spec/SKILL.md: changed since detent wrote it (sha256 differs from the manifest)',
      'install: nothing written; restore this file by hand or move the change outside the markers, then run install again',
    ]);
  }, E2E_TIMEOUT);

  test('conflicts with no manifest: nothing written at all, not even detent.json, .gitignore or the manifest', async () => {
    const s = setup();
    s.putRepo('.agents/skills/detent-pr-slicing/SKILL.md', 'copied by hand, edited\n');
    s.putRepo('CLAUDE.md', `# Acme\n\n${BEGIN}\nhalf a block\n`);
    const before = s.snapshot();
    expect(await s.run([])).toBe(4);
    expect(s.snapshot()).toEqual(before);
    expect(s.tree()).toEqual(['.agents/skills/detent-pr-slicing/SKILL.md', 'CLAUDE.md']);
    expect(s.err()).toEqual([
      'install: conflict: .agents/skills/detent-pr-slicing/SKILL.md: differs from what detent would write and has no manifest record',
      'install: conflict: CLAUDE.md: broken constitution markers: a begin marker without an end marker',
      'install: nothing written; restore these files by hand or move the change outside the markers, then run install again',
    ]);
  }, E2E_TIMEOUT);

  test('CLAUDE.md: the text outside the markers stays byte for byte, on append and on replace', async () => {
    const s = setup();
    const head = '# Acme\r\n\r\nOur own rules.\r\n';
    s.putRepo('CLAUDE.md', head);
    expect(await s.run(['--claude'])).toBe(0);
    expect(s.read('CLAUDE.md')).toBe(`${head}\n${BLOCK_DEV}`);

    const tail = '\r\n## After the block\r\nStill ours.\r\n';
    s.putRepo('CLAUDE.md', `${s.read('CLAUDE.md')}${tail}`);
    expect(await s.run(['--claude', '--superpowers', 'yes'])).toBe(0);
    expect(s.read('CLAUDE.md')).toBe(`${head}\n${BLOCK_NO_DEV}${tail}`);
    expect(s.out()).toContain('update    CLAUDE.md');
    expect(s.out()).toContain('claude: Superpowers not found, overridden by --superpowers yes; detent-dev-cycle line in CLAUDE.md: no');
  }, E2E_TIMEOUT);

  test('a skill the manifest records and the package no longer ships: kept, and named as stale', async () => {
    const s = setup();
    expect(await s.run(['--claude'])).toBe(0);
    s.putRepo('.claude/skills/detent-old/SKILL.md', 'old\n');
    const manifest = JSON.parse(s.read('.detent/manifest.json')) as { files: Record<string, unknown> };
    manifest.files['.claude/skills/detent-old/SKILL.md'] = { sha256: sha('old\n'), version: '0.0.9' };
    s.putRepo('.detent/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
    expect(await s.run(['--claude'])).toBe(0);
    expect(s.read('.claude/skills/detent-old/SKILL.md')).toBe('old\n');
    expect(s.out()).toEqual([
      ...[...CLAUDE_SKILLS, 'CLAUDE.md', 'detent.json', '.gitignore'].map((p) => `unchanged ${p}`),
      'update    .detent/manifest.json',
      NO_SUPERPOWERS[0],
      'note: .claude/skills/detent-old/SKILL.md: stale, delete with a script if not needed',
    ]);
  }, E2E_TIMEOUT);
});

describe('install: Superpowers, per target', () => {
  test('enabled for Claude in ~/.claude/settings.json: no dev-cycle line in CLAUDE.md only', async () => {
    const s = setup();
    s.putHome('.claude/settings.json', '{ "enabledPlugins": { "superpowers@claude-plugins-official": true } }\n');
    expect(await s.run([])).toBe(6);
    expect(s.read('CLAUDE.md')).toBe(BLOCK_NO_DEV);
    expect(s.read('AGENTS.md')).toBe(AGENTS_BLOCK_DEV);
    expect(s.out().slice(-3, -1)).toEqual([
      'claude: Superpowers found (~/.claude/settings.json: enabledPlugins["superpowers@claude-plugins-official"]); detent-dev-cycle line in CLAUDE.md: no',
      'agents: Superpowers not found; detent-dev-cycle line in AGENTS.md: yes',
    ]);
  }, E2E_TIMEOUT);

  test('in the Codex plugin cache: no dev-cycle line in AGENTS.md only', async () => {
    const s = setup();
    mkdirSync(join(s.home, '.codex', 'plugins', 'cache', 'x', 'superpowers', '7.0.1'), { recursive: true });
    expect(await s.run([])).toBe(6);
    expect(s.read('CLAUDE.md')).toBe(BLOCK_DEV);
    expect(s.read('AGENTS.md')).toBe(AGENTS_BLOCK_NO_DEV);
    expect(s.out().slice(-3, -1)).toEqual([
      'claude: Superpowers not found; detent-dev-cycle line in CLAUDE.md: yes',
      'agents: Superpowers found (~/.codex/plugins/cache/x/superpowers/); detent-dev-cycle line in AGENTS.md: no',
    ]);
  }, E2E_TIMEOUT);

  test('--superpowers no overrides a finding', async () => {
    const s = setup();
    s.putHome('.claude/settings.json', '{ "enabledPlugins": { "superpowers@m": true } }\n');
    expect(await s.run(['--claude', '--superpowers', 'no'])).toBe(0);
    expect(s.read('CLAUDE.md')).toBe(BLOCK_DEV);
    expect(s.out().at(-1)).toBe('claude: Superpowers found (~/.claude/settings.json: enabledPlugins["superpowers@m"]), overridden by --superpowers no; detent-dev-cycle line in CLAUDE.md: yes');
  }, E2E_TIMEOUT);
});

describe('install: the detent plugin enabled in the project', () => {
  const WARNING = 'install: warning: the detent plugin is enabled in .claude/settings.json; with the skills copied into .claude/skills/ as well, Claude sees each skill twice (detent:design-spec and detent-design-spec)';

  test('a Claude install warns about duplicates and still installs', async () => {
    const s = setup();
    s.putRepo('.claude/settings.json', '{ "enabledPlugins": { "detent@x": true } }\n');
    expect(await s.run(['--claude'])).toBe(0);
    expect(s.err()).toEqual([WARNING]);
    expect(s.read('CLAUDE.md')).toBe(BLOCK_DEV);
  }, E2E_TIMEOUT);

  test('an --agents install copies nothing into .claude/ and does not warn', async () => {
    const s = setup();
    s.putRepo('.claude/settings.json', '{ "enabledPlugins": { "detent@x": true } }\n');
    expect(await s.run(['--agents'])).toBe(6);
    expect(s.err()).toEqual([]);
    expect(s.tree()).toEqual([...AGENTS_SKILLS, '.claude/settings.json', '.detent/manifest.json', '.gitignore', 'AGENTS.md', 'detent.json']);
  }, E2E_TIMEOUT);
});

// Links are made with what Windows allows without admin rights: a hard link for a file, a
// junction for a directory (the type is ignored on POSIX, where it is a plain symlink).
describe('install: target paths that are one thing on disk', () => {
  test('CLAUDE.md hard-linked to AGENTS.md: exit 2, nothing written', async () => {
    const s = setup();
    s.putRepo('AGENTS.md', '# shared\n');
    linkSync(join(s.repo, 'AGENTS.md'), join(s.repo, 'CLAUDE.md'));
    const before = s.snapshot();
    expect(await s.run([])).toBe(2);
    expect(s.err()).toEqual(['install: CLAUDE.md and AGENTS.md are the same on disk (a link); install one target: --claude or --agents']);
    expect(s.snapshot()).toEqual(before);
  }, E2E_TIMEOUT);

  test('.claude/skills linked to .agents/skills: exit 2, nothing written', async () => {
    const s = setup();
    s.putRepo('.agents/skills/mine/SKILL.md', 'mine\n');
    mkdirSync(join(s.repo, '.claude'));
    symlinkSync(join(s.repo, '.agents', 'skills'), join(s.repo, '.claude', 'skills'), 'junction');
    expect(await s.run([])).toBe(2);
    expect(s.err()).toEqual(['install: .claude/skills and .agents/skills are the same on disk (a link); install one target: --claude or --agents']);
    expect(s.tree()).toEqual(['.agents/skills/mine/SKILL.md', '.claude/skills']); // tree() lists a link, it does not follow it
  }, E2E_TIMEOUT);

  test('one target alone is not checked for aliases: the link is that target\'s own business', async () => {
    const s = setup();
    s.putRepo('AGENTS.md', '# shared\n');
    linkSync(join(s.repo, 'AGENTS.md'), join(s.repo, 'CLAUDE.md'));
    expect(await s.run(['--claude'])).toBe(0);
    expect(s.read('AGENTS.md')).toBe(s.read('CLAUDE.md'));
  }, E2E_TIMEOUT);
});

describe('install: a Superpowers skill linked into .agents/skills', () => {
  test('a linked using-superpowers directory counts as found', async () => {
    const s = setup();
    s.putHome('superpowers/skills/using-superpowers/SKILL.md', 'sp\n');
    mkdirSync(join(s.repo, '.agents', 'skills'), { recursive: true });
    symlinkSync(join(s.home, 'superpowers', 'skills', 'using-superpowers'), join(s.repo, '.agents', 'skills', 'using-superpowers'), 'junction');
    expect(await s.run(['--agents', '--dry-run'])).toBe(0);
    expect(s.out()).toContain('dry-run: agents: Superpowers found (.agents/skills/using-superpowers/); detent-dev-cycle line in AGENTS.md: no');
  }, E2E_TIMEOUT);
});

describe('install: errors (exit 2, nothing written)', () => {
  test('not inside a git repository', async () => {
    const s = setup();
    expect(await s.run([], s.plain)).toBe(2);
    expect(s.err()).toEqual(['install: not inside a git repository (git rev-parse --show-toplevel: fatal: not a git repository (or any of the parent directories): .git)']);
    expect(readdirSync(s.plain)).toEqual([]);
  }, E2E_TIMEOUT);

  test('a broken manifest', async () => {
    const s = setup();
    s.putRepo('.detent/manifest.json', '{ "detentVersion": 1 }\n');
    expect(await s.run([])).toBe(2);
    expect(s.err()).toEqual(['install: .detent/manifest.json: "detentVersion" must be a string']);
    expect(s.tree()).toEqual(['.detent/manifest.json']);
  }, E2E_TIMEOUT);

  test('a bad argument', async () => {
    const s = setup();
    expect(await s.run(['--superpowers', 'maybe'])).toBe(2);
    expect(s.err()).toEqual([`install: unknown --superpowers value "maybe" (expected yes|no)\n${USAGE}`]);
    expect(s.tree()).toEqual([]);
  }, E2E_TIMEOUT);
});


describe('install: explicit hosts and incomplete Codex setup', () => {
  test('noninteractive defaults deliver everything without selecting a host from PATH', async () => {
    const s = setup();
    s.putHome('bin/codex.exe', 'not executable');
    const pathKeys = Object.keys(s.env).filter((name) => process.platform === 'win32' ? name.toLowerCase() === 'path' : name === 'PATH');
    const inheritedPath = s.env[pathKeys[0] ?? 'PATH'] ?? '';
    for (const name of pathKeys) delete s.env[name];
    s.env.PATH = `${join(s.home, 'bin')}${process.platform === 'win32' ? ';' : ':'}${inheritedPath}`;
    expect(await s.run([])).toBe(6);
    expect(s.tree()).toEqual(FULL_TREE);
    expect(s.out().join('\n')).toContain('no host selected');
    expect(s.out().join('\n')).not.toMatch(/configured|ready|proposal saved/i);
    const before = s.snapshot();
    expect(await s.run([])).toBe(6);
    expect(s.snapshot()).toEqual(before);
  }, E2E_TIMEOUT);
  test('explicit agy delivers shared instructions with legacy command and manual setup', async () => {
    const s = setup();
    expect(await s.run(['--agents', '--hosts', 'agy'])).toBe(0);
    expect(s.read('.agents/skills/detent-cross-review/SKILL.md')).toContain('npx -y @ysilvestrov/detent cross-review --author <id>');
    expect(s.out().join('\n')).toContain('Handle any host approval manually for that exact invocation');
    expect(s.out().join('\n')).toContain('--author agy on Gemini or --author claude on Claude');
    expect(s.tree()).not.toContain('CLAUDE.md');
  }, E2E_TIMEOUT);
  test.each(['codex-cli', 'codex-desktop'])('explicit %s and skip deliver files but do not configure permission', async (host) => {
    const s = setup();
    expect(await s.run(['--agents', '--hosts', host, '--permissions', 'skip'])).toBe(6);
    expect(s.tree()).toEqual([...AGENTS_SKILLS, '.detent/manifest.json', '.gitignore', 'AGENTS.md', 'detent.json']);
    expect(s.out().join('\n')).toContain('permission setup incomplete');
    expect(s.out().join('\n')).not.toMatch(/configured|ready|proposal saved/i);
  });
  test('Codex requested independently of Claude-only delivery still returns incomplete', async () => {
    const s = setup();
    expect(await s.run(['--claude', '--hosts', 'codex-cli'])).toBe(6);
    expect(s.tree()).toEqual([...CLAUDE_SKILLS, '.detent/manifest.json', '.gitignore', 'CLAUDE.md', 'detent.json']);
  }, E2E_TIMEOUT);
  test('chooser selection does not grant permission; EOF delivers files without a host', async () => {
    const s = setup();
    let calls = 0;
    expect(await s.run([], s.repo, async () => { calls++; return ['codex-desktop']; })).toBe(6);
    expect(calls).toBe(1);
    expect(s.out().join('\n')).toContain('permission setup incomplete');
    expect(s.tree()).toEqual(FULL_TREE);
    expect(await s.run([], s.repo, async () => null)).toBe(6);
    expect(s.out().join('\n')).toContain('no host selected');
  }, E2E_TIMEOUT);
  test('explicit hosts and Claude-only never ask the chooser', async () => {
    const s = setup();
    const choose = async (): Promise<never> => { throw new Error('unexpected chooser'); };
    expect(await s.run(['--claude'], s.repo, choose)).toBe(0);
    expect(await s.run(['--agents', '--hosts', 'agy'], s.repo, choose)).toBe(0);
  }, E2E_TIMEOUT);
  test('help and dry-run never ask, lock, propose, or write', async () => {
    const s = setup();
    const choose = async (): Promise<never> => { throw new Error('unexpected chooser'); };
    expect(await s.run(['--help'], s.plain, choose)).toBe(0);
    expect(s.out()).toEqual([USAGE]);
    expect(await s.run(['--dry-run'], s.repo, choose)).toBe(0);
    expect(s.tree()).toEqual([]);
  }, E2E_TIMEOUT);
  test('a permission assembly with delivery bytes that differ from the approved plan fails closed', async () => {
    const s = setup();
    let consentCalls = 0;
    const status = await s.run(['--agents', '--hosts', 'codex-cli'], s.repo, undefined, {
      prepareLocalPermission: async context => ({
        input: { dataRoot: s.home, snapshot: {} as never, proposal: { edits: [] } as never },
        deps: {} as never,
      }),
      chooseConsent: async () => { consentCalls++; return true; },
    });
    expect(status).toBe(6);
    expect(consentCalls).toBe(0);
    expect(s.tree()).toEqual([...AGENTS_SKILLS, '.detent/manifest.json', '.gitignore', 'AGENTS.md', 'detent.json']);
    expect(s.out().join('\n')).toContain('permission proposal checkout root differs from the selected checkout');
  }, E2E_TIMEOUT);
  test('pending recovery runs without consent and does not fall through to ordinary delivery', async () => {
    const s = setup();
    let consentCalls = 0;
    const status = await s.run(['--agents', '--hosts', 'codex-cli'], s.repo, undefined, {
      prepareLocalPermission: async () => ({ decision: 'recover' as const, run: async () => ({
        status: 'needs-action' as const, kind: 'pending-resumption' as const, reason: 'pending intent needs review',
        proposalHash: 'a'.repeat(64), package: { generation: '12345678-1234-4123-8123-123456789abc', reused: true }, record: {} as never,
      }) }),
      chooseConsent: async () => { consentCalls++; return true; },
    });
    expect(status).toBe(6);
    expect(consentCalls).toBe(0);
    expect(s.tree()).toEqual([]);
    expect(s.out().join('\n')).toContain('permission recovery incomplete');
  }, E2E_TIMEOUT);
  test('permission planning conflicts exit 4 before ordinary delivery writes', async () => {
    const s = setup();
    const before = s.snapshot();
    const status = await s.run(['--agents', '--hosts', 'codex-cli'], s.repo, undefined, {
      prepareLocalPermission: async () => { throw new PermissionPlanningConflict('foreign Codex namespace'); },
    });
    expect(status).toBe(4);
    expect(s.snapshot()).toEqual(before);
    expect(s.err().join('\n')).toContain('foreign Codex namespace');
  }, E2E_TIMEOUT);
  test('non-TTY ask saves an exact post-delivery proposal that direct apply activates; reuse needs no prompt', async () => {
    const s = setup();
    s.putRepo('.codex/config.toml', 'unrelated = "keep-secret-value"\n');
    const dataRootBase = realpathSync.native(mkdtempSync(join(tmpdir(), 'detent-install-protected-')));
    const dataRoot = join(dataRootBase, 'protected');
    const gitCommonDir = realpathSync.native(join(s.repo, '.git'));
    const gitIdentity = lstatSync(gitCommonDir, { bigint: true });
    const binding = {
      mainRoot: realpathSync.native(s.repo), gitCommonDir,
      gitCommonIdentity: { dev: String(gitIdentity.dev), ino: String(gitIdentity.ino) },
      gitExecutable: process.execPath,
    };
    const contents = {
      'package.json': Buffer.from(JSON.stringify({ name: '@ysilvestrov/detent', version: VERSION })),
      'dist/cli.js': Buffer.from('export const fixture = true;\n'),
    };
    const snapshot = { contents, contract: makeContract(VERSION, contents) };
    const capability: ProtectedCapability = {
      version: VERSION, digest: snapshot.contract.digest,
      reviewers: [{ provider: 'anthropic', id: 'claude', executable: process.execPath, model: 'claude-haiku-5-5' }],
    };
    const scope = { consumerScope: 'codex-local-project' as const, setupPolicy: 'local-config-v1' as const, nodeExecutable: process.execPath };
    let displayed: readonly string[] = [];
    const prepareLocalPermission = async (context: Parameters<NonNullable<InstallIo['prepareLocalPermission']>>[0]) => {
      const requestedGeneration = context.generationHint ?? context.applyProposal?.generationHint;
      const captured = requestedGeneration === undefined
        ? planProtectedGeneration(dataRoot, snapshot.contract)
        : { kind: 'publish' as const, previousGeneration: null, generation: requestedGeneration };
      const registration = join(dataRoot, 'projects', projectIdFor(binding), 'registration.json');
      type Saved = { revision: number; checkoutReceipts: Array<{ ownedBlockHashes: { agents: string | null; claude: string | null; configIgnore: string | null; codexConfig: string }; verifiedRevision: number; revokedAt: number | null }> };
      const saved = existsSync(registration) ? JSON.parse(readFileSync(registration, 'utf8')) as Saved : null;
      const receipt = saved?.checkoutReceipts[0];
      const pin = { node: process.execPath,
        entrypoint: join(dataRoot, 'packages', VERSION, snapshot.contract.digest, captured.generation, 'dist', 'cli.js'), registration };
      const currentConfig = context.before['.codex/config.toml'] ?? null;
      const plannedConfig = planLocalCodexConfig({ mode: 'setup', current: currentConfig, pin,
        ownedBlockHash: receipt?.ownedBlockHashes.codexConfig ?? null,
        history: receipt === undefined ? null : { verifiedRevision: receipt.verifiedRevision, revokedAt: receipt.revokedAt }, tracked: false });
      if (!('after' in plannedConfig) || plannedConfig.after === null || plannedConfig.ownedBlockHash === null) throw new Error('fixture config planner failed');
      const ignoreAction = context.plan.actions.find(action => action.path === '.gitignore');
      const ignoreBefore = context.before['.gitignore'] ?? null;
      const ignoreBase = ignoreAction?.kind === 'create' || ignoreAction?.kind === 'update'
        ? Buffer.from(ignoreAction.content) : ignoreBefore;
      const ignorePlan = planConfigIgnore(ignoreBase);
      if (!('after' in ignorePlan) || ignorePlan.after === null) throw new Error('fixture ignore planner failed');
      const edits: CheckoutEdit[] = context.plan.actions.flatMap(action => {
          if (action.kind !== 'create' && action.kind !== 'update') return [];
          if (action.path === '.gitignore') return [];
          const before = context.before[action.path] ?? null;
          return [{ subject: action.subject, path: action.path, beforeHash: before === null ? null : sha256(before), after: Buffer.from(action.content) }];
      });
      if (ignoreBefore === null ? !ignorePlan.after.equals(Buffer.from(ignoreBase ?? '')) : !ignorePlan.after.equals(ignoreBefore)) {
        edits.push({ subject: 'gitignore', path: '.gitignore', beforeHash: ignoreBefore === null ? null : sha256(ignoreBefore), after: ignorePlan.after });
      }
      edits.push({ subject: 'codexConfig', path: '.codex/config.toml', beforeHash: currentConfig === null ? null : sha256(currentConfig), after: plannedConfig.after });
      const observed = Object.entries(context.before).map(([path, bytes]) => ({ path, sha256: bytes === null ? null : sha256(bytes) }));
      observed.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      const proposal: import('../install/permission-proposal.js').PermissionProposalInput = {
        binding, root: realpathSync.native(s.repo), expectedRevision: saved?.revision ?? null, capability, scope,
        generationPlan: captured, pin,
        ownedBlockHashes: receipt?.ownedBlockHashes ?? { agents: null, claude: null, configIgnore: null, codexConfig: plannedConfig.ownedBlockHash },
        edits, observed,
        options: { targets: ['agents'], hosts: ['codex-cli'], superpowers: null },
      };
      return {
        input: { dataRoot, snapshot, proposal }, decision: captured.kind === 'reuse' ? 'reuse' as const : 'fresh' as const,
        deps: {
          prepareDataRoot: () => { mkdirSync(dataRoot, { recursive: true }); },
          rebuildUnderProjectLock: async () => ({ status: 'fresh' as const, proposal, ...(captured.kind === 'reuse' ? { decision: 'reuse' as const } : {}) }),
          // This wiring fixture uses a typed local-file verifier result. The actual checkout
          // verifier is exercised independently in local-verification.test.ts.
          verifyLocal: async (request: LocalPermissionVerificationRequest) => ({ kind: 'local-file', root: request.target.root,
            transactionId: request.target.transactionId, configHash: request.target.configHash } satisfies LocalCheckoutVerification),
        },
      };
    };
      const consent: NonNullable<InstallIo['chooseConsent']> = async request => {
      displayed = request.details;
      expect(request.sha256).toMatch(/^[a-f0-9]{64}$/);
      return true;
    };
    const deferred = await s.run(['--agents', '--hosts', 'codex-cli'], s.repo, undefined, { prepareLocalPermission });
    expect(deferred, s.out().join('\n')).toBe(6);
    const proposalPath = s.out().find(line => line.startsWith('permission proposal saved: '))?.slice('permission proposal saved: '.length);
    const proposalHash = s.out().find(line => line.startsWith('proposal sha256: '))?.slice('proposal sha256: '.length);
    expect(proposalPath).toBeDefined();
    expect(proposalHash).toMatch(/^[a-f0-9]{64}$/);
    expect(s.out().join('\n')).toContain(`--expect-hash`);
    expect(s.out().join('\n')).toContain(proposalHash as string);
    expect(s.out().join('\n')).toContain('detent install');
    expect(s.out().join('\n')).not.toContain('npx -y @ysilvestrov/detent');
    expect(relative(s.repo, proposalPath as string)).toMatch(/^\.\./u);
    if (process.platform !== 'win32') expect(statSync(proposalPath as string).mode & 0o777).toBe(0o600);
    const configPath = join(s.repo, '.codex', 'config.toml');
    const originalConfig = readFileSync(configPath);
    writeFileSync(configPath, Buffer.concat([originalConfig, Buffer.from('# drift after proposal\n')]));
    const driftSnapshot = s.snapshot();
    const stale = await s.run(['--agents', '--hosts', 'codex-cli', '--permissions', 'apply', '--proposal', proposalPath as string,
      '--expect-hash', proposalHash as string], s.repo, undefined, { prepareLocalPermission, chooseConsent: consent });
    expect(stale, s.err().join('\n')).toBe(4);
    expect(s.snapshot()).toEqual(driftSnapshot);
    expect(existsSync(dataRoot)).toBe(false);
    writeFileSync(configPath, originalConfig);
    const applied = await s.run(['--agents', '--hosts', 'codex-cli', '--permissions', 'apply', '--proposal', proposalPath as string,
      '--expect-hash', proposalHash as string], s.repo, undefined, { prepareLocalPermission, chooseConsent: consent });
    expect(applied, s.out().join('\n')).toBe(0);
    expect(displayed.join('\n')).toContain('scope: codex-local-project; checkout:');
    expect(displayed.join('\n')).toContain('policy: local-config-v1');
    expect(displayed.join('\n')).not.toContain('edit .agents/skills/detent-cross-review/SKILL.md:');
    expect(displayed.join('\n')).toContain('edit .codex/config.toml:');
    expect(displayed.join('\n')).not.toContain('keep-secret-value');
    expect(s.read('.codex/config.toml')).toContain('approval_mode = "approve"');
    expect(s.out().join('\n')).toContain('start a new client session');
    const reused = await s.run(['--agents', '--hosts', 'codex-cli'], s.repo, undefined, { prepareLocalPermission });
    expect(reused, s.out().join('\n')).toBe(0);
    expect(s.out().join('\n')).toContain('local permission configured');
  }, E2E_TIMEOUT);
  test.each([['--hosts', 'claude'], ['--hosts', 'agy,'], ['--permissions', 'no'], ['--permissions', 'apply']])('usage fails before Git and writes: %j', async (...args) => {
    const s = setup();
    expect(await s.run(args, s.plain)).toBe(2);
    expect(s.err().join('\n')).not.toContain('git rev-parse');
    expect(readdirSync(s.plain)).toEqual([]);
    expect(s.tree()).toEqual([]);
  });
  test('tracked Codex config conflicts before delivery for intended configuration', async () => {
    const s = setup();
    s.putRepo('.codex/config.toml', '# tracked config\n');
    const added = spawnSync('git', ['add', '--', '.codex/config.toml'], { cwd: s.repo, env: s.env, encoding: 'utf8' });
    expect(added.status).toBe(0);
    const before = s.snapshot();
    expect(await s.run(['--hosts', 'codex-cli'])).toBe(4);
    expect(s.snapshot()).toEqual(before);
    expect(s.err().join('\n')).toContain('tracked');
    expect(await s.run(['--hosts', 'codex-desktop', '--permissions', 'apply', '--proposal', 'missing.json', '--expect-hash', 'a'.repeat(64)])).toBe(4);
    expect(s.snapshot()).toEqual(before);
  }, E2E_TIMEOUT);
  test('targeted Codex dry-run checks the tracked configuration before succeeding', async () => {
    const s = setup();
    s.putRepo('.codex/config.toml', '# tracked config\n');
    expect(spawnSync('git', ['add', '--', '.codex/config.toml'], { cwd: s.repo, env: s.env }).status).toBe(0);
    const before = s.snapshot();
    expect(await s.run(['--agents', '--hosts', 'codex-cli', '--dry-run'])).toBe(4);
    expect(s.err()).toEqual(['install: .codex/config.toml is tracked; nothing written']);
    expect(s.snapshot()).toEqual(before);
  }, E2E_TIMEOUT);
  test.each([[], ['--hosts', 'agy'], ['--hosts', 'codex-cli', '--permissions', 'skip']])('delivery-only dry-run can preview tracked config checkout: %j', async (...args) => {
    const s = setup();
    s.putRepo('.codex/config.toml', '# tracked config\n');
    expect(spawnSync('git', ['add', '--', '.codex/config.toml'], { cwd: s.repo, env: s.env }).status).toBe(0);
    const before = s.snapshot();
    expect(await s.run(['--agents', '--dry-run', ...args])).toBe(0);
    expect(s.snapshot()).toEqual(before);
  }, E2E_TIMEOUT);
  test.skipIf(process.platform !== 'win32')('tracked case alias of the native Codex config conflicts before an Agents delivery', async () => {
    const s = setup();
    const tracked = '.CODEX/CONFIG.TOML';
    s.putRepo(tracked, '# tracked alias\n');
    expect(spawnSync('git', ['add', '--', tracked], { cwd: s.repo, env: s.env }).status).toBe(0);
    expect(s.read('.codex/config.toml')).toBe('# tracked alias\n');
    expect(s.tree()).toEqual([tracked]);
    const before = s.snapshot();
    expect(await s.run(['--agents', '--hosts', 'codex-cli'])).toBe(4);
    expect(s.err()).toEqual(['install: .codex/config.toml is tracked; nothing written']);
    expect(s.snapshot()).toEqual(before);
  }, E2E_TIMEOUT);
  test.skipIf(process.platform !== 'win32')('fails closed for a case-variant index entry with an absent destination', async () => {
    const s = setup();
    const tracked = '.CODEX/CONFIG.TOML';
    s.putRepo(tracked, '# tracked then removed from disk\n');
    expect(spawnSync('git', ['add', '--', tracked], { cwd: s.repo, env: s.env }).status).toBe(0);
    unlinkSync(join(s.repo, tracked));
    expect(s.tree()).toEqual([]);
    expect(await s.run(['--agents', '--hosts', 'codex-cli'])).toBe(4);
    expect(s.err()).toEqual(['install: cannot verify whether .codex/config.toml is tracked in this checkout; nothing written']);
    expect(s.tree()).toEqual([]);
  }, E2E_TIMEOUT);
  test.skipIf(process.platform === 'win32' || process.platform === 'darwin')('allows delivery when the case-variant index entry and config are distinct objects', async () => {
    const s = setup();
    s.putRepo('.CODEX/CONFIG.TOML', '# tracked alternate spelling\n');
    s.putRepo('.codex/config.toml', '# separate untracked config\n');
    expect(spawnSync('git', ['add', '--', '.CODEX/CONFIG.TOML'], { cwd: s.repo, env: s.env }).status).toBe(0);
    expect(await s.run(['--agents', '--hosts', 'codex-cli'])).toBe(6);
    expect(s.read('.CODEX/CONFIG.TOML')).toBe('# tracked alternate spelling\n');
    expect(s.read('.codex/config.toml')).toBe('# separate untracked config\n');
    expect(s.tree()).toEqual([...AGENTS_SKILLS, '.CODEX/CONFIG.TOML', '.codex/config.toml', '.detent/manifest.json', '.gitignore', 'AGENTS.md', 'detent.json'].sort());
  }, E2E_TIMEOUT);
  test('tracked Codex config still conflicts when Git has an alternate index', async () => {
    const s = setup();
    s.putRepo('.codex/config.toml', '# tracked config\n');
    expect(spawnSync('git', ['add', '--', '.codex/config.toml'], { cwd: s.repo, env: s.env }).status).toBe(0);
    s.env.GIT_INDEX_FILE = join(s.plain, 'alternate-index');
    expect(spawnSync('git', ['read-tree', '--empty'], { cwd: s.repo, env: s.env }).status).toBe(0);
    const before = s.snapshot();
    expect(await s.run(['--hosts', 'codex-cli'])).toBe(4);
    expect(s.snapshot()).toEqual(before);
    expect(s.err()).toEqual(['install: .codex/config.toml is tracked; nothing written']);
  }, E2E_TIMEOUT);
  test('tracked Codex config still conflicts when Git is directed to a foreign repository', async () => {
    const s = setup();
    s.putRepo('.codex/config.toml', '# tracked config\n');
    expect(spawnSync('git', ['add', '--', '.codex/config.toml'], { cwd: s.repo, env: s.env }).status).toBe(0);
    expect(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: s.plain, env: s.env }).status).toBe(0);
    s.env.GIT_DIR = join(s.plain, '.git');
    s.env.GIT_WORK_TREE = s.repo;
    const before = s.snapshot();
    expect(await s.run(['--hosts', 'codex-cli'])).toBe(4);
    expect(s.snapshot()).toEqual(before);
    expect(s.err()).toEqual(['install: .codex/config.toml is tracked; nothing written']);
  }, E2E_TIMEOUT);
  test('Codex config preflight rejects an enclosing checkout for a directed nested root', async () => {
    const s = setup();
    s.putRepo('nested/.codex/config.toml', '# tracked config in directed checkout\n');
    expect(spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: s.plain, env: s.env }).status).toBe(0);
    const nested = join(s.repo, 'nested');
    s.env.GIT_DIR = join(s.plain, '.git');
    s.env.GIT_WORK_TREE = nested;
    expect(spawnSync('git', ['add', '--', '.codex/config.toml'], { cwd: nested, env: s.env }).status).toBe(0);
    const before = s.snapshot();
    expect(await s.run(['--hosts', 'codex-cli'], nested)).toBe(4);
    expect(s.snapshot()).toEqual(before);
    expect(s.err()).toEqual(['install: cannot verify whether .codex/config.toml is tracked in this checkout; nothing written']);
  }, E2E_TIMEOUT);
  test.each([[], ['--hosts', 'agy'], ['--hosts', 'codex-cli', '--permissions', 'skip']])('tracked config is untouched when no config change is intended: %j', async (...args) => {
    const s = setup();
    s.putRepo('.codex/config.toml', '# tracked config\n');
    expect(spawnSync('git', ['add', '--', '.codex/config.toml'], { cwd: s.repo, env: s.env }).status).toBe(0);
    expect(await s.run(args)).toBe(args.some((arg) => arg === 'agy') ? 0 : 6);
    expect(s.read('.codex/config.toml')).toBe('# tracked config\n');
    expect(s.tree()).toContain('AGENTS.md');
  });
  test('apply is unavailable before any delivery or partial proposal operation', async () => {
    const s = setup();
    s.putRepo('proposal.json', '{}\n');
    const before = s.snapshot();
    expect(await s.run(['--hosts', 'codex-cli', '--permissions', 'apply', '--proposal', 'proposal.json', '--expect-hash', 'a'.repeat(64)])).toBe(6);
    expect(s.snapshot()).toEqual(before);
    expect(s.err().join('\n')).toContain('nothing written');
  }, E2E_TIMEOUT);
  test('delivery conflict remains exit 4 without partial writes or a prompt', async () => {
    const s = setup();
    s.putRepo('.agents/skills/detent-pr-slicing/SKILL.md', 'own change\n');
    const before = s.snapshot();
    expect(await s.run([], s.repo, async () => { throw new Error('unexpected chooser'); })).toBe(4);
    expect(s.snapshot()).toEqual(before);
  }, E2E_TIMEOUT);
  test('a skill created during the host prompt conflicts before delivery', async () => {
    const s = setup();
    const path = '.agents/skills/detent-pr-slicing/SKILL.md';
    const ownSkill = 'created while choosing a host\n';
    const status = await s.run([], s.repo, async () => {
      s.putRepo(path, ownSkill);
      return ['agy'];
    });
    expect(status).toBe(4);
    expect(s.tree()).toEqual([path]);
    expect(s.read(path)).toBe(ownSkill);
    expect(s.err()).toEqual([
      `install: conflict: ${path}: differs from what detent would write and has no manifest record`,
      'install: nothing written; restore this file by hand or move the change outside the markers, then run install again',
    ]);
  }, E2E_TIMEOUT);
  test('target aliases created during the host prompt are rejected before delivery', async () => {
    const s = setup();
    const status = await s.run([], s.repo, async () => {
      s.putRepo('AGENTS.md', '# shared\n');
      linkSync(join(s.repo, 'AGENTS.md'), join(s.repo, 'CLAUDE.md'));
      return null;
    });
    expect(status).toBe(2);
    expect(s.tree()).toEqual(['AGENTS.md', 'CLAUDE.md']);
    expect(s.read('AGENTS.md')).toBe('# shared\n');
    expect(s.read('CLAUDE.md')).toBe('# shared\n');
    expect(s.err()).toEqual(['install: CLAUDE.md and AGENTS.md are the same on disk (a link); install one target: --claude or --agents']);
  }, E2E_TIMEOUT);
});
