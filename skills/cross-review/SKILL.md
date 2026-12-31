---
name: detent-cross-review
description: Use when a design spec is committed and about to go to the owner, when the gate is green, the branch is rebased and a PR is about to be opened, or when the review in CI (detent pr-review) has posted findings on an open PR.
---

# Cross-review: the reviewer is not the author

A model of another family reviews the work before the owner sees it. Detent picks the reviewer
and checks that its model family differs from yours; you tell it who you are.

## Who you are

<!-- detent:run author begin -->
<!-- detent:author begin -->
You are Claude: pass --author claude.
<!-- detent:author end -->
<!-- detent:run author end -->

## When

- **A spec**: it is committed and is about to go to the owner for approval.
- **A PR**: the gate is green, the branch is rebased on `baseBranch` from `detent.json`, the
  working tree is clean, and the PR is about to be opened.

Once per PR or spec. Not after fixes in an open PR, not after amendments to an approved spec.

`detent pr-review` in CI does not replace this review: it complements it on every push.

A PR that changes only documentation is not reviewed: put `Cross-review: skipped (docs-only)` in
its description.

## Run

<!-- detent:run review begin -->
```
npx -y @ysilvestrov/detent cross-review --author <id>                # the branch against baseBranch
npx -y @ysilvestrov/detent cross-review --author <id> --spec <file>  # a committed spec
```

- Run it **in the background** and wait for it to finish. A review takes up to 15 minutes, and
  agents cut foreground commands off earlier (Claude Code at 10 minutes).
- Pass only `--author`. Never pass `--reviewer`: with it there is no fallback, and without it the
  CLI itself moves on to the next reviewer of another family when one fails.
- Progress, errors and the path of the reviewer's report (`Report: <path>`, inside `tmpDir`) go to
  stderr. The marker is the single stdout line: take the text after `PR marker: ` or
  `Spec marker: `.
<!-- detent:run review end -->

If `agy` fails with `unknown model "<m>"`, its pinned model is gone: set `models.agy` in
`detent.json` (`agy models` lists the ids it takes) and run again, still with `--author` only.

## Triage

Read the report. Handle each finding as a review comment: fix it, or reject it with a reason.
Never apply a finding blindly.

Then fill in `<f> fixed, <r> rejected` in the marker and record the decisions in a table, written
in the `language` from `detent.json`:

- **PR**: the marker (`Cross-review: …`) and the decision table go into the PR description.
- **Spec**: the marker (`Spec-review: …`) goes into the spec's header, the decision table into its
  spec review section (format in the `detent-design-spec` skill, `spec-format.md`).

The report is not committed, so the table is the only trace of the review.

<!-- detent:run protocol begin -->
## Exit codes

- **0**: reviewed. Triage as above.
- **5**: every eligible reviewer failed, or one timed out (a timeout stops the chain). The marker
  `failed (…)` is still printed: put it in the PR description or the spec header as is. It does
  not block the PR or the spec; the ordinary review stays the gate. **Tell the human explicitly in
  your message** that the cross-review failed and why, not only in the marker: in a project
  without review on GitHub there will be no other pair of eyes.
- **2**: a usage or configuration error (dirty tree; for a spec, a dirty spec, `detent.json` or
  `.detent/prompts/review-spec.md`; empty diff, a spec not in `HEAD` or outside `specsDir`, no
  eligible reviewer in `reviewers`, unreadable `detent.json`, wrong flags). No review was attempted and no marker is printed. Fix the cause and run again; this is not a
  reviewer failure.
- **3**: a nested run: you are inside a review yourself (`CROSS_REVIEW_ACTIVE=1`). Do not run the
  review from there; this is not a reviewer failure either.
<!-- detent:run protocol end -->

## The CI review loop: three reviews, then the human

Applies to the reviews `detent pr-review` posts on an open PR, not to `cross-review`. Check each
finding against the code: fix it, or reject it with a reason. After each review, add a line and a
decision table to the PR description, in the `language` from `detent.json`; keep the line itself
literal:

`CI review <k> @ <sha7>: <n> new, <f> fixed, <r> rejected`

`<sha7>` is the commit the review was made for; a review whose commit already has a line is handled,
do not count it again. `k` grows with the first review and with each one that follows a push with
fixes. A review after a bare rebase or a re-run repeats the previous `k`. A new session takes `k` from
the last line.

**Stop** when review 3 or a later one shows an open P0/P1 that you confirm against the current code,
new or old. Check the old ones too: the review's notes do not tell whether a fix worked, and a
finding fixed elsewhere can stay "carried from an earlier push". A finding you rejected with a reason
or one that is already fixed does not stop you, and neither does a P2.

When you stop, do not fix and do not push. Record the review in the PR description, with these
findings as open. Show the human the findings by review, say what they have in common, recommend one
option, and wait:

1. **Back to the spec**: the approach is in doubt. Revise the spec through the full cycle; a PR of
   the light path has no spec, so it starts the full cycle. If the work goes on in the same PR after
   the spec is approved, add the line `CI review: count restarted` and count only the lines after
   it. A new PR starts its own count.
2. **Accept the findings**: list them in the PR description as known. The human merges.
