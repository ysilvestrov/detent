// Arguments of `detent install` (spec, «Установка»). Without a target flag both targets are
// installed; `--superpowers yes|no` overrides detection for both.

export type Target = 'claude' | 'agents';
export type InstallHost = 'codex-cli' | 'codex-desktop' | 'agy';
export type PermissionMode = 'ask' | 'apply' | 'skip';

export const TARGETS: readonly Target[] = Object.freeze(['claude', 'agents']);
export const INSTALL_HOSTS: readonly InstallHost[] = Object.freeze(['codex-cli', 'codex-desktop', 'agy']);

export interface InstallOptions {
  targets: Target[];
  dryRun: boolean;
  superpowers?: 'yes' | 'no';
  hosts?: InstallHost[];
  permissions: PermissionMode;
  proposal?: string;
  expectHash?: string;
}

export function parseInstallArgs(argv: readonly string[]): { ok: true; opts: InstallOptions } | { ok: false; error: string } {
  let claude = false;
  let agents = false;
  let dryRun = false;
  let superpowers: 'yes' | 'no' | undefined;
  let hosts: InstallHost[] | undefined;
  let permissions: PermissionMode = 'ask';
  let proposal: string | undefined;
  let expectHash: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--claude') claude = true;
    else if (arg === '--agents') agents = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--superpowers') {
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('--')) return { ok: false, error: '--superpowers needs a value: yes|no' };
      if (value !== 'yes' && value !== 'no') return { ok: false, error: `unknown --superpowers value "${value}" (expected yes|no)` };
      superpowers = value;
      i++;
    } else if (arg === '--hosts' || arg === '--permissions' || arg === '--proposal' || arg === '--expect-hash') {
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('--')) return { ok: false, error: `${arg} needs a value` };
      if (arg === '--hosts') {
        const requested = value.split(',');
        if (requested.some((host) => !INSTALL_HOSTS.includes(host as InstallHost))) {
          return { ok: false, error: `unknown --hosts value "${value}" (expected codex-cli,codex-desktop,agy)` };
        }
        hosts = INSTALL_HOSTS.filter((host) => hosts?.includes(host) || requested.includes(host));
      } else if (arg === '--permissions') {
        if (value !== 'ask' && value !== 'apply' && value !== 'skip') return { ok: false, error: `unknown --permissions value "${value}" (expected ask|apply|skip)` };
        permissions = value;
      } else if (arg === '--proposal') proposal = value;
      else expectHash = value;
      i++;
    } else return { ok: false, error: `unknown argument "${arg}"` };
  }
  if (permissions === 'apply') {
    if (proposal === undefined || expectHash === undefined || !/^[a-f0-9]{64}$/.test(expectHash)) {
      return { ok: false, error: '--permissions apply requires --proposal <path> and --expect-hash <64 lowercase hex>' };
    }
  } else if (proposal !== undefined || expectHash !== undefined) {
    return { ok: false, error: '--proposal and --expect-hash require --permissions apply' };
  }
  // Targets come out in one fixed order, whatever the order of the flags.
  const targets = claude || agents ? TARGETS.filter((t) => (t === 'claude' ? claude : agents)) : [...TARGETS];
  const opts: InstallOptions = { targets, dryRun, permissions };
  if (superpowers !== undefined) opts.superpowers = superpowers;
  if (hosts !== undefined) opts.hosts = hosts;
  if (proposal !== undefined) opts.proposal = proposal;
  if (expectHash !== undefined) opts.expectHash = expectHash;
  return { ok: true, opts };
}
