import { posix, win32 } from 'node:path';
import { sha256 } from '../runtime/contract.js';
import type { CheckoutCleanup } from '../runtime/project-record.js';

export type ServerPin = { node: string; entrypoint: string; registration: string };
type ConfigFailure = { kind: 'conflict' | 'needs-action'; reason: string };
export type ConfigPlan =
  | { kind: 'change' | 'unchanged'; beforeHash: string | null; after: Buffer | null; ownedBlockHash: string | null }
  | ConfigFailure;
export type LocalConfigPlan = ConfigPlan & { source: 'local-file' };
type Input = {
  mode: 'setup' | 'revoke'; current: Buffer | null; pin: ServerPin; ownedBlockHash: string | null;
  /** Protected history, or null for a new checkout. A null verified revision
   * means archived canceled ownership, which requires a recorded cutoff and
   * is not a verified receipt or authority to restore a block. */
  history: { verifiedRevision: number | null; revokedAt: number | null } | null;
  /** Trusted internal namespace observation for this exact current project file.
   * Legacy callers retain any stronger native checks independently; local entry
   * points derive this observation from the shared parser. Never a CLI/proposal assertion. */
  namespace: 'absent' | 'detent' | 'unknown'; tracked: boolean;
};

const BEGIN = '# detent:codex-config begin';
const END = '# detent:codex-config end';
const IGNORE_BEGIN = '# detent:codex-config-ignore begin';
const IGNORE_END = '# detent:codex-config-ignore end';
const CROSS_REVIEW_TABLE = ['mcp_servers', 'detent', 'tools', 'cross_review'];
const GRANT = 'approval_mode = "approve"';
const failure = (reason: string, kind: ConfigFailure['kind'] = 'needs-action'): ConfigFailure => ({ kind, reason });

function result(current: Buffer | null, after: string | null, block: string | null): ConfigPlan {
  const bytes = after === null ? null : Buffer.from(after);
  return {
    kind: current === null ? bytes === null ? 'unchanged' : 'change' : bytes !== null && current.equals(bytes) ? 'unchanged' : 'change',
    beforeHash: current === null ? null : sha256(current), after: bytes,
    ownedBlockHash: block === null ? null : sha256(Buffer.from(block)),
  };
}

function decode(current: Buffer | null): string | null {
  if (current === null) return '';
  const text = current.toString('utf8');
  return !text.startsWith('\ufeff') && Buffer.from(text).equals(current) ? text : null;
}

function validPath(value: string): boolean {
  if (!value || Buffer.from(value).toString('utf8') !== value || /[\x00-\x1f\x7f]/u.test(value)) return false;
  if (process.platform === 'win32') {
    // UNC/device and drive-unspecified paths require a separate native contract.
    return /^[A-Za-z]:[\\/]/u.test(value) && !/[<>"|?*]/u.test(value) && !value.slice(2).includes(':') &&
      !value.split(/[\\/]/u).slice(1).some((part) => part === '' || part === '.' || part === '..' || /[ .]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part)) &&
      win32.isAbsolute(value);
  }
  return value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') && posix.isAbsolute(value) &&
    !value.split('/').slice(1).some((part) => part === '' || part === '.' || part === '..');
}

const quoted = (value: string): string => JSON.stringify(value);
function fields(pin: ServerPin): Record<string, string> {
  return {
    command: quoted(pin.node), args: `[${quoted(pin.entrypoint)}, "mcp", "--registration", ${quoted(pin.registration)}]`,
    env: '{ NODE_OPTIONS = "", NODE_PATH = "" }', enabled_tools: '["cross_review"]', tool_timeout_sec: '930',
  };
}
function fragment(pin: ServerPin): string {
  return `${BEGIN}\n[mcp_servers.detent]\n${Object.entries(fields(pin)).map(([key, value]) => `${key} = ${value}\n`).join('')}\n[mcp_servers.detent.tools.cross_review]\n${GRANT}\n${END}\n`;
}
const append = (text: string, block: string): string => text === '' ? block : text + (text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n') + block;

// This is a deliberately bounded TOML reader, not a serializer. Unknown syntax fails closed.
// Offsets always address the original text; no foreign bytes are re-rendered.
type Token = { kind: 'string' | 'bare' | 'punct' | 'newline' | 'comment'; text: string; start: number; end: number; value?: string };
type Statement = { kind: 'table' | 'array-table' | 'assignment'; path: string[]; start: number; end: number; keyStart?: number; value?: Token; valueEnd?: number; comment?: Token };
type Parsed = { statements: Statement[]; comments: Token[] };
function invalid(): never { throw new Error('unsupported or ambiguous TOML'); }

function tokens(text: string): Token[] {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) invalid();
  const out: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const start = at;
    const char = text[at] as string;
    if (char === ' ' || char === '\t') { at++; continue; }
    if (char === '\n' || char === '\r') {
      if (char === '\r' && text[at + 1] !== '\n') invalid();
      at += char === '\r' ? 2 : 1;
      out.push({ kind: 'newline', text: text.slice(start, at), start, end: at }); continue;
    }
    if (char === '#') {
      while (at < text.length && text[at] !== '\r' && text[at] !== '\n') at++;
      out.push({ kind: 'comment', text: text.slice(start, at), start, end: at }); continue;
    }
    if ('=[]{}.,'.includes(char)) { at++; out.push({ kind: 'punct', text: char, start, end: at }); continue; }
    if (char === '"' || char === "'") {
      const triple = text.slice(at, at + 3) === char.repeat(3);
      const delimiter = char.repeat(triple ? 3 : 1);
      at += delimiter.length;
      let value = '';
      let closed = false;
      while (at < text.length) {
        if (text.startsWith(delimiter, at)) { at += delimiter.length; closed = true; break; }
        const next = text[at] as string;
        if ((!triple && /[\r\n]/u.test(next)) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(next)) invalid();
        if (next === '\r' && text[at + 1] !== '\n') invalid();
        if (char === '"' && next === '\\') {
          at++;
          const escape = text[at] as string;
          const escapes: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
          if (escape in escapes) { value += escapes[escape]; at++; continue; }
          if (escape === 'u' || escape === 'U') {
            const digits = escape === 'u' ? 4 : 8;
            const hex = text.slice(at + 1, at + 1 + digits);
            if (hex.length !== digits || !/^[0-9a-f]+$/iu.test(hex)) invalid();
            const point = Number.parseInt(hex, 16);
            if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) invalid();
            value += String.fromCodePoint(point); at += digits + 1; continue;
          }
          if (triple && /[ \t\r\n]/u.test(escape ?? '')) {
            const whitespaceStart = at;
            while (at < text.length && /[ \t\r\n]/u.test(text[at] as string)) at++;
            if (!text.slice(whitespaceStart, at).includes('\n')) invalid();
            continue;
          }
          invalid();
        }
        value += next; at++;
      }
      if (!closed) invalid();
      out.push({ kind: 'string', text: text.slice(start, at), value, start, end: at }); continue;
    }
    while (at < text.length && !/[\s=\[\]{}.,#"']/u.test(text[at] as string)) at++;
    if (at === start) invalid();
    out.push({ kind: 'bare', text: text.slice(start, at), start, end: at });
  }
  return out;
}

function parse(text: string): Parsed {
  const all = tokens(text);
  const statements: Statement[] = [];
  const comments = all.filter((token) => token.kind === 'comment');
  let at = 0;
  let table: string[] = [];
  const assigned: string[][] = [];
  const tables = new Set<string>();
  const tablePaths: string[][] = [];
  const dottedTables = new Set<string>();
  const peek = (): Token | undefined => all[at];
  const consume = (expected: string): Token => { const token = all[at++]; if (token?.text !== expected) invalid(); return token; };
  const trivia = (): void => { while (peek()?.kind === 'newline' || peek()?.kind === 'comment') at++; };
  function key(): string[] {
    const path: string[] = [];
    do {
      const token = all[at++];
      if (!token || (token.kind !== 'string' && (token.kind !== 'bare' || !/^[A-Za-z0-9_-]+$/u.test(token.text)))) invalid();
      if (token.kind === 'string' && (token.text.startsWith('"""') || token.text.startsWith("'''"))) invalid();
      path.push(token.value ?? token.text);
      if (peek()?.text !== '.') break;
      at++;
    } while (true);
    return path;
  }
  function value(): void {
    const token = peek();
    if (!token) invalid();
    if (token.kind === 'string') { at++; return; }
    if (token.text === '[') {
      at++; trivia();
      while (peek()?.text !== ']') {
        value(); trivia();
        if (peek()?.text !== ',') break;
        at++; trivia();
      }
      consume(']'); return;
    }
    if (token.text === '{') {
      at++;
      const keys: string[][] = [];
      while (peek()?.text !== '}') {
        const path = key();
        if (keys.some((prior) => prefix(prior, path) || prefix(path, prior))) invalid();
        keys.push(path); consume('='); value();
        if (peek()?.text !== ',') break;
        at++;
        if (peek()?.text === '}') invalid();
      }
      consume('}'); return;
    }
    let scalar = '';
    let end = token.start;
    while ((peek()?.kind === 'bare' || peek()?.text === '.') && (scalar === '' || peek()?.start === end)) {
      const part = all[at++] as Token; scalar += part.text; end = part.end;
    }
    if (!/^(?:true|false|[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?|[+-]?(?:inf|nan)|0x[\dA-Fa-f](?:_?[\dA-Fa-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/u.test(scalar)) invalid();
  }
  function finish(start: number): { start: number; end: number; comment?: Token } {
    const comment = peek()?.kind === 'comment' ? all[at++] : undefined;
    if (peek() && peek()?.kind !== 'newline') invalid();
    const end = peek()?.kind === 'newline' ? (all[at++] as Token).end : text.length;
    return { start: text.lastIndexOf('\n', start - 1) + 1, end, comment };
  }
  while (at < all.length) {
    trivia();
    const token = peek();
    if (!token) break;
    if (token.text === '[') {
      at++;
      const array = peek()?.text === '[';
      if (array) at++;
      table = key(); consume(']'); if (array) consume(']');
      const identity = JSON.stringify(table);
      if (tables.has(identity) || dottedTables.has(identity) || assigned.some((path) => prefix(path, table))) invalid();
      tables.add(identity);
      tablePaths.push(table);
      statements.push({ kind: array ? 'array-table' : 'table', path: table, ...finish(token.start) });
    } else {
      const path = [...table, ...key()]; consume('=');
      if (assigned.some((prior) => prefix(prior, path) || prefix(path, prior)) || tablePaths.some((prior) => prefix(path, prior))) invalid();
      for (let length = table.length + 1; length < path.length; length++) dottedTables.add(JSON.stringify(path.slice(0, length)));
      assigned.push(path);
      const first = peek() as Token;
      value();
      const valueEnd = (all[at - 1] as Token).end;
      statements.push({ kind: 'assignment', path, keyStart: token.start, value: first, valueEnd, ...finish(token.start) });
    }
  }
  return { statements, comments };
}

const prefix = (left: string[], right: string[]): boolean => left.length <= right.length && left.every((part, index) => part === right[index]);
const samePath = (left: string[], right: string[]): boolean => left.length === right.length && prefix(left, right);
const inNamespace = (statement: Statement): boolean => prefix(['mcp_servers', 'detent'], statement.path) || (statement.kind === 'assignment' && statement.path.length === 1 && statement.path[0] === 'mcp_servers');
type Block = { start: number; end: number; text: string };
function findBlock(text: string, comments: Token[], begin: string, end: string): Block | null {
  const standalone = comments.filter((token) => /^[ \t]*$/u.test(text.slice(text.lastIndexOf('\n', token.start - 1) + 1, token.start)));
  const begins = standalone.filter((token) => token.text.trimEnd() === begin);
  const ends = standalone.filter((token) => token.text.trimEnd() === end);
  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length !== 1 || ends.length !== 1 || (begins[0] as Token).start >= (ends[0] as Token).start) invalid();
  const start = text.lastIndexOf('\n', (begins[0] as Token).start - 1) + 1;
  const endToken = ends[0] as Token;
  const newline = text.indexOf('\n', endToken.end);
  const stop = newline < 0 ? text.length : newline + 1;
  return { start, end: stop, text: text.slice(start, stop) };
}

function inspectConfig(current: Buffer | null): ConfigFailure | { text: string; parsed: Parsed; block: Block | null } {
  const text = decode(current);
  if (text === null) return failure('config must be valid UTF-8 without a BOM');
  let parsed: Parsed;
  let block: Block | null;
  try { parsed = parse(text); block = findBlock(text, parsed.comments, BEGIN, END); }
  catch { return failure('config syntax or managed markers cannot be safely separated'); }
  const native = parsed.statements.filter(inNamespace);
  if (native.some((statement) => block === null || statement.start < block.start || statement.end > block.end)) {
    return failure('detent namespace is not exclusively inside an owned block', 'conflict');
  }
  // A descendant header would bind to an array element instead of a named table.
  if (parsed.statements.some((statement) => statement.kind === 'array-table' && prefix(statement.path, CROSS_REVIEW_TABLE))) {
    return failure('detent namespace uses an incompatible array table', 'conflict');
  }
  return { text, parsed, block };
}

/** Plans bytes only. A plan is neither native authority nor permission to delete a file. */
export function planCodexConfig(input: Input): ConfigPlan {
  if (input.tracked) return failure('project Codex config is tracked', 'conflict');
  if (!Object.values(input.pin).every(validPath)) return failure('pin paths must be absolute, unambiguous file paths');
  if (input.namespace === 'unknown') return failure('project namespace has no verified native proof');
  const { history } = input;
  if (history?.verifiedRevision === null && history.revokedAt === null) {
    return failure('checkout history has no verified receipt or revocation cutoff');
  }
  if (input.mode === 'setup' && history && history.revokedAt !== null
    && (history.verifiedRevision === null || history.verifiedRevision <= history.revokedAt)) {
    return failure('checkout restoration requires fresh consent after revocation');
  }
  const inspected = inspectConfig(input.current);
  if ('kind' in inspected) return inspected;
  const { text, parsed, block } = inspected;
  if (block === null) {
    if (input.ownedBlockHash !== null || input.namespace === 'detent') return failure('previously owned config block is missing');
    if (input.mode === 'revoke') return result(input.current, input.current === null ? null : text, null);
    const next = fragment(input.pin);
    return result(input.current, append(text, next), next);
  }
  if (input.namespace !== 'detent') return failure('owned config namespace has no matching native proof');
  if (input.ownedBlockHash === null || !/^[a-f0-9]{64}$/u.test(input.ownedBlockHash)) return failure('owned config block has no protected receipt');
  const inside = parsed.statements.filter((statement) => statement.start >= block.start && statement.end <= block.end);
  if (inside.some((statement) => !inNamespace(statement)) || inside[0]?.kind !== 'table' || !samePath(inside[0].path, ['mcp_servers', 'detent'])) {
    return failure('owned config fragment cannot be safely separated');
  }
  const approvalPath = [...CROSS_REVIEW_TABLE, 'approval_mode'];
  const approval = inside.find((statement) => statement.kind === 'assignment' && samePath(statement.path, approvalPath));
  if (approval && (approval.value?.kind !== 'string' || approval.value.value !== 'approve' || approval.valueEnd !== approval.value.end)) {
    return failure('owned approval was removed or changed; fresh consent is required');
  }
  if (!approval && input.mode === 'setup') return failure('owned approval was removed or changed; fresh consent is required');
  const matches = sha256(Buffer.from(block.text)) === input.ownedBlockHash;
  if (!matches) {
    // A prior exact receipt can also prove a single, already-completed removal.
    const table = inside.find((statement) => statement.kind === 'table' && samePath(statement.path, CROSS_REVIEW_TABLE));
    const newline = table && text.slice(table.start, table.end).endsWith('\r\n') ? '\r\n' : '\n';
    const restored = table ? text.slice(block.start, table.end) + GRANT + newline + text.slice(table.end, block.end) : null;
    if (input.mode === 'revoke' && !approval && restored !== null && sha256(Buffer.from(restored)) === input.ownedBlockHash) return result(input.current, text, block.text);
    return failure('owned config block differs from its protected receipt');
  }
  if (input.mode === 'revoke') {
    if (!approval) return result(input.current, text, block.text);
    // Keep any inline comment byte-for-byte. Otherwise remove just this assignment line.
    const removeStart = approval.comment ? approval.keyStart as number : approval.start;
    const removeEnd = approval.comment ? approval.valueEnd as number : approval.end;
    const next = text.slice(0, removeStart) + text.slice(removeEnd);
    return result(input.current, next, next.slice(block.start, block.end - (removeEnd - removeStart)));
  }
  const edits: { start: number; end: number; value: string }[] = [];
  for (const [key, value] of Object.entries(fields(input.pin))) {
    const statement = inside.find((entry) => entry.kind === 'assignment' && entry.path.length === 3 && entry.path[2] === key);
    if (!statement?.value || statement.valueEnd === undefined) return failure('owned server fields are incomplete or ambiguous');
    const start = statement.value.start;
    const end = statement.valueEnd;
    if (parsed.comments.some((comment) => comment.start >= start && comment.start < end)) {
      return failure('owned server values contain comments that cannot be safely rewritten');
    }
    edits.push({ start, end, value });
  }
  let next = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) next = next.slice(0, edit.start) + edit.value + next.slice(edit.end);
  const difference = next.length - text.length;
  return result(input.current, next, next.slice(block.start, block.end + difference));
}

type RestorationInput = Pick<Input, 'current' | 'namespace' | 'tracked'> & {
  /** From the previous verified checkout receipt and its pinned runtime generation. */
  previous: { ownedBlockHash: string; pin: ServerPin };
};

export type LocalCodexConfigInput = Omit<Input, 'namespace'>;
export type LocalCodexConfigRestorationInput = Omit<RestorationInput, 'namespace'>;
export type LocalCodexConfigArchiveInput = {
  current: Buffer | null;
  tracked: boolean;
  archive: CheckoutCleanup;
  paths: Pick<ServerPin, 'entrypoint' | 'registration'>;
};

/** Proposes an exact restoration. The trusted caller needs fresh consent for the returned diff. */
export function planCodexConfigRestoration(input: RestorationInput): ConfigPlan {
  const { previous, ...observed } = input;
  return planOwnedConfigRestoration({ ...observed, ownership: previous });
}

/** Proposes from protected canceled ownership, never a verified receipt. The
 * caller independently derives paths from the archive's exact generation and
 * binding, obtains fresh approval for this diff and verifies after publication. */
export function planCodexConfigFromArchive(input: Pick<Input, 'current' | 'namespace' | 'tracked'> & {
  archive: CheckoutCleanup; paths: Pick<ServerPin, 'entrypoint' | 'registration'>;
}): ConfigPlan {
  const { archive, paths, current, namespace, tracked } = input;
  return planOwnedConfigRestoration({ current, namespace, tracked,
    ownership: { ownedBlockHash: archive.ownedBlockHash, pin: {
      node: archive.pin.nodeExecutable, entrypoint: paths.entrypoint, registration: paths.registration,
    } } });
}

// Shared byte proof only. Neither entry point turns ownership into approval or
// marks a canceled fragment verified.
function planOwnedConfigRestoration(input: Pick<Input, 'current' | 'namespace' | 'tracked'> & {
  ownership: { ownedBlockHash: string; pin: ServerPin };
}): ConfigPlan {
  const { current, namespace, ownership, tracked } = input;
  if (tracked) return failure('project Codex config is tracked', 'conflict');
  if (namespace !== 'absent' && namespace !== 'detent') return failure('project namespace has no verified native proof');
  if (!/^[a-f0-9]{64}$/u.test(ownership.ownedBlockHash) || !Object.values(ownership.pin).every(validPath)) {
    return failure('restoration requires protected block ownership and its exact pin');
  }
  const inspected = inspectConfig(current);
  if ('kind' in inspected) return inspected;
  const { text, parsed, block } = inspected;
  const matchesOwnedBlock = (fragment: string): boolean => sha256(fragment) === ownership.ownedBlockHash;
  if (block === null) {
    if (namespace !== 'absent') return failure('removed block requires an absent native namespace');
    const lf = fragment(ownership.pin);
    const restored = [lf, lf.replaceAll('\n', '\r\n')].find(matchesOwnedBlock);
    if (restored === undefined) return failure('previous owned block cannot be reconstructed from its pin');
    return result(current, append(text, restored), restored);
  }
  if (namespace !== 'detent') return failure('owned config namespace has no matching native proof');

  const inside = parsed.statements.filter(statement => statement.start >= block.start && statement.end <= block.end);
  const serverPath = ['mcp_servers', 'detent'];
  const table = inside.find(statement => statement.kind === 'table' && samePath(statement.path, CROSS_REVIEW_TABLE));
  const grant = inside.find(statement => statement.kind === 'assignment' && samePath(statement.path, [...CROSS_REVIEW_TABLE, 'approval_mode']));
  const managed = Object.entries(fields(ownership.pin));
  if (!table || inside[0]?.kind !== 'table' || !samePath(inside[0].path, serverPath) || inside.length !== managed.length + 2 + Number(grant !== undefined)
    || managed.some(([key, value]) => !inside.some(statement => statement.kind === 'assignment'
      && samePath(statement.path, [...serverPath, key]) && statement.value !== undefined && text.slice(statement.value.start, statement.valueEnd) === value))) {
    return failure('previous pinned server cannot be established inside the owned block');
  }

  let restored: string;
  if (!grant) {
    const newline = text.slice(table.start, table.end).endsWith('\r\n') ? '\r\n' : '\n';
    restored = text.slice(block.start, table.end) + GRANT + newline + text.slice(table.end, block.end);
  } else {
    const value = grant.value;
    if (!value || grant.valueEnd !== value.end || (value.text !== '"prompt"' && value.text !== '"approve"')) {
      return failure('owned approval change cannot be reversed exactly');
    }
    restored = text.slice(block.start, value.start) + '"approve"' + text.slice(value.end, block.end);
  }
  if (!matchesOwnedBlock(restored)) return failure('restored block differs from its protected ownership proof');
  return result(current, text.slice(0, block.start) + restored + text.slice(block.end), restored);
}

function localSource(plan: ConfigPlan): LocalConfigPlan {
  return { ...plan, source: 'local-file' };
}

function localNamespace(current: Buffer | null): ConfigFailure | Input['namespace'] {
  const inspected = inspectConfig(current);
  if ('kind' in inspected) return inspected;
  return inspected.block === null ? 'absent' : 'detent';
}

/** Plans from the project file's exact bytes. Local provenance is not native
 * proof, post-write verification, or authority to bypass protected history. */
export function planLocalCodexConfig(input: LocalCodexConfigInput): LocalConfigPlan {
  if (input.tracked) return localSource(failure('project Codex config is tracked', 'conflict'));
  const namespace = localNamespace(input.current);
  if (typeof namespace !== 'string') return localSource(namespace);
  return localSource(planCodexConfig({ ...input, namespace }));
}

/** Proposes exact prior bytes for a caller that will obtain fresh consent. */
export function planLocalCodexConfigRestoration(input: LocalCodexConfigRestorationInput): LocalConfigPlan {
  if (input.tracked) return localSource(failure('project Codex config is tracked', 'conflict'));
  const namespace = localNamespace(input.current);
  if (typeof namespace !== 'string') return localSource(namespace);
  return localSource(planCodexConfigRestoration({ ...input, namespace }));
}

/** Archive ownership is sufficient only to reconstruct and compare the exact
 * prior fragment; it is not promoted to a verified receipt. */
export function planLocalCodexConfigFromArchive(input: LocalCodexConfigArchiveInput): LocalConfigPlan {
  if (input.tracked) return localSource(failure('project Codex config is tracked', 'conflict'));
  const namespace = localNamespace(input.current);
  if (typeof namespace !== 'string') return localSource(namespace);
  return localSource(planCodexConfigFromArchive({ ...input, namespace }));
}

/** The caller must still check the actual Git index and effective check-ignore result. */
export function planConfigIgnore(current: Buffer | null): ConfigPlan {
  const text = decode(current);
  if (text === null) return failure('ignore must be valid UTF-8 without a BOM');
  const comments: Token[] = [];
  let offset = 0;
  for (const line of text.split(/(?<=\n)/u)) {
    const body = line.replace(/\r?\n$/u, '');
    comments.push({ kind: 'comment', text: body.trim(), start: offset, end: offset + body.length });
    offset += line.length;
  }
  let block: Block | null;
  try { block = findBlock(text, comments, IGNORE_BEGIN, IGNORE_END); }
  catch { return failure('ignore managed markers are ambiguous', 'conflict'); }
  const desired = `${IGNORE_BEGIN}\n/.codex/config.toml\n${IGNORE_END}\n`;
  if (block !== null) {
    if (block.text.replaceAll('\r\n', '\n') !== desired) return failure('ignore managed block was edited', 'conflict');
    return result(current, text, block.text);
  }
  return result(current, append(text, desired), desired);
}
