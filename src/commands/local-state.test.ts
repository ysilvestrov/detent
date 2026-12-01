import { describe, expect, test, vi } from 'vitest';
import type { LocalProjectStateResult } from '../install/local-project-state.js';
import type { DoctorReport } from './doctor.js';
import type { PermissionRevokeResult } from './permissions.js';
import { doctorCommand, DOCTOR_USAGE, permissionsCommand, PERMISSIONS_USAGE, type LocalStateCommandDeps } from './local-state.js';

const found = { status: 'found', dataRoot: 'C:\\protected', root: 'C:\\repo',
  binding: {} } as unknown as Extract<LocalProjectStateResult, { status: 'found' }>;
const ready: DoctorReport = {
  schemaVersion: 1, status: 'ready-local', filesInstalled: true, runtimeVerified: true, setupPolicy: 'local-config-v1',
  localConfigurationVerified: true, configurationVerified: false, nativeProtectionVerified: false,
  permissionSetupComplete: false, selectedHosts: ['codex-cli'], liveReviewVerified: false, needsAction: [],
};

function harness(overrides: Partial<LocalStateCommandDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const locate = vi.fn(() => found);
  const doctor = vi.fn(async (_state, selectedHosts) => ({ ...ready, selectedHosts }));
  const findDeliveryRoot = vi.fn(() => found.root);
  const inspectDelivery = vi.fn(async () => ({ filesInstalled: true, reasons: [], targets: ['claude'] as const }));
  const revoke = vi.fn(async (): Promise<PermissionRevokeResult> => ({
    status: 'revoked', revision: 12, revokedAt: 11, cleanup: [{ root: found.root, status: 'cleaned' }],
  }));
  const io = { cwd: found.root, out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  const deps: LocalStateCommandDeps = { locate, doctor, revoke, findDeliveryRoot, inspectDelivery, ...overrides };
  return { io, deps, out, err, locate, doctor, revoke, findDeliveryRoot, inspectDelivery };
}

describe('doctor command routing', () => {
  test('help returns before locating project state', async () => {
    const h = harness();
    await expect(doctorCommand(['--help'], h.io, h.deps)).resolves.toBe(0);
    expect(h.out).toEqual([DOCTOR_USAGE]);
    expect(h.locate).not.toHaveBeenCalled();
  });

  test('routes selected hosts and emits only the versioned report in JSON mode', async () => {
    const h = harness();
    await expect(doctorCommand(['--hosts', 'agy,codex-cli', '--json'], h.io, h.deps)).resolves.toBe(0);
    expect(h.doctor).toHaveBeenCalledWith(found, ['codex-cli', 'agy']);
    expect(h.out).toEqual([JSON.stringify({ ...ready, selectedHosts: ['codex-cli', 'agy'] })]);
    expect(h.err).toEqual([]);
  });

  test('returns 6 for unsafe or absent local project state', async () => {
    const h = harness({ locate: () => ({ status: 'unsafe', reason: 'unsafe checkout path' }) });
    await expect(doctorCommand(['--json'], h.io, h.deps)).resolves.toBe(6);
    expect(JSON.parse(h.out[0]!)).toMatchObject({ schemaVersion: 1, status: 'needs-action', needsAction: ['unsafe checkout path'] });
    expect(h.inspectDelivery).not.toHaveBeenCalled();
    expect(h.doctor).not.toHaveBeenCalled();
  });

  test('uses manifest-derived delivery for unregistered delivery-only check', async () => {
    const h = harness({ locate: () => ({ status: 'not-found', reason: 'no local project registration' }) });
    await expect(doctorCommand(['--json'], h.io, h.deps)).resolves.toBe(0);
    expect(h.findDeliveryRoot).toHaveBeenCalledWith(h.io.cwd);
    expect(h.inspectDelivery).toHaveBeenCalledWith(found.root);
    expect(JSON.parse(h.out[0]!)).toMatchObject({ status: 'ready-local', runtimeVerified: 'not-required', selectedHosts: [] });
  });

  test('selected host checks without a registration remain needs-action after inspecting delivery', async () => {
    const h = harness({ locate: () => ({ status: 'not-found', reason: 'no local project registration' }) });
    await expect(doctorCommand(['--hosts', 'codex-cli', '--json'], h.io, h.deps)).resolves.toBe(6);
    expect(JSON.parse(h.out[0]!)).toMatchObject({ status: 'needs-action', filesInstalled: true, runtimeVerified: false,
      needsAction: ['no local project registration'] });
  });

  test('Agents-only delivery without selected hosts remains actionable', async () => {
    const h = harness({
      locate: () => ({ status: 'not-found', reason: 'no local project registration' }),
      inspectDelivery: async () => ({ filesInstalled: true, reasons: [], targets: ['agents'] as const }),
    });
    await expect(doctorCommand(['--json'], h.io, h.deps)).resolves.toBe(6);
    expect(JSON.parse(h.out[0]!)).toMatchObject({ status: 'needs-action', filesInstalled: true, runtimeVerified: false });
    expect(JSON.parse(h.out[0]!).needsAction).toContain('Agents delivery requires a selected host');
  });

  test('syntax errors return 2 before project lookup', async () => {
    const h = harness();
    await expect(doctorCommand(['--hosts', 'unknown'], h.io, h.deps)).resolves.toBe(2);
    expect(h.locate).not.toHaveBeenCalled();
    expect(h.err[0]).toContain('unknown --hosts value');
  });
});

describe('permissions revoke command routing', () => {
  test('help returns before locating project state', async () => {
    const h = harness();
    await expect(permissionsCommand(['revoke', '--help'], h.io, h.deps)).resolves.toBe(0);
    expect(h.out).toEqual([PERMISSIONS_USAGE]);
    expect(h.locate).not.toHaveBeenCalled();
    expect(h.revoke).not.toHaveBeenCalled();
  });

  test('reports cutoff and pending roots when cleanup needs action', async () => {
    const h = harness({ revoke: async (): Promise<PermissionRevokeResult> => ({
      status: 'needs-action', revision: 7, revokedAt: 6,
      cleanup: [{ root: found.root, status: 'pending', reason: 'config changed' }],
    }) });
    await expect(permissionsCommand(['revoke'], h.io, h.deps)).resolves.toBe(6);
    expect(h.out).toContain('Detent permissions revoke: needs-action (revision 7; revokedAt 6).');
    expect(h.out).toContain('Admission is disabled. Already-started reviews may finish.');
    expect(h.out).toContain(`- ${found.root}: config changed`);
  });

  test('successful revoke reports that started reviews may finish', async () => {
    const h = harness();
    await expect(permissionsCommand(['revoke'], h.io, h.deps)).resolves.toBe(0);
    expect(h.out).toContain('Admission is disabled. Already-started reviews may finish.');
    expect(h.out).toContain('Pending cleanup roots: none.');
  });

  test('invalid syntax returns 2 before project lookup', async () => {
    const h = harness();
    await expect(permissionsCommand(['revoke', '--json'], h.io, h.deps)).resolves.toBe(2);
    expect(h.locate).not.toHaveBeenCalled();
  });
});
