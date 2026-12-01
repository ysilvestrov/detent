import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { InstallHost } from './args.js';
import { checkWindowsWorkspaceSupport, type WindowsWorkspaceSupportInput, type WindowsWorkspaceSupportResult } from './windows-profile-support.js';
import { discoverWindowsRuntime, type WindowsRuntimeDiscoveryInput, type WindowsRuntimeDiscoveryResult } from './windows-runtime-discovery.js';
import type { DoctorStaticSupportInput } from '../commands/doctor.js';
import { projectIdFor } from '../runtime/project-record.js';

export type WindowsLocalReadinessInput = DoctorStaticSupportInput & Readonly<{
  selectedHosts: readonly InstallHost[];
  phase?: 'planned' | 'published';
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  execPath?: string;
  path?: string;
  checkoutRoots?: readonly string[];
  gitRoots?: readonly string[];
  tempRoots?: readonly string[];
}>;

export type WindowsLocalReadinessResult = Readonly<{
  supported: boolean;
  reason?: string;
  evidence?: 'windows-workspace-static-paths';
}>;

export type WindowsLocalReadinessDeps = Readonly<{
  discover(input: WindowsRuntimeDiscoveryInput): WindowsRuntimeDiscoveryResult;
  support(input: WindowsWorkspaceSupportInput): WindowsWorkspaceSupportResult;
  projectId(binding: WindowsLocalReadinessInput['binding']): string;
}>;

const productionDeps: WindowsLocalReadinessDeps = {
  discover: discoverWindowsRuntime,
  support: checkWindowsWorkspaceSupport,
  projectId: projectIdFor,
};

function reason(error: unknown): string { return error instanceof Error ? error.message : String(error); }

/**
 * Read-only Windows candidate check shared by doctor and the future install
 * permission assembly. A candidate is static compatibility evidence only; it
 * does not write profiles, grant permission, or establish native/live proof.
 */
export function checkWindowsLocalReadiness(input: WindowsLocalReadinessInput,
  deps: WindowsLocalReadinessDeps = productionDeps): WindowsLocalReadinessResult {
  try {
    if (input.selectedHosts.length > 0 && !input.selectedHosts.includes('codex-cli')) {
      return { supported: false, reason: 'the reviewed Windows candidate supports codex-cli only' };
    }
    const env = input.env ?? process.env;
    const localAppDataRoot = env.LOCALAPPDATA;
    if (!localAppDataRoot) return { supported: false, reason: 'LOCALAPPDATA is unavailable' };
    const checkoutRoots = input.checkoutRoots ?? [input.root];
    const gitRoots = input.gitRoots ?? [input.binding.gitCommonDir];
    const tempRoots = input.tempRoots ?? [tmpdir()];
    const discovery = deps.discover({ platform: input.platform, env, execPath: input.execPath, path: input.path,
      checkoutRoots, gitRoots, tempRoots });
    if (discovery.kind !== 'candidate') return { supported: false, reason: discovery.reason };
    const runtime = discovery.paths;
    if (runtime.dataRoot !== input.dataRoot) {
      return { supported: false, reason: `protected data root differs from LOCALAPPDATA candidate: expected ${runtime.dataRoot}` };
    }
    if (input.scope.nodeExecutable !== input.pin.node || input.pin.node !== runtime.nodeExecutable) {
      return { supported: false, reason: 'pinned receipt Node executable differs from the discovered reviewed Node executable' };
    }
    if (input.binding.gitExecutable !== runtime.gitExecutable) {
      return { supported: false, reason: 'project binding Git executable differs from the discovered reviewed Git executable' };
    }
    const reviewer = input.capability.reviewers.find(candidate => candidate.provider === 'anthropic' && candidate.id === 'claude');
    if (!reviewer || reviewer.executable !== runtime.reviewerExecutable) {
      return { supported: false, reason: 'protected Claude reviewer executable differs from the discovered reviewed reviewer executable' };
    }
    const generation = basename(input.generationDirectory);
    const generationDirectory = join(input.dataRoot, 'packages', input.capability.version,
      input.capability.digest, generation);
    const registration = join(input.dataRoot, 'projects', deps.projectId(input.binding), 'registration.json');
    const entrypoint = join(generationDirectory, 'dist', 'cli.js');
    if (input.generationDirectory !== generationDirectory || input.pin.entrypoint !== entrypoint
      || input.pin.registration !== registration) {
      return { supported: false, reason: 'pinned receipt paths do not match the protected runtime generation and registration' };
    }
    const supportInput: WindowsWorkspaceSupportInput = {
      phase: input.phase ?? 'published', host: 'codex-cli', profileAssumption: 'workspace', knownManagedDeny: 'unknown',
      cwd: input.root, mainRoot: input.binding.mainRoot, gitCommonDir: input.binding.gitCommonDir, binding: input.binding,
      localAppDataRoot: dirname(runtime.dataRoot), dataRoot: input.dataRoot,
      runtime: { version: input.capability.version, digest: input.capability.digest, generation },
      generationDirectory, entrypoint, registration,
      nodeExecutable: runtime.nodeExecutable, gitExecutable: runtime.gitExecutable,
      reviewerExecutable: runtime.reviewerExecutable, codexExecutable: runtime.codexExecutable,
      registeredCheckoutRoots: checkoutRoots, knownGitRoots: gitRoots, knownTempRoots: tempRoots,
    };
    const support = deps.support(supportInput);
    return support.kind === 'candidate-verified'
      ? { supported: true, evidence: support.evidence }
      : { supported: false, reason: support.reason };
  } catch (error) {
    return { supported: false, reason: reason(error) };
  }
}

/** Doctor adapter: static candidate support never claims native protection or live readiness. */
export function checkWindowsDoctorStaticSupport(input: DoctorStaticSupportInput & Pick<WindowsLocalReadinessInput, 'checkoutRoots' | 'gitRoots' | 'tempRoots'>,
  selectedHosts: readonly InstallHost[], env: Readonly<Record<string, string | undefined>> = process.env,
  deps?: WindowsLocalReadinessDeps): WindowsLocalReadinessResult {
  return checkWindowsLocalReadiness({ ...input, selectedHosts, env }, deps);
}

/** Named preflight hook for ordinary install assembly; it is intentionally read-only. */
export const checkWindowsInstallPreflight = checkWindowsLocalReadiness;
