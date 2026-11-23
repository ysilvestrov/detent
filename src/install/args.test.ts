import { describe, test, expect } from 'vitest';
import { parseInstallArgs } from './args.js';

describe('parseInstallArgs — targets', () => {
  test('no flags: both targets, not a dry run, no Superpowers override', () => {
    expect(parseInstallArgs([])).toEqual({ ok: true, opts: { targets: ['claude', 'agents'], dryRun: false, permissions: 'ask' } });
  });
  test('--claude alone', () => {
    expect(parseInstallArgs(['--claude'])).toEqual({ ok: true, opts: { targets: ['claude'], dryRun: false, permissions: 'ask' } });
  });
  test('--agents alone', () => {
    expect(parseInstallArgs(['--agents'])).toEqual({ ok: true, opts: { targets: ['agents'], dryRun: false, permissions: 'ask' } });
  });
  test('both flags in reverse order give the fixed order', () => {
    expect(parseInstallArgs(['--agents', '--claude'])).toEqual({ ok: true, opts: { targets: ['claude', 'agents'], dryRun: false, permissions: 'ask' } });
  });
  test('a repeated target flag counts once', () => {
    expect(parseInstallArgs(['--claude', '--claude'])).toEqual({ ok: true, opts: { targets: ['claude'], dryRun: false, permissions: 'ask' } });
  });
});

describe('parseInstallArgs — --dry-run and --superpowers', () => {
  test('--dry-run', () => {
    expect(parseInstallArgs(['--dry-run'])).toEqual({ ok: true, opts: { targets: ['claude', 'agents'], dryRun: true, permissions: 'ask' } });
  });
  test('--superpowers yes', () => {
    expect(parseInstallArgs(['--superpowers', 'yes'])).toEqual({ ok: true, opts: { targets: ['claude', 'agents'], dryRun: false, permissions: 'ask', superpowers: 'yes' } });
  });
  test('--superpowers no with a target and --dry-run', () => {
    expect(parseInstallArgs(['--agents', '--superpowers', 'no', '--dry-run'])).toEqual({
      ok: true, opts: { targets: ['agents'], dryRun: true, permissions: 'ask', superpowers: 'no' },
    });
  });
  test('a repeated --superpowers keeps its last value', () => {
    expect(parseInstallArgs(['--superpowers', 'yes', '--superpowers', 'no'])).toEqual({
      ok: true, opts: { targets: ['claude', 'agents'], dryRun: false, permissions: 'ask', superpowers: 'no' },
    });
  });
});

describe('parseInstallArgs — errors', () => {
  test('an unknown flag', () => {
    expect(parseInstallArgs(['--force'])).toEqual({ ok: false, error: 'unknown argument "--force"' });
  });
  test('a positional argument', () => {
    expect(parseInstallArgs(['claude'])).toEqual({ ok: false, error: 'unknown argument "claude"' });
  });
  test('the = form is not a flag', () => {
    expect(parseInstallArgs(['--superpowers=yes'])).toEqual({ ok: false, error: 'unknown argument "--superpowers=yes"' });
  });
  test('--superpowers at the end without a value', () => {
    expect(parseInstallArgs(['--superpowers'])).toEqual({ ok: false, error: '--superpowers needs a value: yes|no' });
  });
  test('--superpowers followed by a flag', () => {
    expect(parseInstallArgs(['--superpowers', '--claude'])).toEqual({ ok: false, error: '--superpowers needs a value: yes|no' });
  });
  test('--superpowers with an empty value', () => {
    expect(parseInstallArgs(['--superpowers', ''])).toEqual({ ok: false, error: '--superpowers needs a value: yes|no' });
  });
  test('--superpowers with an unknown value', () => {
    expect(parseInstallArgs(['--superpowers', 'true'])).toEqual({ ok: false, error: 'unknown --superpowers value "true" (expected yes|no)' });
  });
  test('the value is case-sensitive', () => {
    expect(parseInstallArgs(['--superpowers', 'Yes'])).toEqual({ ok: false, error: 'unknown --superpowers value "Yes" (expected yes|no)' });
  });
});


describe('parseInstallArgs � hosts and permissions', () => {
  test.each(['codex-cli', 'codex-desktop', 'agy'])('accepts known host %s without changing targets', (host) => {
    expect(parseInstallArgs(['--claude', '--hosts', host])).toEqual({
      ok: true, opts: { targets: ['claude'], dryRun: false, permissions: 'ask', hosts: [host] },
    });
  });
  test('canonicalizes repeated hosts and repeated lists', () => {
    expect(parseInstallArgs(['--hosts', 'agy,codex-desktop,codex-cli,agy', '--hosts', 'codex-cli'])).toEqual({
      ok: true, opts: { targets: ['claude', 'agents'], dryRun: false, permissions: 'ask', hosts: ['codex-cli', 'codex-desktop', 'agy'] },
    });
  });
  test.each([
    ['--hosts'], ['--hosts', ''], ['--hosts', 'claude'], ['--hosts', 'unknown'],
    ['--hosts', 'agy,'], ['--hosts', ',agy'], ['--hosts', 'agy,,codex-cli'],
    ['--permissions'], ['--permissions', ''], ['--permissions', 'yes'], ['--permissions', 'ASK'],
    ['--permissions', 'apply'], ['--permissions', 'apply', '--proposal', 'p.json'],
    ['--permissions', 'apply', '--proposal', 'p.json', '--expect-hash', 'A'.repeat(64)],
    ['--permissions', 'apply', '--proposal', 'p.json', '--expect-hash', 'a'.repeat(63)],
    ['--proposal', 'p.json'], ['--expect-hash', 'a'.repeat(64)],
    ['--permissions', 'skip', '--proposal', 'p.json'],
    ['--permissions', 'ask', '--expect-hash', 'a'.repeat(64)],
  ])('rejects invalid host/permission syntax %j', (...argv) => {
    expect(parseInstallArgs(argv).ok).toBe(false);
  });
  test('accepts apply only with proposal and exact lowercase SHA-256', () => {
    expect(parseInstallArgs(['--permissions', 'apply', '--proposal', 'reviewed proposal.json', '--expect-hash', 'a'.repeat(64)])).toEqual({
      ok: true, opts: { targets: ['claude', 'agents'], dryRun: false, permissions: 'apply', proposal: 'reviewed proposal.json', expectHash: 'a'.repeat(64) },
    });
  });
  test('skip is explicit', () => {
    expect(parseInstallArgs(['--permissions', 'skip'])).toMatchObject({ ok: true, opts: { permissions: 'skip' } });
  });
});
