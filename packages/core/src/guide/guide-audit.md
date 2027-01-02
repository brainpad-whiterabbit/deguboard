---
description: Once every ticket of a deguboard Iteration is done, and before release, reviews the whole repository by viewpoint with subagents (documents and implementation, tests, architecture, README, dependencies, config files). Shows the findings in a table and, after approval, files them as tickets. The review does not change files. With --deep (only when a human asks), reviews the whole repository regardless of the diff, adding accumulated duplication, features and settings that finished their role, and the safety of its own code. Use when asked「リリースの前に見直して」「リポジトリ全体を見直して」「リポジトリ全体を深く見直して」.
argument-hint: "[Iteration] [--deep]"
---

# Audit (audit)

After all tickets of an Iteration are done, and before release, reviews the whole repository by viewpoint, and after approval files the findings as tickets. The review does not change files. What is found becomes tickets, which are fixed through a plan and PRs. The form and writing of the tickets follow `dg guide import`.

## Deciding the target

- Iteration (`s3`): the place to put the tickets to fix, and the unit for deciding whether the review is finished (the audit checkpoint is recorded on it). The range reviewed is always the whole repository. An Epic is not a target
- No target given: suggests the active Iteration and asks to confirm it. If there is none, asks which one. If the answer is to review without deciding a target, the findings are filed without putting them anywhere
- If the target still has tickets that are neither done nor abandoned, confirm whether the review may start
- `--deep` is an option, not a target. With `--deep`, follow the "Deep review (`--deep`)" section

Below, the target's ID is written as `<S>`.

## Audit steps

1. **Read the state**: after `dg --json --actor agent sync`, read the target (`iteration show <S>`) and the tickets filed by the previous review (those whose label starts with `audit-`; find them with `ticket list --label`). From the repository's rules (the agent instructions such as CLAUDE.md or AGENTS.md, README, development docs), take the documents that are the sources of truth, the check commands, and any additions or removals to the viewpoints. From the tag of the previous release (`git tag --sort=-creatordate`), decide the range to look at first (what changed after it). Then do the "Done tickets on an unmerged branch" section of `dg guide release`, and when it finds any, tell the human before going on (no answer is needed): their changes are not on config's `git.base_branch`, and the review does not see the ones on a branch other than `<base>` of step 2
2. **Make a temporary worktree**: look at the branch that holds the work of `<S>` (below `<base>`): `base` of `iteration show <S>` when the target has one, since its tickets were merged there (when dg created that branch and step 1 found it merged, or the branch is gone, use `git.base_branch`); otherwise config's `git.base_branch` (`{{git.base_branch}}`). After `git fetch {{sh:git.remote}} <base>`, run `git worktree add --detach {{sh:worktree.root}}/audit-<S> {{sh:git.remote}}/<base>` (when the code has no remote, skip the fetch and use the local `<base>`). If it remains, remove it with `git worktree remove --force` before making it. Then run the install, build, and whole check steps that the rules write, in this order, only once. Do not stop on failure
   - **When the board verifies the audit scene**: run `dg --json --actor agent gate audit <S>` first, before making the worktree (in a flow, it is the first of `commands` of `dg flow next`; without a flow, run it and read its `detail`: it says when nothing is assigned). When a verification is assigned, it is the whole check of this step: dg runs it on the tip of `<base>` in a worktree of its own, and remembers a passing result. Do not run the rules' whole check by hand as well, and skip the "Whole check" bullet below. Note its `detail` as the result. While it does not pass, the audit checkpoints (`dg checkpoint audit <S>`, with and without `--enter`) are refused, so tell the human what failed and ask whether to go on reviewing anyway or stop and have it fixed first; do not pass the checkpoint some other way. If `<base>` moves before step 8, the checkpoint is refused again: run the command again on the new tip
   - **Build**: when the install step already builds, do not run the build step again
   - **Whole check**: skip it only when the same command already passed on the same content. A ticket's `verify_runs` (`ticket list --iteration <S>`, or `ticket list` without a target) records each verification that `dg pr ready` or `dg pr merge` (`dg ready` or `dg merge` when `review.mode` is `local`) ran and that passed: its `scene`, `name`, `command` (the words of the command that ran), `commit`, and when (`at`). Use a record only when its `command` is, word for word, the whole check that the rules name: a record of any other command, such as a narrower check that chooses its tests from the changed files, is not a result of the whole check, whatever its `name` or `scene`. When there is such a record, and `git rev-parse "<commit>^{tree}"` for its commit gives the same tree as `git rev-parse "{{dq:git.remote}}/<base>^{tree}"` (the local `<base>` when the code has no remote), use that result. The commits themselves differ after a squash merge, so compare the trees. In every other case, run the whole check once: no record has that command, no tree is the same, or the commit is not in this clone and cannot be compared
   - **Results**: note the result of each step, and the last part of the output on failure. For a skipped whole check, note that it was skipped and the result used instead (passed, with the ticket, `command`, `commit`, and `at`). These notes are the results of the checks that the Tests viewpoint reads, and step 10 reports a skipped whole check too
3. **Decide the viewpoints**: apply the rules' decisions to the "Viewpoints" section below. For a viewpoint whose target is not in the repository, skip it and give the reason
4. **Review by viewpoint with subagents**: run them side by side, as in the "Delegating to subagents" section below
5. **Collect and match**: merge findings of the same target and the same mismatch across viewpoints into one. As in the "Not repeating the same findings" section below, remove those already handled, or make them `ticket update` proposals. Do not bring the contents of the files read into the session running this step
6. **Show the table of findings**: in the table below, in order of severity from high to low. Put low-severity findings into one line per viewpoint. Above the table, list again the done tickets that step 1 found, and say which of them the review did not see. Handling is one of "File", "`ticket update <ID>`", or "Do not fix (reason)"

   | #   | Viewpoint | Severity | Target | Finding | Where | Handling |
   | --- | --------- | -------- | ------ | ------- | ----- | -------- |

7. **Get approval**: ask once, with multiple selection (`#`), which rows to reflect (include "Do not reflect"). Write nothing until approval is obtained. When there are no findings, show that and ask once whether to record the audit as passed
8. **Pass the checkpoint** (when there is a target `<S>`; a review without a target has none): once the human answered step 7 (also with "Do not reflect"), and before filing, run `dg --json --actor agent checkpoint audit <S> --approved-by human`. It records on the Iteration that the audit saw the tickets done so far, so that `dg flow next` goes on to release, and asks for the audit again only when other tickets are merged after it (see `dg checkpoint --help`). The Workflow's `flow.audit` judges it, and it follows the approval rule of `dg guide overview` (the human's answer to step 7 is the approval). In a flow, `checkpoint` of `dg flow next` gives the command in the form that fits the board. If the human stopped at the table ("Stop here"), do not run it, and file nothing
9. **Reflect**: file the approved rows by the steps of `dg guide import` (see the "Filing tickets" section below). For overlapping tickets, add the findings as the "Filing tickets" section says
10. **Clean up and report the result**: remove the worktree with `git worktree remove {{sh:worktree.root}}/audit-<S>` (also when stopped). If it cannot be removed, show the changed files from `git -C <path> status --short` in the result, then remove it with `--force`. Report the viewpoints reviewed and skipped, the whole check when step 2 skipped it (with the result used instead), the tickets filed, the findings not fixed, and the done tickets that step 1 found (the release steps ask what to do with them)

Running the review (subagents, read-only commands, the temporary worktree) proceeds without waiting for approval. Approval is asked only once, in step 7.

## Viewpoints

| Viewpoint                    | What to check                                                                                                                                                                                                          |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Documents and implementation | Mismatches between the sources of truth and the implementation. Decided work with neither an implementation nor a follow-up ticket. The length and organization of ADRs (for filing, see the "Filing tickets" section) |
| Tests                        | Missing tests for the specs and acceptance criteria, flaky tests, skips without a reason, failures of the checks in step 2. Tests the diff added that only check what existing tests or snapshots check (look only in the diff) |
| Architecture                 | Violations of the structure, dependency direction, or code conventions in the rules. Unused code, duplicated processing                                                                                                |
| README                       | Whether the steps, commands, and options for users match the current implementation. Broken links                                                                                                                      |
| Dependencies                 | Known vulnerabilities; dependencies that are far behind, stopped being updated, or unused; missing license notices                                                                                                     |
| Config files                 | Inconsistencies among the settings of packages, builds, lint, type checks, and tool versions; unused settings; settings that differ from what the rules write                                                          |

The specifics of each viewpoint (the documents to read and the check commands) are read from the rules and are not written here. Look first at what changed since the previous release.

## Delegating to subagents

Start one subagent for each viewpoint, and run them side by side. This session only collects, matches, makes the table, asks for approval, and files tickets.

- **What to pass**: the viewpoint and what to check (the table above and the specifics from the rules), the location of the rules, the path of the temporary worktree, and the range to look at first (for example `git diff <tag>..{{sh:git.remote}}/<base>`). For the test viewpoint, also pass the results of the checks noted in step 2
- **What it may do**: read files in the temporary worktree, and run read-only commands that write no generated files (audit, individual lint or type checks, and so on)
- **What it must not do**: install dependencies, rebuild, run the whole check, or delete generated files (they share one worktree, so they would break each other). Fix files. Write with `dg`
- **What it returns**: for each finding, the target (file and line), both sides of the mismatch, the basis (the output or the place in the document), a severity proposal, and a fix proposal. If there are no findings, the range it looked at

## Deep review (`--deep`)

Use `--deep` only when a human asks for it (`/dgaudit --deep`, or "review the whole repository deeply"). The flow of `dg guide all` never starts it. The audit steps above apply, with these changes:

- **Target**: the Iteration may be omitted. Without one, go on without asking, as a review without a target (no checkpoint in step 8; worktree `audit-deep`), and in the next step recommend planning the filed `audit` tickets by their IDs and do not offer Release. With one, it also serves as the usual audit of `<S>`, and step 8 records the checkpoint
- **Range**: apply each viewpoint to the whole repository, regardless of the diff (the Tests row's "only in the diff" too). Pass no range to look at first
- **Viewpoints**: the six above, and these three, one subagent each. Words given with the call (such as "only safety") narrow the viewpoints; give a one-line reason for each one left out
  - **Accumulated duplication**: read through the largest files and the files that grew most often (`git log --numstat`), tests included, for processing, tests, and documents that say the same thing twice
  - **Features and settings that finished their role**: those with little sign of use, or that other features already cover, which still add branches and documents
  - **Safety of the repository's own code**: values that come from outside, running commands, and handling secrets
- **Proposals to remove**: give what protects in their place (another test, a check, or a feature) and who is in trouble once they are gone. Do not file a feature whose use the repository cannot tell; ask the human about it in the table
- **Report**: every subagent returns the range it looked at, also with findings. In step 10, report the range seen and the range not seen (with the reason)

## Not repeating the same findings

- **Unfinished tickets**: if a ticket with the same target and the same mismatch exists, do not file it. Make it a `ticket update` proposal, or remove it
- **done tickets**: remove a finding only when a done ticket handled both the same target and the same mismatch (the same file with another mismatch is not handled). If it came back after being fixed, file it as new, and write the original ticket in the body
- **Items not to fix because of the intended design**: put them under "Do not fix", and propose filing a ticket that holds the intent in tests or comments (do not add it to an ADR; show it in tests or comments). The next review reads it from the tests or comments and removes it

## Severity and where to put it

| Severity | Applies to          | priority |
| -------- | ------------------- | -------- |
| High     | {{priority.high}}   | high     |
| Medium   | {{priority.medium}} | medium   |
| Low      | {{priority.low}}    | low      |

The place suggested for a finding is the target (fixed before release). Only findings that need a design decision, wait for something outside, cannot be fixed in one PR, or fit another theme are suggested to be left out of the target (unassigned), with the reason given.

## Filing tickets

- Attach the label `audit-<S>` (for example `audit-s3`). If the review was done without a target, use `audit`. With a target, write `<S>` in `iteration`
- Tickets with the label `audit-<S>` are the audit's own fixes: `dg flow next` does not offer them as assignment candidates, and merging them does not ask for another audit of `<S>` (whether `<S>` is audited is read from the audit checkpoint of step 8, not from this label). Do not add or remove this label except when filing by this procedure
- File a mismatch between an ADR's details and the implementation with the title "Remove ADR details" (with the ADR number). Keep the decision as it is, and move the details to code, tests, and help
- When an ADR has grown long (roughly 8,000 characters as a guideline), an ADR is no longer needed, or decisions on the same theme are scattered, file with the title "Split and organize ADRs". Gather into one ticket: splitting, merging, deleting, deleting details, matching against the implementation, and listing the decisions that can move to tests or lint
- For a finding that goes into an existing unfinished ticket, read the ticket with `ticket show <ID>` first, then add the finding as an acceptance item with `ticket update <ID> --acceptance` (`--acceptance` replaces the whole acceptance criteria section, so give the existing items and the new one) or in the body (`--body` replaces the whole body, so give the existing text and the addition)
- Write each filed ticket's `## References` as the "How to write a good ticket" section of `dg guide import` says. The files the finding's fix is expected to change (its "Where") are the estimate to write
- In the summary, write the viewpoint, the target, and both sides of the mismatch. Do not decide which side to match (decide it in planning)
- A defect that a merged ticket's change caused (wrong behavior, or document drift that should have been fixed in that change) gets `origin` and `origin_cause`, as the "Origin of a defect" section of `dg guide import` says. Drift from before the change gets neither

{{choices}}

## Choosing the next step

After showing the result (also when there were no findings), ask with the following choices.

- **Make a plan** (recommended when something was filed for the target): plan the target's todos by the steps of `dg guide plan` (if a Skill is available, `/dgplan <S>`)
- **Release** (recommended when nothing was filed): release and close by the steps of `dg guide release` (if a Skill is available, `/dgrelease <S>`)
- **Stop here**
