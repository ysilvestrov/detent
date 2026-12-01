import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkedNativePath } from '../mcp/git-metadata.js';
import { INSTALL_HOSTS, type InstallHost } from '../install/args.js';
import type { LocalProjectStateResult } from '../install/local-project-state.js';
import type { DoctorReport } from './doctor.js';
import type { PermissionRevokeResult } from './permissions.js';

export const DOCTOR_USAGE = `Usage: detent doctor [--hosts <codex-cli,codex-desktop,agy>] [--json]

Read-only local checkout readiness report.`;
export const PERMISSIONS_USAGE = `Usage: detent permissions revoke
       detent permissions --help

Disable local project admission and remove only verified owned local approval.`;

export type LocalStateCommandIo = Readonly<{
  cwd: string;
  out(line: string): void;
  err(line: string): void;
}>;
export interface LocalStateCommandDeps {
  locate(cwd: string): LocalProjectStateResult;
  doctor(state: Extract<LocalProjectStateResult, { status: 'found' }>, selectedHosts: readonly InstallHost[]): Promise<DoctorReport>;
  revoke(state: Extract<LocalProjectStateResult, { status: 'found' }>): Promise<PermissionRevokeResult>;
  findDeliveryRoot(cwd: string): string | null;
  inspectDelivery(root: string): Promise<{ filesInstalled: boolean; reasons: readonly string[] }>;
}
export type LocalStateDoctorReport = Omit<DoctorReport, 'runtimeVerified'> & { runtimeVerified: boolean | 'not-required' };

type DoctorOptions = { selectedHosts: InstallHost[]; json: boolean };
type ParseResult = { ok: true; options: DoctorOptions } | { ok: false; error: string; help?: true };

/** Finds a canonical checkout by its installed manifest without invoking Git. */
export function findInstalledDeliveryRoot(cwd: string): string | null {
  if (process.platform !== 'win32') return null;
  try {
    let current = checkedNativePath(cwd, 'current working directory');
    if (!lstatSync(current).isDirectory()) return null;
    for (let depth = 0; depth < 128; depth++) {
      const stateDir = join(current, '.detent');
      const manifest = join(stateDir, 'manifest.json');
      try {
        const directoryStat = lstatSync(stateDir);
        const manifestStat = lstatSync(manifest, { bigint: true });
        if (directoryStat.isDirectory() && !directoryStat.isSymbolicLink() && realpathSync.native(stateDir) === stateDir
          && manifestStat.isFile() && manifestStat.nlink === 1n && realpathSync.native(manifest) === manifest) {
          return current;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      }
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  } catch { return null; }
  return null;
}

function parseDoctorArgs(argv: readonly string[]): ParseResult {
  if (argv.length === 1 && argv[0] === '--help') return { ok: false, error: DOCTOR_USAGE, help: true };
  let json = false;
  let hosts: InstallHost[] = [];
  let hostsSeen = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--json') {
      if (json) return { ok: false, error: '--json may be specified once' };
      json = true;
    } else if (arg === '--hosts') {
      if (hostsSeen) return { ok: false, error: '--hosts may be specified once' };
      hostsSeen = true;
      const value = argv[index + 1];
      if (value === undefined || value === '' || value.startsWith('--')) return { ok: false, error: '--hosts needs a value' };
      const requested = value.split(',');
      if (requested.some(host => !INSTALL_HOSTS.includes(host as InstallHost))) {
        return { ok: false, error: `unknown --hosts value "${value}" (expected ${INSTALL_HOSTS.join(',')})` };
      }
      if (new Set(requested).size !== requested.length) return { ok: false, error: '--hosts contains a duplicate host' };
      hosts = INSTALL_HOSTS.filter(host => requested.includes(host));
      index++;
    } else return { ok: false, error: `unknown argument "${arg}"` };
  }
  return { ok: true, options: { selectedHosts: hosts, json } };
}

function doctorFallback(reason: string, selectedHosts: readonly InstallHost[], filesInstalled = false,
  deliveryReasons: readonly string[] = []): DoctorReport {
  return {
    schemaVersion: 1,
    status: 'needs-action',
    filesInstalled,
    runtimeVerified: false,
    setupPolicy: null,
    localConfigurationVerified: false,
    configurationVerified: false,
    nativeProtectionVerified: false,
    permissionSetupComplete: false,
    selectedHosts: [...selectedHosts],
    liveReviewVerified: false,
    needsAction: [...deliveryReasons, reason],
  };
}

function deliveryOnlyReport(filesInstalled: boolean, selectedHosts: readonly InstallHost[], reasons: readonly string[],
  targets?: readonly ('claude' | 'agents')[]): LocalStateDoctorReport {
  const needsAction = [...reasons];
  if (filesInstalled && selectedHosts.length === 0 && targets?.includes('agents')) {
    needsAction.push('Agents delivery requires a selected host');
  }
  const claudeOnly = targets?.length === 1 && targets[0] === 'claude';
  if (filesInstalled && selectedHosts.length === 0 && !claudeOnly && !targets?.includes('agents')) {
    needsAction.push('installed target selection is unknown');
  }
  const runtimeVerified: boolean | 'not-required' = claudeOnly ? 'not-required' : false;
  return {
    schemaVersion: 1,
    status: filesInstalled && needsAction.length === 0 ? 'ready-local' : 'needs-action',
    filesInstalled,
    runtimeVerified,
    setupPolicy: null,
    localConfigurationVerified: false,
    configurationVerified: false,
    nativeProtectionVerified: false,
    permissionSetupComplete: false,
    selectedHosts: [...selectedHosts],
    liveReviewVerified: false,
    needsAction,
  };
}

function printDoctor(report: LocalStateDoctorReport, io: LocalStateCommandIo): number {
  if (report.status === 'ready-local') {
    io.out('Detent doctor: ready-local');
  } else {
    io.out('Detent doctor: needs-action');
  }
  io.out(`Files installed: ${report.filesInstalled ? 'yes' : 'no'}`);
  io.out(`Runtime verified: ${report.runtimeVerified === 'not-required' ? 'not-required' : report.runtimeVerified ? 'yes' : 'no'}`);
  io.out(`Local configuration verified: ${report.localConfigurationVerified ? 'yes' : 'no'}`);
  io.out(`Selected hosts: ${report.selectedHosts.join(', ') || 'none'}`);
  if (report.needsAction.length > 0) {
    io.out('Needs action:');
    for (const reason of report.needsAction) io.out(`- ${reason}`);
  }
  return report.status === 'ready-local' ? 0 : 6;
}

export async function doctorCommand(argv: readonly string[], io: LocalStateCommandIo,
  deps: LocalStateCommandDeps): Promise<number> {
  const parsed = parseDoctorArgs(argv);
  if (!parsed.ok) {
    if (parsed.help) io.out(parsed.error);
    else io.err(`detent doctor: ${parsed.error}\n${DOCTOR_USAGE}`);
    return parsed.help ? 0 : 2;
  }
  const located = deps.locate(io.cwd);
  let report: LocalStateDoctorReport;
  if (located.status === 'not-found') {
    let delivery: { filesInstalled: boolean; reasons: readonly string[]; targets?: readonly ('claude' | 'agents')[] } =
      { filesInstalled: false, reasons: [] };
    const root = deps.findDeliveryRoot(io.cwd);
    if (root !== null) {
      try { delivery = await deps.inspectDelivery(root); }
      catch (error) { delivery = { filesInstalled: false, reasons: [error instanceof Error ? error.message : String(error)] }; }
    } else delivery = { filesInstalled: false, reasons: ['installed checkout marker was not found from the current directory'] };
    report = parsed.options.selectedHosts.length === 0
      ? deliveryOnlyReport(delivery.filesInstalled, [], delivery.reasons, delivery.targets)
      : doctorFallback(located.reason, parsed.options.selectedHosts, delivery.filesInstalled, delivery.reasons);
  }
  else if (located.status !== 'found') report = doctorFallback(located.reason, parsed.options.selectedHosts);
  else {
    try { report = await deps.doctor(located, parsed.options.selectedHosts); }
    catch (error) { report = doctorFallback(error instanceof Error ? error.message : String(error), parsed.options.selectedHosts); }
  }
  if (parsed.options.json) io.out(JSON.stringify(report));
  else return printDoctor(report, io);
  return report.status === 'ready-local' ? 0 : 6;
}

function printRevoke(result: PermissionRevokeResult, io: LocalStateCommandIo): number {
  if (result.status === 'not-registered') {
    io.out('Detent permissions revoke: no protected registration found.');
    return 0;
  }
  if (result.status === 'busy') {
    io.err('Detent permissions revoke: project writer is busy; no revocation was applied.');
    return 6;
  }
  io.out(`Detent permissions revoke: ${result.status} (revision ${result.revision}; revokedAt ${result.revokedAt ?? 'unknown'}).`);
  io.out('Admission is disabled. Already-started reviews may finish.');
  const pending = result.cleanup.filter(item => item.status === 'pending');
  if (pending.length === 0) io.out('Pending cleanup roots: none.');
  else {
    io.out('Pending cleanup roots:');
    for (const item of pending) io.out(`- ${item.root}: ${item.reason}`);
  }
  return result.status === 'revoked' ? 0 : 6;
}

export async function permissionsCommand(argv: readonly string[], io: LocalStateCommandIo,
  deps: LocalStateCommandDeps): Promise<number> {
  if (argv.length === 1 && argv[0] === '--help') {
    io.out(PERMISSIONS_USAGE);
    return 0;
  }
  if (argv.length === 2 && argv[0] === 'revoke' && argv[1] === '--help') {
    io.out(PERMISSIONS_USAGE);
    return 0;
  }
  if (argv.length !== 1 || argv[0] !== 'revoke') {
    io.err(`detent permissions: expected "revoke" or "--help"\n${PERMISSIONS_USAGE}`);
    return 2;
  }
  const located = deps.locate(io.cwd);
  if (located.status !== 'found') {
    io.err(`Detent permissions revoke: ${located.reason}`);
    return 6;
  }
  try { return printRevoke(await deps.revoke(located), io); }
  catch (error) {
    io.err(`Detent permissions revoke: ${error instanceof Error ? error.message : String(error)}`);
    io.out('Already-started reviews may finish.');
    return 6;
  }
}
