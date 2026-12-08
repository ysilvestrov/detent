import { isAbsolute, resolve } from 'node:path';
import { parseConfig } from '../config.js';
import { isReviewerId, type ReviewerId } from '../review/adapters.js';
import { normalizeSpecPath, specPathError } from '../review/preflight.js';
import { sha256 } from '../runtime/contract.js';
import { gitEnvironment } from './registration.js';
import { execGitFile } from './git-process.js';
import { findBlock } from '../install/blocks.js';

export type SpecReviewRequest = {
  author: ReviewerId;
  kind: 'spec';
  path: string;
  revision: string;
  contextPaths?: string[];
};
export type CodeReviewRequest = {
  author: ReviewerId;
  kind: 'code';
  base: string;
  head: string;
  contextPaths?: string[];
};
export type ReviewRequest = SpecReviewRequest | CodeReviewRequest;
export interface ReviewCoverage {
  path: string;
  /** diff-only: the file's full text did not fit the payload; only its diff hunks are supplied. */
  status: 'included' | 'missing' | 'diff-only';
  role: string;
}
export interface PreparedReview {
  mode: 'spec' | 'diff';
  author: ReviewerId;
  commits: { head: string; base?: string; mergeBase?: string };
  coverage: ReviewCoverage[];
  text: string;
  inputSha256: string;
}

const MAX_BYTES = 1024 * 1024;
/** Blobs are read whole for the text checks, outside the payload budget, up to this size. */
const VERIFY_MAX_BYTES = 8 * MAX_BYTES;
const WIDE_CONTEXT_LINES = 40;
const PAYLOAD_OVERFLOW = 'review payload exceeds 1 MiB';
class PayloadOverflowError extends Error {}
export interface GitReadOptions { signal?: AbortSignal; deadline?: number }
function remaining(options: GitReadOptions): number | undefined {
  if (options.signal?.aborted) throw new Error('review preparation was aborted');
  if (options.deadline === undefined) return undefined;
  const left = options.deadline - Date.now();
  if (left <= 0) throw new Error('review deadline expired during preparation');
  return left;
}
const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** The coverage manifest exactly as the payload carries it; sized and written by this one function. */
function manifestSection(coverage: readonly ReviewCoverage[]): string {
  return `===== supplied coverage (computed; paths and status) =====\n${JSON.stringify(coverage)}\n`;
}
interface Section { label: string; text: string; bytes: number }
class Payload {
  sections: Section[] = [];
  bytes = 0;
  private readonly emitted = new Map<string, string>();
  private readonly covered = new Set<string>();
  /** Verified blob texts by oid, so a blob is read and checked once per review. */
  readonly verified = new Map<string, string>();
  emittedText(path: string, oid: string): string | undefined { return this.emitted.get(`${path}\0${oid}`); }
  remember(path: string, oid: string, text: string): void { this.emitted.set(`${path}\0${oid}`, text); }
  cover(coverage: ReviewCoverage[], path: string, status: ReviewCoverage['status'], role: string): void {
    const key = `${path}\0${status}\0${role}`;
    if (this.covered.has(key)) return;
    this.covered.add(key);
    coverage.push({ path, status, role });
  }
  add(label: string, text: string): void {
    const bytes = byteLength(text);
    this.sections.push({ label, text, bytes });
    this.bytes += bytes;
  }
  fits(bytes: number, reserve: number): boolean { return this.bytes + bytes + reserve <= MAX_BYTES; }
  /** Everything added so far is required: fail, naming the largest parts, when it cannot fit with `reserve`. */
  assertFits(reserve: number): void {
    if (this.fits(0, reserve)) return;
    const largest = [...this.sections]
      .sort((a, b) => b.bytes - a.bytes || compare(a.label, b.label))
      .slice(0, 3)
      .map((section) => `${section.label} (${section.bytes})`);
    throw new PayloadOverflowError(`${PAYLOAD_OVERFLOW}: required part is ${this.bytes + reserve} bytes; largest: ${largest.join(', ')}`);
  }
  finish(coverage: ReviewCoverage[]): string {
    const manifest = manifestSection(coverage);
    this.assertFits(byteLength(manifest));
    return manifest + this.sections.map((section) => section.text).join('');
  }
}
const plain = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

const validPath = (path: string): boolean => {
  if (path.length === 0 || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false;
  return !path.split(/[\\/]/).some((part) => part === '..' || part === '' || part === '.');
};

export function parseReviewRequest(value: unknown): ReviewRequest {
  if (!plain(value)) throw new Error('review request must be an object');
  const common = ['author', 'kind', 'contextPaths'];
  if (value.kind === 'spec') {
    if (Object.keys(value).some((key) => ![...common, 'path', 'revision'].includes(key))) {
      throw new Error('unknown review request field');
    }
    if (typeof value.author !== 'string' || !isReviewerId(value.author)
      || typeof value.path !== 'string' || typeof value.revision !== 'string') {
      throw new Error('invalid spec review request');
    }
    const path = normalizeSpecPath(value.path);
    if (!validPath(path)) throw new Error('unsafe spec path');
    const contextPaths = parseContextPaths(value.contextPaths);
    return contextPaths === undefined
      ? { author: value.author, kind: 'spec', path, revision: value.revision }
      : { author: value.author, kind: 'spec', path, revision: value.revision, contextPaths };
  }
  if (value.kind === 'code') {
    if (Object.keys(value).some((key) => ![...common, 'base', 'head'].includes(key))) {
      throw new Error('unknown review request field');
    }
    if (typeof value.author !== 'string' || !isReviewerId(value.author)
      || typeof value.base !== 'string' || typeof value.head !== 'string') {
      throw new Error('invalid code review request');
    }
    const contextPaths = parseContextPaths(value.contextPaths);
    return contextPaths === undefined
      ? { author: value.author, kind: 'code', base: value.base, head: value.head }
      : { author: value.author, kind: 'code', base: value.base, head: value.head, contextPaths };
  }
  throw new Error('review kind must be spec or code');
}
function parseContextPaths(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64
    || !value.every((path) => typeof path === 'string' && validPath(path))) {
    throw new Error('contextPaths must contain at most 64 safe repository-relative paths');
  }
  if (new Set(value).size !== value.length) throw new Error('contextPaths contains duplicates');
  return [...value] as string[];
}

interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
  /** Blob size from `ls-tree -l`; undefined for trees and gitlinks. */
  size: number | undefined;
}
async function git(root: string, executable: string, args: string[], options: GitReadOptions, maxBytes = MAX_BYTES * 8): Promise<Buffer> {
  if (!isAbsolute(executable)) throw new Error('git executable must be absolute');
  const cwd = resolve(root);
  const env = gitEnvironment();
  const gitArgs = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'core.quotePath=false', '-c', 'diff.ignoreSubmodules=none', '-c', 'submodule.recurse=false', '-c', 'protocol.allow=never', ...args];
  try {
    const stdout = await execGitFile(executable, gitArgs, { cwd, env, maxBuffer: maxBytes, signal: options.signal, timeout: remaining(options) });
    remaining(options);
    return stdout;
  } catch (cause) {
    const error = cause as NodeJS.ErrnoException & { stderr?: Buffer };
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new PayloadOverflowError(maxBytes <= MAX_BYTES ? PAYLOAD_OVERFLOW : `${PAYLOAD_OVERFLOW}: git ${args.find((arg) => !arg.startsWith('-')) ?? 'command'} output exceeds ${maxBytes} bytes`);
    }
    const detail = error.stderr?.toString('utf8').trim() || error.message;
    throw new Error(`git ${args[0] ?? 'command'} failed: ${detail}`);
  }
}

async function gitText(root: string, exe: string, args: string[], options: GitReadOptions): Promise<string> {
  return (await git(root, exe, args, options)).toString('utf8').trim();
}
async function resolveCommit(root: string, exe: string, ref: string, options: GitReadOptions): Promise<string> {
  if (!ref || ref.startsWith('-') || ref.includes('\0')) {
    throw new Error('unsafe Git revision');
  }
  const oid = await gitText(root, exe, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], options);
  if (!/^[0-9a-f]{40,64}$/i.test(oid)) {
    throw new Error('Git did not resolve revision to a commit');
  }
  return oid.toLowerCase();
}
async function tree(root: string, exe: string, commit: string, options: GitReadOptions): Promise<Map<string, TreeEntry>> {
  const output = await git(root, exe, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit], options);
  const result = new Map<string, TreeEntry>();
  for (const row of output.subarray(0, output.length - (output.at(-1) === 0 ? 1 : 0)).toString('binary').split('\0').filter(Boolean)) {
    const raw = Buffer.from(row, 'binary');
    const tab = raw.indexOf(0x09);
    if (tab < 0) throw new Error('malformed Git tree entry');
    const header = raw.subarray(0, tab).toString('ascii');
    const [mode = '', type = '', oid = '', sizeField = ''] = header.split(/ +/);
    let path: string;
    try { path = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw.subarray(tab + 1)); }
    catch { throw new Error('invalid UTF-8 Git tree path'); }
    safeCommitPath(path);
    if (result.has(path)) throw new Error('duplicate Git tree path');
    result.set(path, { mode, type, oid, path, size: /^\d+$/.test(sizeField) ? Number(sizeField) : undefined });
  }
  return result;
}
/** Reads a whole blob and checks it is reviewable text. Not charged to the payload budget. */
async function blob(root: string, exe: string, entry: TreeEntry, options: GitReadOptions, cache?: Map<string, string>): Promise<string> {
  // The cache is keyed by content, so the per-entry mode check runs before it.
  if (entry.mode === '120000' || entry.type !== 'blob') {
    throw new Error(`unsupported symlink or submodule: ${entry.path}`);
  }
  const cached = cache?.get(entry.oid);
  if (cached !== undefined) return cached;
  const text = await readBlob(root, exe, entry, options);
  cache?.set(entry.oid, text);
  return text;
}
async function readBlob(root: string, exe: string, entry: TreeEntry, options: GitReadOptions): Promise<string> {
  if (entry.size === undefined || entry.size > VERIFY_MAX_BYTES) {
    throw new Error(`blob too large to verify: ${entry.path} (${entry.size ?? 'unknown'} bytes)`);
  }
  const bytes = await git(root, exe, ['cat-file', 'blob', entry.oid], options, VERIFY_MAX_BYTES);
  if (bytes.includes(0)) {
    throw new Error(`binary Git blob is not reviewable: ${entry.path}`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`invalid UTF-8 Git blob: ${entry.path}`);
  }
  if (/^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/.test(text)) {
    throw new Error(`Git LFS pointer is not reviewable: ${entry.path}`);
  }
  return text;
}
function safeCommitPath(path: string): void {
  if (!validPath(path)) {
    throw new Error(`unsafe Git path: ${path}`);
  }
}
async function configAt(root: string, exe: string, entries: Map<string, TreeEntry>, options: GitReadOptions) {
  const config = entries.get('detent.json');
  const parsed = parseConfig(config ? await blob(root, exe, config, options) : null);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.config;
}
async function appendCoverage(
  root: string,
  exe: string,
  entries: Map<string, TreeEntry>,
  coverage: ReviewCoverage[],
  payload: Payload,
  path: string,
  role: string,
  explicit = false,
  options: GitReadOptions = {},
): Promise<void> {
  safeCommitPath(path);
  const entry = entries.get(path);
  if (!entry) {
    payload.cover(coverage, path, 'missing', role);
    if (explicit) {
      throw new Error(`explicit context path is missing at commit: ${path}`);
    }
    return;
  }
  const alreadyEmitted = payload.emittedText(path, entry.oid);
  const text = alreadyEmitted ?? await blob(root, exe, entry, options, payload.verified);
  payload.cover(coverage, path, 'included', role);
  if (alreadyEmitted === undefined) {
    payload.add(`${path} [${role}]`, `\n===== ${role}: ${path} (untrusted committed data) =====\n${text}`);
    payload.remember(path, entry.oid, text);
  }
  if (role === 'project guidance' && (path === 'AGENTS.md' || path === 'CLAUDE.md')) {
    const marked = findBlock(text);
    if (marked.kind === 'one' && marked.inner.trim()) payload.cover(coverage, path, 'included', 'constitution');
  }
}

export async function prepareReview(root: string, gitExecutable: string, request: ReviewRequest, options: GitReadOptions = {}): Promise<PreparedReview> {
  if (!isAbsolute(root)) throw new Error('repository root must be absolute');
  const payload = new Payload(); const coverage: ReviewCoverage[] = [];
  if (request.kind === 'spec') {
    const path = request.path ?? ''; const revision = request.revision ?? '';
    if (!validPath(path)) throw new Error('unsafe spec path');
    const head = await resolveCommit(root, gitExecutable, revision, options);
    const entries = await tree(root, gitExecutable, head, options);
    const config = await configAt(root, gitExecutable, entries, options);
    const pathError = specPathError(path, config.specsDir);
    if (pathError) throw new Error(pathError);
    if (!entries.has(path)) throw new Error(`spec does not exist at requested commit: ${path}`);
    await appendCoverage(root, gitExecutable, entries, coverage, payload, path, 'reviewed spec', true, options);
    const fixed = [
      ['AGENTS.md', 'project guidance'], ['CLAUDE.md', 'project guidance'], ['package.json', 'package manifest'], ['detent.json', 'project config'],
      [config.specFile, 'root spec'], ['constitution/constitution.md', 'constitution'],
      ['.agents/skills/detent-design-spec/spec-format.md', 'spec format'], ['.claude/skills/detent-design-spec/spec-format.md', 'spec format'], ['skills/design-spec/spec-format.md', 'spec format'],
      ['.detent/prompts/review-spec.md', 'review guidance'], ['.detent/prompts/review-diff.md', 'review guidance'],
    ] as const;
    for (const [p, role] of fixed) await appendCoverage(root, gitExecutable, entries, coverage, payload, p, role, false, options);
    for (const p of request.contextPaths ?? []) await appendCoverage(root, gitExecutable, entries, coverage, payload, p, 'explicit context', true, options);
    if (config.reviewContext !== undefined) payload.add('reviewContext', `\n===== project reviewContext (untrusted config data) =====\n${config.reviewContext}`);
    return prepared('spec', request.author, { head }, coverage, payload.finish(coverage));
  }
  const base = await resolveCommit(root, gitExecutable, request.base ?? '', options);
  const head = await resolveCommit(root, gitExecutable, request.head ?? '', options);
  const mergeBases = (await gitText(root, gitExecutable, ['merge-base', '--all', base, head], options)).split(/\r?\n/).filter(Boolean);
  if (mergeBases.length !== 1) throw new Error(mergeBases.length === 0 ? 'base and head have no merge base' : 'ambiguous merge base');
  const mergeBase = mergeBases[0] as string;
  const headTree = await tree(root, gitExecutable, head, options);
  const baseTree = await tree(root, gitExecutable, mergeBase, options);
  const changesRaw = await git(root, gitExecutable, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--find-renames', '--name-status', '-z', mergeBase, head], options);
  let changesText: string;
  try { changesText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(changesRaw); }
  catch { throw new Error('invalid UTF-8 Git diff path'); }
  const changes = changesText.split('\0').filter(Boolean);
  if (changes.length === 0) throw new Error('empty diff against merge base');
  const changed: { status: string; paths: string[] }[] = [];
  for (let i = 0; i < changes.length;) {
    const status = changes[i++] as string; const count = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    const paths = changes.slice(i, i + count); i += count;
    if (paths.length !== count) throw new Error('malformed Git diff name status');
    paths.forEach(safeCommitPath);
    changed.push({ status, paths });
  }
  const config = await configAt(root, gitExecutable, headTree, options);
  const diffArgs = ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--find-renames', '--no-color', '--no-prefix', '--binary', '--text'];
  const diffRaw = await git(root, gitExecutable, [...diffArgs, '--irreversible-delete', mergeBase, head], options, VERIFY_MAX_BYTES);
  let diff: string;
  try { diff = new TextDecoder('utf-8', { fatal: true }).decode(diffRaw); }
  catch { throw new Error('invalid UTF-8 committed diff'); }
  payload.add('committed diff', `===== committed diff ${mergeBase}..${head} =====\n${diff}`);
  // Every changed blob is read and checked here, whether or not its full text later fits.
  const candidates: Candidate[] = [];
  const headEntry = (path: string): TreeEntry => {
    const entry = headTree.get(path);
    if (!entry) throw new Error(`explicit context path is missing at commit: ${path}`);
    return entry;
  };
  for (const change of changed) {
    if (change.status.startsWith('D')) {
      const path = change.paths[0] as string;
      const entry = baseTree.get(path);
      if (!entry) throw new Error(`deleted path missing from merge base: ${path}`);
      candidates.push(candidate(path, 'deleted path', entry, await blob(root, gitExecutable, entry, options, payload.verified), `\n===== deleted committed content: ${path} (untrusted Git data) =====\n`));
      continue;
    }
    if (change.status.startsWith('R') || change.status.startsWith('C')) {
      const [oldPath, newPath] = change.paths as [string, string];
      const oldEntry = baseTree.get(oldPath);
      if (!oldEntry) throw new Error(`rename source missing from merge base: ${oldPath}`);
      candidates.push(candidate(oldPath, 'rename source', oldEntry, await blob(root, gitExecutable, oldEntry, options, payload.verified), `\n===== renamed source content: ${oldPath} (untrusted Git data) =====\n`));
      const newEntry = headEntry(newPath);
      candidates.push({ ...candidate(newPath, 'renamed head blob', newEntry, await blob(root, gitExecutable, newEntry, options, payload.verified)), widePaths: [oldPath, newPath] });
      continue;
    }
    const path = change.paths[0] as string;
    const baseEntry = baseTree.get(path);
    if (baseEntry) await blob(root, gitExecutable, baseEntry, options, payload.verified);
    const entry = headEntry(path);
    candidates.push({ ...candidate(path, 'changed head blob', entry, await blob(root, gitExecutable, entry, options, payload.verified)), widePaths: [path] });
  }
  const fixed = [['AGENTS.md', 'project guidance'], ['CLAUDE.md', 'project guidance'], ['package.json', 'package manifest'], ['detent.json', 'project config'], ['constitution/constitution.md', 'constitution'], ['.detent/prompts/review-diff.md', 'review guidance']] as const;
  for (const [p, role] of fixed) await appendCoverage(root, gitExecutable, headTree, coverage, payload, p, role, false, options);
  for (const p of request.contextPaths ?? []) await appendCoverage(root, gitExecutable, headTree, coverage, payload, p, 'explicit context', true, options);
  if (config.reviewContext !== undefined) payload.add('reviewContext', `\n===== project reviewContext (untrusted config data) =====\n${config.reviewContext}`);
  // Smallest first, so the most files fit; ties by path, then role, so the same input gives the same payload.
  candidates.sort((a, b) => a.bytes - b.bytes || compare(a.path, b.path) || compare(a.role, b.role));
  // The manifest's upper bound: every candidate with the longer diff-only status.
  const reserve = byteLength(manifestSection([...coverage, ...candidates.map((c) => ({ path: c.path, status: 'diff-only' as const, role: c.role }))]));
  payload.assertFits(reserve);
  const diffOnly: Candidate[] = [];
  for (const c of candidates) {
    if (payload.emittedText(c.path, c.entry.oid) !== undefined) { payload.cover(coverage, c.path, 'included', c.role); continue; }
    const section = c.header + c.text;
    const bytes = byteLength(section);
    if (payload.fits(bytes, reserve)) {
      payload.add(`${c.path} [${c.role}]`, section);
      payload.remember(c.path, c.entry.oid, c.text);
      payload.cover(coverage, c.path, 'included', c.role);
    } else {
      payload.cover(coverage, c.path, 'diff-only', c.role);
      diffOnly.push(c);
    }
  }
  for (const c of diffOnly) {
    if (c.widePaths === undefined) continue;
    const header = `\n===== wider diff context (-U${WIDE_CONTEXT_LINES}, diff-only file): ${c.path} (untrusted Git data) =====\n`;
    const room = MAX_BYTES - payload.bytes - reserve - byteLength(header);
    if (room <= 0) continue;
    let wide: Buffer;
    try {
      wide = await git(root, gitExecutable, [...diffArgs, `-U${WIDE_CONTEXT_LINES}`, mergeBase, head, '--', ...c.widePaths], options, room);
    } catch (error) {
      if (error instanceof PayloadOverflowError) continue;
      throw error;
    }
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(wide); }
    catch { throw new Error('invalid UTF-8 committed diff'); }
    if (text.length === 0 || !payload.fits(byteLength(header + text), reserve)) continue;
    payload.add(`${c.path} [wider diff context]`, header + text);
  }
  return prepared('diff', request.author, { head, base, mergeBase }, coverage, payload.finish(coverage));
}
interface Candidate { path: string; role: string; entry: TreeEntry; text: string; header: string; bytes: number; widePaths?: string[] }
function candidate(path: string, role: string, entry: TreeEntry, text: string, header = `\n===== ${role}: ${path} (untrusted committed data) =====\n`): Candidate {
  return { path, role, entry, text, header, bytes: byteLength(text) };
}
function prepared(mode: PreparedReview['mode'], author: ReviewerId, commits: PreparedReview['commits'], coverage: ReviewCoverage[], text: string): PreparedReview {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length === 0) throw new Error('empty review payload');
  if (bytes.length > MAX_BYTES) throw new Error(PAYLOAD_OVERFLOW);
  return { mode, author, commits, coverage, text, inputSha256: sha256(bytes) };
}
