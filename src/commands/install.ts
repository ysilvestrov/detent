// `detent install` (spec, «Установка»). Reads the package's skills and constitution, the
// project and `home`, plans everything first (src/install/plan.ts), and writes only when the
// plan has no conflict: exit 4 means nothing at all was written. Nothing is ever deleted.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTALL_HOSTS, TARGETS, parseInstallArgs, type InstallHost, type InstallOptions, type Target } from '../install/args.js';
import { MANIFEST_PATH } from '../install/manifest.js';
import { DETENT_JSON_PATH, GITIGNORE_PATH, planInstall, plannedPaths, type Action } from '../install/plan.js';
import { detectSuperpowers, detentPluginEnabled, type SuperpowersFinding } from '../install/superpowers.js';

export const EXIT = { ok: 0, usage: 2, conflict: 4, incomplete: 6 } as const;

export const USAGE = 'Usage: npx -y @ysilvestrov/detent install [--claude] [--agents] [--dry-run] [--superpowers yes|no] [--hosts codex-cli,codex-desktop,agy] [--permissions ask|apply|skip] [--proposal <path> --expect-hash <64 lowercase hex>]';

type Env = Readonly<Record<string, string | undefined>>;

export interface InstallIo {
  cwd: string;
  env: Env;
  home: string; // the user's home: `~/.claude/settings.json`, `~/.codex/plugins/cache/`
  out: (line: string) => void; // the plan and the findings
  err: (line: string) => void; // conflicts, warnings and errors
  chooseHosts?: () => Promise<readonly InstallHost[] | null>;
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

// A project path (`/`-separated) on disk.
const onDisk = (root: string, path: string) => join(root, ...path.split('/'));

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

  const existing: Record<string, string> = {};
  for (const path of plannedPaths({ targets: opts.targets, skillKeys: Object.keys(skills) })) {
    const text = readOrNull(onDisk(root, path));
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
    manifest: readOrNull(onDisk(root, MANIFEST_PATH)),
    superpowers,
    gitignore: readOrNull(onDisk(root, GITIGNORE_PATH)),
    detentJson: readOrNull(onDisk(root, DETENT_JSON_PATH)),
    version,
  };
  if (opts.superpowers !== undefined) input.superpowersFlag = opts.superpowers;
  return { plan: planInstall(input), superpowers, pluginEnabled: detentPluginEnabled(projectClaudeSettings) };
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
    if (plan.ok) return { plan, superpowers };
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

  const { plan, superpowers } = delivery;
  const prefix = opts.dryRun ? 'dry-run: ' : '';
  const print = (line: string) => io.out(`${prefix}${line}`);
  for (const a of plan.actions) print(`${a.kind.padEnd(9)} ${a.path}`);
  for (const target of TARGETS.filter((t) => opts.targets.includes(t))) {
    const override = opts.superpowers === undefined ? '' : `, overridden by --superpowers ${opts.superpowers}`;
    const line = plan.devCycleLine[target] === true ? 'yes' : 'no';
    print(`${target}: ${describeFinding(superpowers[target])}${override}; detent-dev-cycle line in ${BLOCK_FILE[target]}: ${line}`);
  }
  for (const note of plan.notes) print(`note: ${note}`);
  if (opts.dryRun) {
    print('nothing written');
    return EXIT.ok;
  }

  const codexRequested = hosts.some((host) => host === 'codex-cli' || host === 'codex-desktop');
  if (codexRequested && opts.permissions !== 'skip') {
    // Discover the repository from this checkout, ignoring inherited repository and index overrides.
    const overrides = /^GIT_(DIR|COMMON_DIR|WORK_TREE|IMPLICIT_WORK_TREE|INDEX_FILE)$/i;
    const env = Object.fromEntries(Object.entries(io.env).filter(([key]) => !overrides.test(key)));
    const unverifiable = 'cannot verify whether .codex/config.toml is tracked in this checkout; nothing written';
    let checkout: string;
    try {
      checkout = gitToplevel(root, env);
    } catch {
      return fail(EXIT.conflict, unverifiable);
    }
    if (checkout !== root) return fail(EXIT.conflict, unverifiable);
    const tracked = spawnSync('git', ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', '.codex/config.toml'], {
      cwd: root, env, encoding: 'utf8', windowsHide: true,
    });
    if (tracked.error || (tracked.status !== 0 && tracked.status !== 1)) {
      return fail(EXIT.conflict, unverifiable);
    }
    if (tracked.status === 0) return fail(EXIT.conflict, '.codex/config.toml is tracked; nothing written');
  }
  // The later transaction must validate and apply the entire reviewed proposal. Ordinary
  // delivery cannot apply any part of it, or receive its privileged write scope.
  if (opts.permissions === 'apply') return fail(EXIT.incomplete, 'permission proposal apply is unavailable; nothing written');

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
  if (hosts.includes('agy')) io.out('agy: use npx -y @ysilvestrov/detent cross-review --author <id>; manual host setup');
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
