#!/usr/bin/env node
// The `detent` command: a router over its subcommands.
import { readFileSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { crossReview, USAGE as CROSS_REVIEW_USAGE } from './commands/cross-review.js';
import { inspectInstalledDelivery, install, USAGE as INSTALL_USAGE, type InstallConsentPresentation } from './commands/install.js';
import { doctorLocalPermissions, type DoctorStaticSupportInput } from './commands/doctor.js';
import { revokeLocalPermissions } from './commands/permissions.js';
import { doctorCommand, DOCTOR_USAGE, permissionsCommand, PERMISSIONS_USAGE } from './commands/local-state.js';
import { mcp, USAGE as MCP_USAGE } from './commands/mcp.js';
import { prReview, USAGE as PR_REVIEW_USAGE } from './commands/pr-review.js';
import { TIMEOUT_MS } from './review/cli-runner.js';
import { parseInstallArgs, type InstallHost } from './install/args.js';
import { locateLocalProjectState } from './install/local-project-state.js';
import { findInstalledDeliveryRoot } from './commands/local-state.js';
import { checkWindowsDoctorStaticSupport } from './install/windows-local-readiness.js';
import { prepareWindowsInstallFromHost } from './install/windows-install-preparer.js';

const USAGE = `Usage: npx -y @ysilvestrov/detent <command>

Commands:
  cross-review   review the branch or a spec by a reviewer of another model family
                 ${CROSS_REVIEW_USAGE.replace('Usage: ', '')}
  pr-review      review a pull request with an AI model (in GitHub Actions), or replay one locally
                 ${PR_REVIEW_USAGE.replace('Usage: ', '')}
  install        copy the skills and the constitution block into the project
                 ${INSTALL_USAGE.replace('Usage: ', '')}
  doctor         inspect local project readiness
                 ${DOCTOR_USAGE.replace('Usage: ', '')}
  permissions    manage local project permission
                 ${PERMISSIONS_USAGE.replace('Usage: ', '')}
  mcp            run the project-bound local MCP server
                 ${MCP_USAGE.replace('Usage: ', '')}

Options:
  --version      print the version of detent`;

const HELP_BY_COMMAND: Readonly<Record<string, string>> = {
  'cross-review': CROSS_REVIEW_USAGE,
  'pr-review': PR_REVIEW_USAGE,
  install: INSTALL_USAGE,
  doctor: DOCTOR_USAGE,
  permissions: PERMISSIONS_USAGE,
  mcp: MCP_USAGE,
};

const LOCAL_STATE_DEPS = {
  locate: locateLocalProjectState,
  doctor: (state: Extract<ReturnType<typeof locateLocalProjectState>, { status: 'found' }>, selectedHosts: readonly InstallHost[]) =>
    doctorLocalPermissions({ dataRoot: state.dataRoot, binding: state.binding, root: state.root, selectedHosts,
      checkDelivery: async (root: string) => inspectInstalledDelivery(root, homedir()),
      checkStaticSupport: async (input: DoctorStaticSupportInput) => checkWindowsDoctorStaticSupport({ ...input,
        checkoutRoots: [...new Set([state.root, ...state.record.worktrees.map(worktree => worktree.root)])],
      }, selectedHosts),
    }),
  revoke: (state: Extract<ReturnType<typeof locateLocalProjectState>, { status: 'found' }>) =>
    revokeLocalPermissions({ dataRoot: state.dataRoot, binding: state.binding }),
  findDeliveryRoot: findInstalledDeliveryRoot,
  inspectDelivery: async (root: string) => inspectInstalledDelivery(root, homedir()),
};

function version(): string {
  const pkg = fileURLToPath(new URL('../package.json', import.meta.url));
  return (JSON.parse(readFileSync(pkg, 'utf8')) as { version: string }).version;
}

async function chooseInstallHosts(): Promise<readonly InstallHost[] | null> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  try {
    process.stdout.write('Choose hosts (codex-cli,codex-desktop,agy); comma-separated, or Enter to skip. This does not grant permission.\n> ');
    const answer = await new Promise<string | null>((resolve) => {
      terminal.once('line', (line) => resolve(line));
      terminal.once('close', () => resolve(null));
    });
    if (answer === null) return null;
    if (answer.trim() === '') return [];
    const parsed = parseInstallArgs(['--hosts', answer.trim()]);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.opts.hosts ?? [];
  } finally {
    terminal.close();
  }
}

async function chooseInstallConsent(request: InstallConsentPresentation): Promise<boolean> {
  process.stdout.write(`\nExact local permission proposal sha256: ${request.sha256}\n`);
  for (const detail of request.details) process.stdout.write(`${detail}\n`);
  process.stdout.write('This grants only the displayed local-config-v1 checkout scope. Native profile and live client readiness remain unverified.\n');
  const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    const answer = await new Promise<string>(resolve => {
      terminal.once('close', () => resolve(''));
      terminal.question('Apply this exact proposal? Type yes to continue: ', resolve);
    });
    return answer.trim() === 'yes';
  } finally {
    terminal.close();
  }
}

function main(argv: readonly string[]): number | Promise<number> {
  const [command, ...rest] = argv;
  if (rest.length === 1 && rest[0] === '--help') {
    const usage = command === undefined ? undefined : HELP_BY_COMMAND[command];
    if (usage) {
      process.stdout.write(`${usage}\n`);
      return 0;
    }
  }
  if (command === 'cross-review') {
    return crossReview(rest, {
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: TIMEOUT_MS,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  }
  if (command === 'pr-review') {
    return prReview(rest, {
      cwd: process.cwd(),
      env: process.env,
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    });
  }
  if (command === 'install') {
    const installIo = {
      cwd: process.cwd(),
      env: process.env,
      home: homedir(),
      ...(process.stdin.isTTY && process.stdout.isTTY ? { chooseHosts: chooseInstallHosts } : {}),
      ...(process.stdin.isTTY && process.stdout.isTTY ? { chooseConsent: chooseInstallConsent } : {}),
      prepareLocalPermission: async (context: Parameters<NonNullable<import('./commands/install.js').InstallIo['prepareLocalPermission']>>[0]) => {
        if (!context.hosts.includes('codex-cli')) {
          throw new Error('only the reviewed Windows Codex CLI candidate is eligible for local permission setup');
        }
        return prepareWindowsInstallFromHost(context, {
          home: homedir(),
          packageRoot: fileURLToPath(new URL('../', import.meta.url)),
          knownTempRoots: [realpathSync.native(tmpdir())],
        });
      },
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
    } satisfies import('./commands/install.js').InstallIo;
    return install(rest, installIo);
  }
  if (command === 'doctor') {
    return doctorCommand(rest, { cwd: process.cwd(),
      out: line => process.stdout.write(`${line}\n`), err: line => process.stderr.write(`${line}\n`), }, LOCAL_STATE_DEPS);
  }
  if (command === 'permissions') {
    return permissionsCommand(rest, { cwd: process.cwd(),
      out: line => process.stdout.write(`${line}\n`), err: line => process.stderr.write(`${line}\n`), }, LOCAL_STATE_DEPS);
  }
  if (command === 'mcp') {
    return mcp(rest, {
      cwd: process.cwd(), input: process.stdin, output: process.stdout,
      err: (line) => process.stderr.write(`${line}\n`),
    });
  }
  if (command === '--version' && rest.length === 0) {
    process.stdout.write(`${version()}\n`);
    return 0;
  }
  if (command === '--help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (command === undefined) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  process.stderr.write(`detent: unknown command "${command}"\n${USAGE}\n`);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
