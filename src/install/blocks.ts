// The constitution block in CLAUDE.md / AGENTS.md and the author line of `detent-cross-review`
// (spec, «Шаблон конституції», «Установка»). Pure text in, text out.
import type { Target } from './args.js';

export const BLOCK_BEGIN = '<!-- detent:constitution v1 begin — edit outside these markers; `npx -y @ysilvestrov/detent install` rewrites this block -->';
export const BLOCK_END = '<!-- detent:constitution end -->';

// Added as the last line inside the block only for a target where Superpowers is not seen
// (spec, «Скіли» → `detent-dev-cycle`).
export const DEV_CYCLE_LINE = 'Without Superpowers, start any behaviour change with `detent-dev-cycle`';

export const AUTHOR_BEGIN = '<!-- detent:author begin -->';
export const AUTHOR_END = '<!-- detent:author end -->';

// The author line `.agents/` copies of `detent-cross-review` get (spec, «Установка»). The source
// in `skills/` carries the Claude line, because the Claude plugin reads `skills/` as is.
export const AGENTS_AUTHOR_LINE =
  'You are Codex or Antigravity: pass --author codex in Codex and --author agy in Antigravity on a Gemini model; if Antigravity runs you on a Claude model, pass --author claude, because the rule is about the model family that wrote the work.';

// Any version of the begin marker is recognised, so a later version can still replace a v1 block.
const BEGIN_RE = /^<!-- detent:constitution v\d+ begin\b.*-->$/;

export type FoundBlock =
  | { kind: 'none' }
  // `start`/`end`: the whole block, from the start of the begin line to past the end line's
  // terminator. `inner`: the text strictly between the two marker lines.
  | { kind: 'one'; start: number; end: number; inner: string }
  | { kind: 'broken'; reason: string };

interface Line { start: number; end: number; text: string }

// Lines with their offsets; `end` is past the line terminator, `text` has no \r or \n.
function lines(text: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl + 1;
    out.push({ start, end, text: text.slice(start, nl === -1 ? end : nl).replace(/\r$/, '') });
    start = end;
  }
  return out;
}

// A marker counts only as a line of its own (surrounding blanks allowed).
export function findBlock(text: string): FoundBlock {
  const all = lines(text);
  const begins = all.filter((l) => BEGIN_RE.test(l.text.trim()));
  const ends = all.filter((l) => l.text.trim() === BLOCK_END);
  if (begins.length === 0 && ends.length === 0) return { kind: 'none' };
  if (begins.length === 1 && ends.length === 0) return { kind: 'broken', reason: 'a begin marker without an end marker' };
  if (begins.length === 0 && ends.length === 1) return { kind: 'broken', reason: 'an end marker without a begin marker' };
  if (begins.length !== 1 || ends.length !== 1) {
    return { kind: 'broken', reason: `${begins.length} begin and ${ends.length} end markers: expected one pair` };
  }
  const b = begins[0] as Line;
  const e = ends[0] as Line;
  if (e.start < b.start) return { kind: 'broken', reason: 'the end marker comes before the begin marker' };
  return { kind: 'one', start: b.start, end: e.end, inner: text.slice(b.end, e.start) };
}

const toLF = (text: string) => text.replace(/\r\n/g, '\n');

// The inner text of the block: the constitution, then the dev-cycle line as its own paragraph
// when asked for. LF, ends with exactly one newline.
export function blockInner(constitution: string, devCycleLine: boolean): string {
  const body = toLF(constitution).replace(/\s+$/, '') + '\n';
  return devCycleLine ? `${body}\n${DEV_CYCLE_LINE}\n` : body;
}

// The whole block, markers included, ending with a newline.
export function renderBlock(inner: string): string {
  return `${BLOCK_BEGIN}\n${inner}${BLOCK_END}\n`;
}

// Replaces the found block; every byte outside it stays as it was.
export function replaceBlock(text: string, found: { start: number; end: number }, block: string): string {
  return text.slice(0, found.start) + block + text.slice(found.end);
}

// Appends the block at the end, with a blank line before it unless the file already ends with
// one. An empty file gets the block alone.
export function appendBlock(text: string, block: string): string {
  if (text === '') return block;
  const lf = toLF(text);
  if (lf.endsWith('\n\n')) return text + block;
  if (lf.endsWith('\n')) return `${text}\n${block}`;
  return `${text}\n\n${block}`;
}

// Replaces what lies between the author markers with `line`. A text without the markers is
// returned as is; a broken pair is a defect of the shipped skill and throws.
export function replaceAuthorLine(text: string, line: string): string {
  const begins = text.split(AUTHOR_BEGIN).length - 1;
  const ends = text.split(AUTHOR_END).length - 1;
  if (begins === 0 && ends === 0) return text;
  const b = text.indexOf(AUTHOR_BEGIN);
  const e = text.indexOf(AUTHOR_END);
  if (begins !== 1 || ends !== 1 || e < b) throw new Error('detent:author markers must form exactly one pair');
  return `${text.slice(0, b)}${AUTHOR_BEGIN}\n${line}\n${text.slice(e)}`;
}

// Source fragments are Claude/plugin instructions. The shared agents bundle replaces only
// these named fragments, keeping Codex's tool protocol separate from Antigravity's CLI.
const CODEX_REF_DEFAULTS = 'Use requested refs unchanged in Codex MCP arguments: a requested spec commit goes in `revision`, and requested code refs go in `base` and `head`. Only unspecified revision/head default to `HEAD`; unspecified base defaults to `baseBranch` from `detent.json`. These examples are defaults, not fixed refs.';

const CODEX_MCP_ROUTING = `Codex CLI, Desktop, and IDE use the shared project MCP grant. Call the tool when available.
If the tool is missing, pause the review. Have the operator run setup in this checkout with
\`detent install --agents --hosts codex-cli\` for CLI or
\`detent install --agents --hosts codex-desktop\` for Desktop. For IDE, use one of those supported
setup routes for the shared project grant. The readiness target covers the selected CLI or Desktop
context. IDE readiness remains unverified. After successful setup, refresh the requesting client:
start a new Codex session in the same checkout. If the tool is still missing, report that it is
unavailable. If access is denied, respect the host decision and report the reason to the operator.
In both cases, leave the review pending. No shell fallback (including Node or npx) and no automatic
paid retry.`;

const AGENTS_RUN_TEXT: Readonly<Record<string, string>> = {
  author: `<!-- detent:author begin -->
In Codex, declare author:"codex" in the MCP arguments below.
In Antigravity on a Gemini model, pass --author agy; on a Claude model, pass --author claude.
The author identifies the model family that wrote the work, not the host application.
<!-- detent:author end -->`,
  review: `### Codex (CLI, Desktop, and IDE)

Call the single tool \`cross_review\` on server \`detent\`. Default examples when no refs are requested:

- Spec: \`{author:"codex",kind:"spec",path,revision:"HEAD"}\`, with the committed spec's repository-relative path.
- Code: \`{author:"codex",kind:"code",base,head:"HEAD"}\`, with base defaulting to \`baseBranch\` in \`detent.json\`.

${CODEX_REF_DEFAULTS}

${CODEX_MCP_ROUTING}

### Antigravity (CLI only)

\`\`\`
npx -y @ysilvestrov/detent cross-review --author <id>
npx -y @ysilvestrov/detent cross-review --author <id> --spec <file>
\`\`\`

Use --author agy on Gemini or --author claude on Claude. Run in the background and wait for
completion (up to 15 minutes). For reviewer selection, pass --author and omit --reviewer. The CLI
chooses an eligible reviewer of another family and falls back when one fails. Progress, errors and \`Report: <path>\`
go to stderr. Take the marker after \`PR marker: \` or \`Spec marker: \` from stdout.
These background, stderr and exit-code instructions apply only to Antigravity's CLI.`,
  protocol: `## Results by host

### Codex MCP

For status=completed, take the marker and report from the completed response, then triage as
above. Completed means a valid report was received; findings still need decisions.
Coverage status diff-only means a changed file's full text did not fit the 1 MiB payload: the
reviewer saw only its diff hunks, so checks needing the whole file are not-verified. The marker
then ends with (diff-only: N); tell the human the review was partial for those files.
For failed or needs-action, report the reason to the human without inventing a successful marker.
No automatic paid retry: after timeout, abort, cancellation, disconnect or uncertain transport,
the provider outcome may be indeterminate and billing may continue. Ask the human for an explicit
retry before starting another paid review. No shell fallback after any MCP result.

### Antigravity CLI exit codes

- **0**: reviewed; triage as above.
- **5**: all eligible reviewers failed or one timed out (timeout stops the chain). Copy the
  printed failed marker as is and explicitly tell the human why the review failed. It does not
  block the PR or spec; the ordinary review remains the gate.
- **2**: usage/configuration error; no review or marker. Fix the cause and run again.
- **3**: nested review (\`CROSS_REVIEW_ACTIVE=1\`); do not run a review from inside a review.`,
  spec: `7. **Commit, then cross-review.** In Codex, call \`cross_review\` on server \`detent\` with
   \`{author:"codex",kind:"spec",path,revision:"HEAD"}\`, where path is the committed spec's
   repository-relative path. Take the marker and report from the completed response.
   ${CODEX_REF_DEFAULTS}
   ${CODEX_MCP_ROUTING.replaceAll('\n', '\n   ')}
   Follow \`detent-cross-review\` for failures.
   In Antigravity, run \`npx -y @ysilvestrov/detent cross-review --author <id> --spec <file>\`
   per \`detent-cross-review\` (--author agy on Gemini, --author claude on Claude).
   Fix or reject each finding with a reason. Put the returned \`Spec-review:\` line in the header
   (fill in fixed / rejected) and the decision table in the last section. Set the status to
   "awaiting approval", commit, and hand the spec to the owner. If review failed, tell the owner.`,
  constitution: `6. **The reviewer is not the author.** Before a PR, and before a spec goes to the owner, a model
   of another family reviews it. In Codex, use \`cross_review\` on server \`detent\`: spec arguments
   \`{author:"codex",kind:"spec",path,revision:"HEAD"}\`; code arguments
   \`{author:"codex",kind:"code",base,head:"HEAD"}\`, with base defaulting to \`baseBranch\` in \`detent.json\`.
   ${CODEX_REF_DEFAULTS}
   ${CODEX_MCP_ROUTING.replaceAll('\n', '\n   ')}
   Take the marker and report from the completed response.
   In Antigravity, use \`npx -y @ysilvestrov/detent cross-review --author <id>\` (add
   \`--spec <file>\` for a spec), --author agy on Gemini or --author claude on Claude.
   The protocol is in \`detent-cross-review\`. CI's \`detent pr-review\` complements this review;
   the rule of another family applies only to cross-review.`,
  'spec-marker': `In Codex, take the \`Spec-review:\` marker and report from the completed response of server
\`detent\` tool \`cross_review\` with \`{author:"codex",kind:"spec",path,revision:"HEAD"}\`.
${CODEX_REF_DEFAULTS}
In Antigravity, the marker is printed by
\`npx -y @ysilvestrov/detent cross-review --author <id> --spec <file>\` (--author agy on Gemini,
--author claude on Claude). Fill in \`<f>\` and \`<r>\`. Copy a CLI failure marker as is;
an MCP failed/needs-action response is not a successful marker. Follow \`detent-cross-review\`
for setup and failures; Codex has no shell fallback or automatic paid retry.`,
  'spec-review': `After the probes and before the owner reads the spec, obtain a review by another model family
per \`detent-cross-review\`. In Codex, use server \`detent\` tool \`cross_review\` with
\`{author:"codex",kind:"spec",path,revision:"HEAD"}\`; take the marker and report from the
completed response.
${CODEX_REF_DEFAULTS}
In Antigravity, run
\`npx -y @ysilvestrov/detent cross-review --author <id> --spec <file>\` (--author agy on Gemini,
--author claude on Claude); its background/exit-code protocol applies only to CLI.
${CODEX_MCP_ROUTING}

The spec must be committed: the review is bound to the SHA. Once per spec; amendments after
approval do not rerun it.

Handle every finding: fix or reject it with a reason. An accepted reinvention finding changes
the design; a rejected one gives a "Considered the standard" line in the owner section.
A reviewer failure does not block the spec; explicitly tell the owner why it failed.`,
};

// Paired markers occupy whole lines. Validate even Claude's unchanged source: a broken shipped
// fragment must fail planning before any target can be written. Independent pairs may repeat.
export function renderRunText(text: string, target: Target): string {
  const pairs: { key: string; start: number; end: number }[] = [];
  let open: { key: string; start: number } | undefined;
  for (const line of lines(text)) {
    const marker = line.text.trim();
    if (!/^<!--\s*detent:run(?=\s|-->|$)/.test(marker)) continue;
    const match = /^<!-- detent:run ([a-z][a-z-]*) (begin|end) -->$/.exec(marker);
    const key = match?.[1];
    if (key === undefined || !Object.hasOwn(AGENTS_RUN_TEXT, key)) {
      throw new Error(`detent:run: malformed or unknown marker: ${marker}`);
    }
    if (match?.[2] === 'begin') {
      if (open !== undefined) throw new Error('detent:run: nested or crossed markers');
      open = { key, start: line.end };
    } else {
      if (open === undefined || open.key !== key) throw new Error('detent:run: unpaired or crossed end marker');
      pairs.push({ key, start: open.start, end: line.start });
      open = undefined;
    }
  }
  if (open !== undefined) throw new Error(`detent:run: missing end marker for ${open.key}`);
  if (target === 'claude') return text;
  let result = text;
  for (const pair of pairs.reverse()) {
    result = result.slice(0, pair.start) + AGENTS_RUN_TEXT[pair.key] + '\n' + result.slice(pair.end);
  }
  return result;
}
