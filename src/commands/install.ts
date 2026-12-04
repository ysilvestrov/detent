// `detent install` (spec, «Установка»). Reads the package's skills and constitution, the
// project and `home`, plans everything first (src/install/plan.ts), and writes only when the
// plan has no conflict: exit 4 means nothing at all was written. Nothing is ever deleted.
import { spawnSync } from 'node:child_process';
import { constants, closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { INSTALL_HOSTS, TARGETS, parseInstallArgs, type InstallHost, type InstallOptions, type Target } from '../install/args.js';
import { MANIFEST_PATH, parseManifest } from '../install/manifest.js';
import { DETENT_JSON_PATH, GITIGNORE_PATH, planInstall, plannedPaths, type Action } from '../install/plan.js';
import { detectSuperpowers, detentPluginEnabled, type SuperpowersFinding } from '../install/superpowers.js';
import { runLocalPermissionTransaction, type LocalPermissionRecoveryResult, type LocalPermissionTransactionDeps, type LocalPermissionTransactionInput, type PermissionConsentRequest } from '../install/local-permissions.js';
import { buildPermissionProposal, matchesPermissionProposal, permissionProposalGenerationHint } from '../install/permission-proposal.js';
import { planConfigIgnore } from '../install/codex-config.js';
import { sha256 } from '../runtime/contract.js';
import { PermissionPlanningConflict } from '../install/local-permission-assembly.js';

export const EXIT = { ok: 0, usage: 2, conflict: 4, incomplete: 6 } as const;

export const USAGE = 'Usage: npx -y @ysilvestrov/detent install [--claude] [--agents] [--dry-run] [--superpowers yes|no] [--hosts codex-cli,codex-desktop,agy] [--permissions ask|apply|skip] [--proposal <path> --expect-hash <64 lowercase hex>]';
const AGY_MANUAL = 'agy: manual host setup. Use npx -y @ysilvestrov/detent cross-review --author <id>. Use --author agy on Gemini or --author claude on Claude. Handle any host approval manually for that exact invocation.';

type Env = Readonly<Record<string, string | undefined>>;

export interface InstallIo {
  cwd: string;
  env: Env;
  home: string; // the user's home: `~/.claude/settings.json`, `~/.codex/plugins/cache/`
  out: (line: string) => void; // the plan and the findings
  err: (line: string) => void; // conflicts, warnings and errors
  chooseHosts?: () => Promise<readonly InstallHost[] | null>;
  /** Internal validated installer assembly hook. Production discovery remains fail closed until available. */
  prepareLocalPermission?: (context: InstallPermissionContext) => Promise<InstallPermissionPreparation>;
  chooseConsent?: (request: InstallConsentPresentation) => Promise<boolean>;
}

export type InstallPermissionPreparation =
  | { input: LocalPermissionTransactionInput; deps: Omit<LocalPermissionTransactionDeps, 'authorize'>; decision?: 'fresh' | 'reuse' }
  | { decision: 'recover'; run: () => Promise<LocalPermissionRecoveryResult> };

export type InstallPermissionContext = Readonly<{
  root: string; opts: InstallOptions; hosts: readonly InstallHost[];
  plan: Extract<ReturnType<typeof planInstall>, { ok: true }>;
  before: Readonly<Record<string, Buffer | null>>;
  applyProposal?: Readonly<{ bytes: Buffer; sha256: string; generationHint: string }>;
  generationHint?: string;
}>;
export type InstallConsentPresentation = Readonly<PermissionConsentRequest & {
  details: readonly string[];
}>;

function validateDeliveryBaselines(context: InstallPermissionContext, input: LocalPermissionTransactionInput): void {
  if (input.proposal.root !== realpathSync.native(context.root)) throw new Error('permission proposal checkout root differs from the selected checkout');
  const edits = new Map(input.proposal.edits.map(edit => [edit.path, edit]));
  const observed = new Map(input.proposal.observed.map(entry => [entry.path, entry.sha256]));
  if (observed.size !== contextKeys(context).length
    || contextKeys(context).some(path => !observed.has(path)
      || observed.get(path) !== (context.before[path] === null ? null : sha256(context.before[path] as Buffer)))) {
    throw new Error('permission proposal does not contain every exact observed checkout baseline');
  }
  for (const edit of input.proposal.edits) {
    const before = context.before[edit.path];
    if (before === undefined || edit.beforeHash !== (before === null ? null : sha256(before))) {
      throw new Error(`permission edit does not match exact captured before bytes: ${edit.path}`);
    }
  }
  const ignore = context.plan.actions.find(action => action.path === GITIGNORE_PATH);
  const ignoreBaseline = context.before[GITIGNORE_PATH] ?? null;
  const ignoreInput = ignore?.kind === 'create' || ignore?.kind === 'update'
    ? Buffer.from(ignore.content, 'utf8') : ignoreBaseline;
  const ignorePlan = planConfigIgnore(ignoreInput);
  if (!('after' in ignorePlan)) throw new Error(`Codex ignore planning failed: ${ignorePlan.reason}`);
  const ignoreEdit = edits.get(GITIGNORE_PATH);
  const expectedIgnore = ignorePlan.after;
  const ignoreChanged = expectedIgnore === null ? ignoreBaseline !== null : ignoreBaseline === null || !expectedIgnore.equals(ignoreBaseline);
  if (ignoreChanged && (expectedIgnore === null || !ignoreEdit || ignoreEdit.beforeHash !== (ignoreBaseline === null ? null : sha256(ignoreBaseline))
    || ignoreEdit.after === null || !ignoreEdit.after.equals(expectedIgnore))) {
    throw new Error('permission proposal does not match the composed Detent and Codex ignore bytes');
  }
  if (!ignoreChanged && ignoreEdit !== undefined) throw new Error('permission proposal includes an unnecessary ignore edit');
  for (const action of context.plan.actions) {
    if (action.kind !== 'create' && action.kind !== 'update') continue;
    if (action.path === GITIGNORE_PATH) continue;
    const edit = edits.get(action.path);
    const before = context.before[action.path] ?? null;
    if (!edit || edit.beforeHash !== (before === null ? null : sha256(before))
      || edit.after === null || !edit.after.equals(Buffer.from(action.content, 'utf8'))) {
      throw new Error(`permission proposal does not match planned delivery bytes: ${action.path}`);
    }
  }
}

function contextKeys(context: InstallPermissionContext): string[] { return Object.keys(context.before).sort(); }

function displayText(bytes: Buffer | null | undefined): string {
  if (bytes === null || bytes === undefined) return '(absent)';
  return bytes.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\\r').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function displayEdit(edit: LocalPermissionTransactionInput['proposal']['edits'][number], beforeImages: Readonly<Record<string, Buffer | null>>): string {
  const before = beforeImages[edit.path] ?? null;
  const beforeLines = before === null ? [] : before.toString('utf8').replace(/\r\n/g, '\n').split(/(?<=\n)/u);
  const afterLines = edit.after === null ? [] : edit.after.toString('utf8').replace(/\r\n/g, '\n').split(/(?<=\n)/u);
  let prefix = 0;
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < beforeLines.length - prefix && suffix < afterLines.length - prefix
    && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]) suffix++;
  const oldChanged = beforeLines.slice(prefix, beforeLines.length - suffix);
  const newChanged = afterLines.slice(prefix, afterLines.length - suffix);
  const oldHash = edit.beforeHash ?? 'absent';
  const newHash = edit.after === null ? 'absent' : sha256(edit.after);
  return [
    `edit ${edit.path}: before sha256 ${oldHash}; after sha256 ${newHash}`,
    ...oldChanged.map(line => `-${displayText(Buffer.from(line)).replace(/\n$/, '')}`),
    ...newChanged.map(line => `+${displayText(Buffer.from(line)).replace(/\n$/, '')}`),
  ].join('\n');
}

function readApplyProposal(path: string, cwd: string, expectedHash: string): { bytes: Buffer; sha256: string; generationHint: string } {
  const file = resolve(cwd, path);
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw new Error('proposal must be a regular, unlinked file');
  if (before.size > 1024n * 1024n) throw new Error('proposal exceeds the 1 MiB limit');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino
      || opened.size !== before.size || opened.size > 1024n * 1024n) throw new Error('proposal changed while being opened');
    bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) throw new Error('proposal ended while being read');
      offset += read;
    }
    const after = fstatSync(fd, { bigint: true });
    const pathAfter = lstatSync(file, { bigint: true });
    if (opened.dev !== after.dev || opened.ino !== after.ino || opened.size !== after.size || opened.mtimeNs !== after.mtimeNs
      || pathAfter.isSymbolicLink() || opened.dev !== pathAfter.dev || opened.ino !== pathAfter.ino) {
      throw new Error('proposal changed while being read');
    }
  } finally { closeSync(fd); }
  const generationHint = permissionProposalGenerationHint(bytes, expectedHash);
  if (generationHint === null) throw new Error('proposal hash or generation hint is invalid');
  return { bytes, sha256: expectedHash, generationHint };
}

function saveDeferredProposal(checkout: string, bytes: Buffer): string {
  const tempBase = realpathSync.native(tmpdir());
  const isInside = (parent: string, candidate: string) => {
    const child = relative(parent, candidate);
    return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`));
  };
  if (isInside(checkout, tempBase)) throw new Error('operating-system temporary directory is inside the project checkout');
  const directory = mkdtempSync(join(tempBase, 'detent-proposal-'));
  const dirStat = lstatSync(directory, { bigint: true });
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || realpathSync.native(directory) !== directory
    || (process.platform !== 'win32' && (dirStat.mode & 0o077n) !== 0n) || isInside(checkout, directory)) {
    throw new Error('proposal directory is not private, canonical, and outside the project checkout');
  }
  const file = join(directory, 'proposal.json');
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || (process.platform !== 'win32' && (stat.mode & 0o077n) !== 0n)) {
      throw new Error('proposal file permissions or identity are unsafe');
    }
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    const after = lstatSync(file, { bigint: true });
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.isSymbolicLink() || realpathSync.native(file) !== file) {
      throw new Error('proposal file identity changed while writing');
    }
    return file;
  } finally { closeSync(fd); }
}

function shellQuote(value: string): string {
  return process.platform === 'win32'
    ? `'${value.replace(/'/g, "''")}'`
    : `'${value.replace(/'/g, `'\\''`)}'`;
}

function applyCommand(path: string, hash: string, opts: InstallOptions, hosts: readonly InstallHost[]): string {
  const args = ['install'];
  for (const target of opts.targets) args.push(`--${target}`);
  if (opts.superpowers !== undefined) args.push('--superpowers', opts.superpowers);
  args.push('--hosts', hosts.join(','), '--permissions', 'apply', '--proposal', path, '--expect-hash', hash);
  return `detent ${args[0]} ${args.slice(1).map(shellQuote).join(' ')}`;
}

function consentDetails(input: LocalPermissionTransactionInput, beforeImages: Readonly<Record<string, Buffer | null>>): string[] {
  const { capability, scope, generationPlan, options } = input.proposal;
  return [
    `scope: ${scope.consumerScope}; checkout: ${input.proposal.root}; repository binding: ${input.proposal.binding.gitCommonDir}; policy: ${scope.setupPolicy}; Node: ${scope.nodeExecutable}`,
    'linked worktrees use this repository binding and scope; a different repository binding needs its own fresh proposal and consent',
    `reviewers: ${capability.reviewers.map(r => `${r.provider}:${r.id} (${r.model})`).join(', ')}`,
    `selection: targets=${options.targets.join(',')}; hosts=${options.hosts.join(',')}; Superpowers=${options.superpowers ?? 'detected'}`,
    `runtime: ${capability.version} ${capability.digest}; generation ${generationPlan.kind} ${generationPlan.generation}`,
    'checks: static support, local Git/index/ignore/path/runtime/config checks; no model review is run',
    'profile assumption: standard Codex profile at :workspace; profile evidence is not read, managed policy/project trust/shadowing/live client readiness are unverified, and known deny is respected',
    'provider use: a later cross_review can send the committed spec or diff to the listed provider and may consume that provider account quota, including Anthropic quota',
    'recovery: a concurrent checkout edit makes the proposal stale; a late failure can leave pending state and config may already have changed, requiring explicit recovery',
    ...input.proposal.edits.map(edit => displayEdit(edit, beforeImages)),
  ];
}

const BLOCK_FILE: Readonly<Record<Target, string>> = { claude: 'CLAUDE.md', agents: 'AGENTS.md' };

// The package root: `src/commands/` in tests, `dist/commands/` when installed.
const packagePath = (...parts: string[]) => join(fileURLToPath(new URL('../../', import.meta.url)), ...parts);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function gitToplevel(cwd: string, env: Env): string {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, env: { ...env }, encoding: 'utf8', windowsHide: true });
  if (r.error) throw new Error(`git rev-parse --show-toplevel failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`not inside a git repository (git rev-parse --show-toplevel: ${(r.stderr ?? '').trim()})`);
  return r.stdout.trim();
}

// Every file under `dir`, as `/`-separated paths relative to it, sorted.
function filesUnder(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

// Names of the directories directly under `dir`; none when it does not exist. A link to a
// directory counts: a skill or a plugin is often linked in rather than copied.
function dirNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const isDir = (name: string) => {
    try {
      return statSync(join(dir, name)).isDirectory();
    } catch {
      return false; // a dangling link
    }
  };
  return readdirSync(dir).filter(isDir).sort();
}

// Two target paths that are one file or directory on disk (a symlink, a junction, a hard link)
// would get two different texts written through each other, and the manifest would record a
// state that is not on disk. A dangling link would be written through too.
function aliasError(root: string, a: string, b: string): string | null {
  const id = (path: string): string | null => {
    const file = onDisk(root, path);
    let link: boolean;
    try {
      link = lstatSync(file).isSymbolicLink();
    } catch {
      return null; // absent
    }
    try {
      const s = statSync(file, { bigint: true });
      return `${s.dev}:${s.ino}`;
    } catch {
      if (link) throw new Error(`${path} is a link to a missing file or directory; remove the link or create its target`);
      return null;
    }
  };
  const ia = id(a);
  return ia !== null && ia === id(b)
    ? `${a} and ${b} are the same on disk (a link); install one target: --claude or --agents`
    : null;
}

const readOrNull = (path: string): string | null => (existsSync(path) ? readFileSync(path, 'utf8') : null);

const readBytesOrNull = (path: string): Buffer | null => (existsSync(path) ? readFileSync(path) : null);

// A project path (`/`-separated) on disk.
const onDisk = (root: string, path: string) => join(root, ...path.split('/'));

function readPermissionConfig(root: string): Buffer | null {
  const directory = join(root, '.codex');
  const aliases = (parent: string, expected: string) => {
    // On Linux the native lookup and canonical-path checks below distinguish case variants.
    if (process.platform === 'linux') return;
    let names: string[];
    try { names = readdirSync(parent); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    const matches = names.filter(name => name.toLocaleLowerCase('en-US') === expected.toLocaleLowerCase('en-US'));
    if (matches.some(name => name !== expected) || matches.length > 1) throw new Error(`ambiguous config path component: ${expected}`);
  };
  aliases(root, '.codex');
  let directoryStat;
  try { directoryStat = lstatSync(directory, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || realpathSync.native(directory) !== directory) {
    throw new Error('.codex must be a canonical real directory');
  }
  aliases(directory, 'config.toml');
  const file = join(directory, 'config.toml');
  let before;
  try { before = lstatSync(file, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || realpathSync.native(file) !== file) {
    throw new Error('.codex/config.toml must be a canonical, single-link regular file');
  }
  const bytes = readFileSync(file);
  const after = lstatSync(file, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
    throw new Error('.codex/config.toml changed while being read');
  }
  return bytes;
}

const CODEX_CONFIG_PATH = '.codex/config.toml';

function pathIdentity(path: string): string | null {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) {
    // A dangling link is not evidence that two path spellings are distinct.
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return null;
    throw new Error('config path has an unresolved target');
  }
  if (stat.dev < 0n || stat.ino <= 0n) throw new Error('config path identity is unavailable');
  return String(stat.dev) + ':' + String(stat.ino);
}

function trackedCodexConfig(root: string, inheritedEnv: Env): boolean {
  // Discover the real checkout and index, ignoring inherited repository, index and pathspec overrides.
  const overrides = /^GIT_(DIR|COMMON_DIR|WORK_TREE|IMPLICIT_WORK_TREE|INDEX_FILE|LITERAL_PATHSPECS|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS)$/i;
  const env = Object.fromEntries(Object.entries(inheritedEnv).filter(([key]) => !overrides.test(key)));
  if (gitToplevel(root, env) !== root) throw new Error('different checkout');
  const listed = spawnSync('git', ['ls-files', '--cached', '-z', '--', ':(icase,literal)' + CODEX_CONFIG_PATH], {
    cwd: root, env, encoding: 'utf8', windowsHide: true,
  });
  if (listed.error || listed.status !== 0 || (listed.stdout !== '' && !listed.stdout.endsWith('\0'))) {
    throw new Error('cannot read index entries');
  }
  const candidates = new Set(listed.stdout.split('\0').filter(Boolean).map((path) => path.split('/').slice(0, 2).join('/')));
  if (candidates.has(CODEX_CONFIG_PATH)) return true;
  if (candidates.size === 0) return false;

  const destination = onDisk(root, CODEX_CONFIG_PATH);
  const destinationIdentity = pathIdentity(destination);
  for (const name of candidates) {
    const candidate = onDisk(root, name);
    const candidateIdentity = pathIdentity(candidate);
    if (destinationIdentity !== null && destinationIdentity === candidateIdentity) return true;
    if (destinationIdentity !== null || candidateIdentity !== null) continue;

    // With neither leaf present, distinct parent lookups can still disprove an alias.
    // If the parents are the same object or both absent, their future leaf identity is unknown.
    if (pathIdentity(dirname(destination)) === pathIdentity(dirname(candidate))) {
      throw new Error('case-variant config identity is ambiguous');
    }
  }
  return false;
}

function describeFinding(finding: SuperpowersFinding): string {
  const where = finding.where.length > 0 ? ` (${finding.where.join('; ')})` : '';
  return `Superpowers ${finding.found ? 'found' : 'not found'}${where}`;
}

function prepareDelivery(root: string, home: string, opts: InstallOptions) {
  if (opts.targets.length === TARGETS.length) {
    const alias = aliasError(root, 'CLAUDE.md', 'AGENTS.md') ?? aliasError(root, '.claude/skills', '.agents/skills');
    if (alias !== null) throw new Error(alias);
  }

  // Everything is read before anything is planned, let alone written.
  const version = (JSON.parse(readFileSync(packagePath('package.json'), 'utf8')) as { version: string }).version;
  const skillsDir = packagePath('skills');
  const skills: Record<string, string> = {};
  for (const key of filesUnder(skillsDir)) skills[key] = readFileSync(join(skillsDir, ...key.split('/')), 'utf8');
  const constitution = readFileSync(packagePath('constitution', 'constitution.md'), 'utf8');

  const projectPaths = plannedPaths({ targets: opts.targets, skillKeys: Object.keys(skills) });
  const before: Record<string, Buffer | null> = {};
  const textBefore = (path: string): string | null => {
    if (!(path in before)) before[path] = readBytesOrNull(onDisk(root, path));
    return before[path]?.toString('utf8') ?? null;
  };
  const existing: Record<string, string> = {};
  for (const path of projectPaths) {
    const text = textBefore(path);
    if (text !== null) existing[path] = text;
  }
  const projectClaudeSettings = readOrNull(onDisk(root, '.claude/settings.json'));
  const codexCache = join(home, '.codex', 'plugins', 'cache');
  const superpowers = detectSuperpowers({
    projectClaudeSettings,
    userClaudeSettings: readOrNull(join(home, '.claude', 'settings.json')),
    codexCacheDirs: dirNames(codexCache).flatMap((m) => dirNames(join(codexCache, m)).map((p) => `${m}/${p}`)),
    agentsSkillNames: dirNames(onDisk(root, '.agents/skills')),
  });

  const input: Parameters<typeof planInstall>[0] = {
    targets: opts.targets,
    sources: { skills, constitution },
    existing,
    manifest: textBefore(MANIFEST_PATH),
    superpowers,
    gitignore: textBefore(GITIGNORE_PATH),
    detentJson: textBefore(DETENT_JSON_PATH),
    version,
  };
  if (opts.superpowers !== undefined) input.superpowersFlag = opts.superpowers;
  return { plan: planInstall(input), superpowers, pluginEnabled: detentPluginEnabled(projectClaudeSettings), before };
}

export type InstalledDeliveryInspection = Readonly<{ filesInstalled: boolean; reasons: readonly string[]; targets?: readonly Target[] }>;

/** Read-only checkout observation for the trusted Windows permission preparer. */
export function observeInstallCheckout(root: string, home: string, opts: Pick<InstallOptions, 'targets' | 'superpowers'>) {
  const observed = prepareDelivery(root, home, { ...opts, dryRun: true, permissions: 'skip' });
  observed.before[CODEX_CONFIG_PATH] = readPermissionConfig(root);
  // The trusted Windows preparer checks tracking with its verified, pinned Git.
  return { ...observed, tracked: false };
}

/** Read-only package-plan check for doctor. It runs no Git command, model, or write. */
export function inspectInstalledDelivery(root: string, home: string, requestedTargets?: readonly Target[]): InstalledDeliveryInspection {
  let targets = requestedTargets;
  if (targets === undefined) {
    let text: string | null;
    try { text = readOrNull(onDisk(root, MANIFEST_PATH)); }
    catch (error) { return { filesInstalled: false, reasons: [`cannot read ${MANIFEST_PATH}: ${messageOf(error)}`] }; }
    if (text === null) return { filesInstalled: false, reasons: [`${MANIFEST_PATH} is missing; installed target selection is unknown`] };
    const parsed = parseManifest(text);
    if (!parsed.ok) return { filesInstalled: false, reasons: [parsed.error] };
    const files = Object.keys(parsed.manifest.files);
    const blocks = Object.keys(parsed.manifest.blocks);
    const inferred: Target[] = [];
    if (files.some(path => path.startsWith('.agents/skills/')) || blocks.includes('AGENTS.md')) inferred.push('agents');
    if (files.some(path => path.startsWith('.claude/skills/')) || blocks.includes('CLAUDE.md')) inferred.push('claude');
    if (inferred.length === 0) return { filesInstalled: false, reasons: [`${MANIFEST_PATH} does not identify an installed Claude or Agents target`] };
    targets = inferred;
  }
  if (targets.length === 0 || targets.some(target => !TARGETS.includes(target))) {
    return { filesInstalled: false, reasons: ['installed target selection is empty or invalid'] };
  }
  const selectedTargets = TARGETS.filter(target => targets?.includes(target));
  try {
    const result = prepareDelivery(root, home, { targets: selectedTargets, dryRun: true, permissions: 'skip' });
    if (!result.plan.ok) {
      if ('error' in result.plan) return { filesInstalled: false, reasons: [result.plan.error], targets: selectedTargets };
      return { filesInstalled: false, reasons: result.plan.conflicts.map(conflict => `${conflict.path}: ${conflict.reason}`), targets: selectedTargets };
    }
    const pending = result.plan.actions.filter(action => action.kind !== 'unchanged')
      .map(action => `${action.kind} ${action.path}`);
    return pending.length === 0
      ? { filesInstalled: true, reasons: [], targets: selectedTargets }
      : { filesInstalled: false, reasons: pending, targets: selectedTargets };
  } catch (error) {
    return { filesInstalled: false, reasons: [messageOf(error)], targets: selectedTargets };
  }
}

export async function install(argv: readonly string[], io: InstallIo): Promise<number> {
  const fail = (code: number, message: string): number => {
    io.err(`install: ${message}`);
    return code;
  };

  if (argv.length === 1 && argv[0] === '--help') {
    io.out(USAGE);
    return EXIT.ok;
  }
  const parsed = parseInstallArgs(argv);
  if (!parsed.ok) return fail(EXIT.usage, `${parsed.error}\n${USAGE}`);
  const opts = parsed.opts;

  let root: string;
  try {
    root = gitToplevel(io.cwd, io.env);
  } catch (error) {
    return fail(EXIT.usage, messageOf(error));
  }

  const preflight = (announceWarnings: boolean) => {
    let delivery: ReturnType<typeof prepareDelivery>;
    try {
      delivery = prepareDelivery(root, io.home, opts);
    } catch (error) {
      return fail(EXIT.usage, messageOf(error));
    }
    const { plan, superpowers, pluginEnabled } = delivery;
    // Copying the skills next to an enabled plugin gives each skill twice.
    if ((announceWarnings || !plan.ok) && pluginEnabled && opts.targets.includes('claude')) {
      io.err('install: warning: the detent plugin is enabled in .claude/settings.json; with the skills copied into .claude/skills/ as well, Claude sees each skill twice (detent:design-spec and detent-design-spec)');
    }
    if (plan.ok) return { plan, superpowers, before: delivery.before };
    if ('error' in plan) return fail(EXIT.usage, plan.error);
    for (const c of plan.conflicts) io.err(`install: conflict: ${c.path}: ${c.reason}`);
    return fail(EXIT.conflict, `nothing written; restore ${plan.conflicts.length === 1 ? 'this file' : 'these files'} by hand or move the change outside the markers, then run install again`);
  };

  const chooseHosts = !opts.dryRun && opts.hosts === undefined && opts.targets.includes('agents') && opts.permissions !== 'apply'
    ? io.chooseHosts : undefined;
  let delivery = preflight(chooseHosts === undefined);
  if (typeof delivery === 'number') return delivery;

  // A host choice describes the intended consumer, never consent to a native grant.
  let hosts: readonly InstallHost[] = opts.hosts ?? [];
  if (chooseHosts !== undefined) {
    try {
      const chosen = await chooseHosts.call(io);
      if (chosen?.some((host) => !INSTALL_HOSTS.includes(host))) return fail(EXIT.usage, 'unknown host selection; nothing written');
      hosts = INSTALL_HOSTS.filter((host) => chosen?.includes(host));
    } catch (error) {
      return fail(EXIT.usage, `host selection failed; nothing written: ${messageOf(error)}`);
    }
    // Files and links may have changed while the chooser was waiting.
    delivery = preflight(true);
    if (typeof delivery === 'number') return delivery;
  }

  let plan = delivery.plan;
  let superpowers = delivery.superpowers;
  const prefix = opts.dryRun ? 'dry-run: ' : '';
  const print = (line: string) => io.out(`${prefix}${line}`);
  for (const a of plan.actions) print(`${a.kind.padEnd(9)} ${a.path}`);
  for (const target of TARGETS.filter((t) => opts.targets.includes(t))) {
    const override = opts.superpowers === undefined ? '' : `, overridden by --superpowers ${opts.superpowers}`;
    const line = plan.devCycleLine[target] === true ? 'yes' : 'no';
    print(`${target}: ${describeFinding(superpowers[target])}${override}; detent-dev-cycle line in ${BLOCK_FILE[target]}: ${line}`);
  }
  for (const note of plan.notes) print(`note: ${note}`);
  const codexRequested = hosts.some((host) => host === 'codex-cli' || host === 'codex-desktop');
  if (codexRequested && opts.permissions !== 'skip') {
    try {
      if (trackedCodexConfig(root, io.env)) return fail(EXIT.conflict, '.codex/config.toml is tracked; nothing written');
    } catch {
      return fail(EXIT.conflict, 'cannot verify whether .codex/config.toml is tracked in this checkout; nothing written');
    }
  }
  if (!opts.dryRun && codexRequested && (opts.permissions === 'ask' || opts.permissions === 'apply')) {
    try { delivery.before[CODEX_CONFIG_PATH] = readPermissionConfig(root); }
    catch (error) { return fail(EXIT.conflict, `cannot safely read .codex/config.toml: ${messageOf(error)}; nothing written`); }
  }
  if (opts.dryRun) {
    print('nothing written');
    return EXIT.ok;
  }
  let permissionIssue: string | null = null;
  let deferredGenerationHint: string | null = null;
  let permissionAwaited = false;
  let permissionTransactionLaunched = false;
  let transactionConsentGranted = false;
  if (codexRequested && (opts.permissions === 'ask' || (opts.permissions === 'apply' && io.chooseConsent !== undefined))
    && io.prepareLocalPermission !== undefined) {
    try {
      permissionAwaited = true;
      const applyProposal = opts.permissions === 'apply'
        ? readApplyProposal(opts.proposal as string, io.cwd, opts.expectHash as string) : undefined;
      const sealedBefore = Object.freeze(Object.fromEntries(Object.entries(delivery.before)
        .map(([path, bytes]) => [path, bytes === null ? null : Buffer.from(bytes)])));
      const context: InstallPermissionContext = { root, opts, hosts, plan, before: Object.freeze(Object.fromEntries(
        Object.entries(sealedBefore).map(([path, bytes]) => [path, bytes === null ? null : Buffer.from(bytes)]))),
        ...(applyProposal === undefined ? {} : { applyProposal }) };
      const prepared = await io.prepareLocalPermission(context);
      if (prepared.decision === 'recover') {
        if (opts.permissions !== 'ask' || applyProposal !== undefined) {
          return fail(EXIT.conflict, 'pending permission recovery is available only in ordinary ask mode; nothing written');
        }
        const result = await prepared.run();
        if (result.status === 'active') {
          io.out(`${hosts.filter(host => host !== 'agy').join(',')}: local permission recovery completed; start a new client session in this checkout; native policy and live review remain unverified`);
          if (hosts.includes('agy')) io.out(AGY_MANUAL);
          return EXIT.ok;
        }
        const detail = 'reason' in result ? result.reason : result.status === 'busy' ? `lock busy: ${result.lock}` : 'recovery was incomplete';
        io.out(`${hosts.filter(host => host !== 'agy').join(',')}: permission recovery incomplete (${result.status}: ${detail}); runtime and live review unverified`);
        return EXIT.incomplete;
      }
      const standard = prepared as Exclude<InstallPermissionPreparation, { decision: 'recover' }>;
      validateDeliveryBaselines({ ...context, before: sealedBefore }, standard.input);
      const mode = standard.decision === 'reuse' ? 'reuse' : 'fresh';
      if (mode === 'reuse' && opts.permissions !== 'ask') throw new Error('reuse is available only for ordinary ask mode');
      if (applyProposal !== undefined) {
        if (standard.input.proposal.generationPlan.generation !== applyProposal.generationHint
          || !matchesPermissionProposal(applyProposal.bytes, applyProposal.sha256, buildPermissionProposal(standard.input.proposal))) {
          return fail(EXIT.conflict, 'saved permission proposal is stale; nothing written');
        }
      }
      if (mode === 'reuse' && standard.input.proposal.generationPlan.kind !== 'reuse') {
        throw new Error('reuse decision requires a current reuse generation plan');
      }
      if (mode === 'fresh' && io.chooseConsent === undefined) {
        permissionIssue = 'validated proposal available, but direct TTY consent is required; no permission granted';
        deferredGenerationHint = standard.input.proposal.generationPlan.generation;
      } else {
        permissionTransactionLaunched = true;
        const result = await runLocalPermissionTransaction(standard.input, {
          ...standard.deps,
          authorize: async request => {
            if (mode === 'reuse') return false;
            const approved = await io.chooseConsent!({ ...request, details: consentDetails(standard.input, sealedBefore) });
            transactionConsentGranted = approved === true;
            return approved;
          },
        }, mode);
        if (result.status === 'active') {
          io.out(`${hosts.filter(host => host !== 'agy').join(',')}: local permission configured; start a new client session in this checkout; native policy and live review remain unverified`);
          if (hosts.includes('agy')) io.out(AGY_MANUAL);
          return EXIT.ok;
        }
        if (result.status !== 'refused') {
          const detail = result.status === 'pending'
            ? `${result.reason}; config may have changed: ${result.configMayHaveChanged}`
            : result.status === 'stale' || result.status === 'needs-action'
              ? `${result.reason}; no checkout journal changes committed, though the protected generation may have been published`
              : `lock busy: ${result.lock}; no checkout journal changes committed, though the protected generation may have been published`;
          io.out(`${hosts.filter(host => host !== 'agy').join(',')}: permission setup incomplete (${result.status}: ${detail}); runtime and live review unverified`);
          if (result.status === 'stale' && opts.permissions === 'apply') return fail(EXIT.conflict, `${result.reason}; no checkout journal changes committed, though the protected generation may have been published`);
          return EXIT.incomplete;
        }
        permissionIssue = opts.permissions === 'apply' ? 'consent refused; nothing written' : 'consent declined; no permission granted';
      }
    } catch (error) {
      if (!permissionTransactionLaunched && error instanceof PermissionPlanningConflict) {
        return fail(EXIT.conflict, `${messageOf(error)}; nothing written`);
      }
      if (transactionConsentGranted || permissionTransactionLaunched) {
        return fail(EXIT.incomplete, `permission transaction failed after direct consent: ${messageOf(error)}; protected runtime or checkout state may have changed, inspect before retrying`);
      }
      if (opts.permissions === 'apply') return fail(EXIT.conflict, `permission proposal is stale or unavailable: ${messageOf(error)}; nothing written`);
      permissionIssue = messageOf(error);
    }
  }
  if (permissionAwaited && opts.permissions === 'ask' && permissionIssue !== null) {
    const originalConfig = delivery.before[CODEX_CONFIG_PATH] ?? null;
    const refreshed = preflight(true);
    if (typeof refreshed === 'number') return refreshed;
    delivery = refreshed;
    plan = delivery.plan;
    superpowers = delivery.superpowers;
    try {
      const currentConfig = readPermissionConfig(root);
      if (originalConfig === null ? currentConfig !== null : currentConfig === null || !originalConfig.equals(currentConfig)) {
        return fail(EXIT.conflict, '.codex/config.toml changed while awaiting permission; nothing written');
      }
      delivery.before[CODEX_CONFIG_PATH] = currentConfig;
    } catch (error) {
      return fail(EXIT.conflict, `cannot safely re-read .codex/config.toml: ${messageOf(error)}; nothing written`);
    }
  }
  if (codexRequested && opts.permissions === 'ask' && (io.prepareLocalPermission === undefined || io.chooseConsent === undefined)) {
    if (permissionIssue === null) {
      permissionIssue = io.prepareLocalPermission === undefined
        ? 'validated runtime and checkout proposal assembly unavailable; no permission granted'
        : 'validated proposal available, but direct TTY consent is required; no permission granted';
    }
  }
  if (opts.permissions === 'apply') return fail(EXIT.incomplete, 'permission proposal apply needs a supported assembly and direct TTY consent; nothing written');

  // In plan order, so the manifest goes last.
  const writes = plan.actions.filter((a): a is Extract<Action, { content: string }> => a.kind === 'create' || a.kind === 'update');
  for (const a of writes) {
    const file = onDisk(root, a.path);
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, a.content, 'utf8');
    } catch (error) {
      return fail(EXIT.usage, `writing ${a.path} failed: ${messageOf(error)}`);
    }
  }
  if (deferredGenerationHint !== null && io.prepareLocalPermission !== undefined) {
    try {
      const refreshed = preflight(true);
      if (typeof refreshed === 'number') return refreshed;
      delivery = refreshed;
      plan = delivery.plan;
      superpowers = delivery.superpowers;
      delivery.before[CODEX_CONFIG_PATH] = readPermissionConfig(root);
      const before = Object.freeze(Object.fromEntries(Object.entries(delivery.before)
        .map(([path, bytes]) => [path, bytes === null ? null : Buffer.from(bytes)])));
      const context: InstallPermissionContext = { root, opts, hosts, plan, before,
        generationHint: deferredGenerationHint };
      const prepared = await io.prepareLocalPermission(context);
      if (prepared.decision === 'recover') {
        throw new Error('pending permission recovery appeared while awaiting a deferred proposal; rerun install to resume it');
      }
      const standard = prepared as Exclude<InstallPermissionPreparation, { decision: 'recover' }>;
      validateDeliveryBaselines(context, standard.input);
      if (standard.decision === 'reuse') {
        if (standard.input.proposal.generationPlan.kind !== 'reuse') throw new Error('reuse decision requires a current reuse generation plan');
        const result = await runLocalPermissionTransaction(standard.input, {
          ...standard.deps, authorize: async () => false,
        }, 'reuse');
        if (result.status === 'active') {
          io.out(`${hosts.filter(host => host !== 'agy').join(',')}: local permission configured; start a new client session in this checkout; native policy and live review remain unverified`);
          if (hosts.includes('agy')) io.out(AGY_MANUAL);
          return EXIT.ok;
        }
        const detail = result.status === 'pending'
          ? `${result.reason}; config may have changed: ${result.configMayHaveChanged}`
          : result.status === 'stale' || result.status === 'needs-action'
            ? result.reason
            : result.status === 'busy' ? `lock busy: ${result.lock}` : 'reuse was refused';
        io.out(`${hosts.filter(host => host !== 'agy').join(',')}: permission setup incomplete (${result.status}: ${detail}); runtime and live review unverified`);
        return EXIT.incomplete;
      }
      const current = buildPermissionProposal(standard.input.proposal);
      if (current.steps.length !== standard.input.proposal.edits.length
        || standard.input.proposal.generationPlan.generation !== deferredGenerationHint) {
        throw new Error('post-delivery proposal does not match the fresh generation hint');
      }
      const proposalPath = saveDeferredProposal(root, current.bytes);
      io.out(`permission proposal saved: ${proposalPath}`);
      io.out(`proposal sha256: ${current.sha256}`);
      io.out(`apply this exact proposal in a TTY: ${applyCommand(proposalPath, current.sha256, opts, hosts)}`);
      if (hosts.includes('agy')) io.out(AGY_MANUAL);
      return EXIT.incomplete;
    } catch (error) {
      io.out(`${hosts.filter(host => host !== 'agy').join(',')}: files delivered; permission setup incomplete (could not save an exact post-delivery proposal: ${messageOf(error)}); no permission granted`);
      if (hosts.includes('agy')) io.out(AGY_MANUAL);
      return EXIT.incomplete;
    }
  }
  if (permissionIssue !== null) {
    io.out(`${hosts.filter(host => host !== 'agy').join(',')}: files delivered; permission setup incomplete (${permissionIssue}); no permission granted`);
    if (hosts.includes('agy')) io.out(AGY_MANUAL);
    return EXIT.incomplete;
  }
  if (hosts.includes('agy')) io.out(AGY_MANUAL);
  if (codexRequested) {
    io.out(`${hosts.filter((host) => host !== 'agy').join(',')}: files delivered; permission setup incomplete; runtime and live review unverified`);
    return EXIT.incomplete;
  }
  if (opts.targets.includes('agents') && hosts.length === 0) {
    io.out('agents: files delivered; no host selected; permission setup incomplete; runtime and live review unverified');
    return EXIT.incomplete;
  }
  return EXIT.ok;
}
