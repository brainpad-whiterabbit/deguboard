---
description: Advances the tickets of an approved Plan, starting with the ones that can be started. Claims a ticket, implements it, checks its acceptance criteria, and takes it to a PR. Work that needs no PR goes to done. Use when asked「p3 を進めて」「計画を再開して」「t12 を進めて」. For several tickets with no Plan, make a plan with dgplan first.
argument-hint: "<Plan ID|ticket ID> [--gate-high|--gate-low|--gate-free]"
---

# Work (work)

Advances tickets through implementation and review to ready PRs, merges them after human approval, and cleans up after the merge. `dg next` decides the steps and their order. This guide describes only how to do each step.

When config's `review.mode` is `local` (current setting: `{{review.mode}}`), no PR is used: the work branch takes the PR's place, `dg ready <id>` takes the place of `dg pr ready`, and `dg merge <id>` that of `dg pr merge`. dg refuses `dg pr ready` and `dg pr merge` there, so do not run them, and make no PR with `gh pr create`. Each step below says where it differs.

The tickets of an approved Plan are advanced in parallel when two or more of them in `ready` can be started and subagents can be started (`dg guide parallel` is the default). A single ticket, or a Plan with only one ready ticket, is advanced one at a time by the steps below.

## Deciding the target

- Plan ID (`p3`): following "Following the Plan" below. When `ready` of `plan show` has two or more tickets and subagents can be started, advance them in parallel (see the opening of this guide), and the steps below apply to each ticket
- Ticket ID: advance that ticket. If it is in an open Plan (`plan` of `ticket show`), follow that Plan
- No target given: suggest an approved Plan from `plan list --status open`, and confirm. If there is none, suggest making a plan with `dg guide plan`
- `--gate-high`, `--gate-low`, `--gate-free`: the quality gate level for the target tickets. See "Gate level" below

## Flow

1. If a level was given, follow "Gate level" first. Call `dg --json --actor agent next <id> --reserve`, and do one of the `kind` steps. `--reserve` reserves the ticket for this session before the claim, so that another session of yours does not start it; pass it on every `next` of a ticket you advance, and leave it out when you only look at a ticket. Do the `commands` in order. If there is a `brief`, paste it to a subagent (you may add a location for temporary files after it). If `model` is not empty, start the subagent with that model (`null` means the parent's model). A research subagent with no mark uses the calling agent's `models.<agent>.light`, or `models.light` if that is empty (the parent's model if both are empty). After finishing, call `next` again
2. The parent's step for each `kind`:
   - `implement`: do the claim in `commands` (with `--no-run`: the hook opens the Run of the subagent asked with the mark; with the approval flag it carries, as "Approval to start" of "Before and after claim" says), and follow "Before and after claim". Claim creates the worktree of the work branch, and returns its location in `worktree` (the default is `{{worktree.root}}/<branch name>`); for a promote ticket it creates none (see "Before and after claim"). Pass the text, and when it returns, do "Receive the implementation result". See "Who implements and fixes" below
   - `review`: start the reviewer by the "Starting the review (parent)" section of `dg guide review` (the text includes the "Review" steps)
   - `fix`: follow the "Fix loop (parent)" section of `dg guide review`, and pass the text with `brief <id> --role fix` (the text includes the "Fix findings" steps and, from the review record, the heavy findings, the light findings about the wording of acceptance criteria, and the light findings handed over with `run handoff` because a human asked for them; the other light findings stay in the PR body, or with `review.mode: local`, where there is no PR, in the report to a human)
   - `merge_base`: base has moved on since the work branch last took it in, so follow "Merging base in before ready" below. It comes before `ready`, at the high and low levels
   - `ready`: put the PR out by the "How to finish" section of `dg guide review`. When config's `review.mode` is `local`, `commands` give `dg --json --actor agent ready <id>` instead, which judges the same gate and moves the ticket to review itself (no `sync` follows); if it returns `GATE_FAILED`, do not move it with `ticket move`, and follow `detail`
   - `wait_merge`: the PR waits for its merge. Do not stop for it while other tickets of `ready` can advance (see "Following the Plan"). When nothing is left to start or wait for, follow "Merging after approval" below
   - `wait_human`: tell a human the `ask_human` (it is in the "How to finish" section of `dg guide review`; for a todo ticket whose Iteration claim would refuse, it gives the ways out, and you run the one a human chooses), and do not wait for the answer: advance the other tickets of `ready` meanwhile. A decision that needs approval is asked as approval, and only that stops the flow. For review findings from a human, follow the "Fix loop (parent)" section of `dg guide review`
   - `wait_deps`: wait, and advance another ticket of `ready` of `plan show`
   - `wait_session`: another session of yours reserved the ticket or its Plan and is advancing it, so no step is returned. Leave the ticket to that session, and advance another ticket of `ready`. Take it over, as the sentence in `commands` says, only when that session has stopped or a human told you to
   - `done`: clean up by the steps of `dg guide done`

For `wait_merge`, `wait_human`, `wait_deps`, and `wait_session` with no Plan, there is no other ticket of `ready` to advance meanwhile. Then go to "Choosing the next step" below and ask with its choices instead.

## Merging base in before ready

The parent does the `merge_base` step itself, in the worktree of the work branch (`worktree` of `ticket show`). It opens no Run. The whole check of `dg pr ready` then runs on a commit the merge can use ("Base" in the "Quality gate" section of `dg guide review`).

1. Confirm that the worktree has no uncommitted changes and is at the pushed tip, and merge base as `commands` gives it (`git merge --no-ff <base> -m "<message>"`; `dg next` has just fetched base). Give the merge commit's message with `-m`, written by the repository's convention: with no terminal, git does not ask and uses its default message
2. When the merge is made with no conflict, push the work branch and call `next` again. A merge commit that only brings base in keeps the review, so the step is then `ready`
3. When the merge stops on a conflict, run `git merge --abort`, and do not resolve it yourself: a merge resolved by hand does not keep the review, so it goes to a fix. Ask a subagent with the mark of the fix step in `commands` and the text of `brief <id> --role fix`, adding that it is to merge base into the work branch, resolve the conflict, and push ("Who implements and fixes" below says who fixes). When it returns, call `next` again: at high it returns `review` for the new tip, and at low `ready`. When the fix failed or did not return, or `next` returns `merge_base` again after it, do not merge again: follow "Fix failed or did not return" in the "How to finish" section of `dg guide review` (report to a human)

## Merging after approval

The Workflow's review → done boundary judges the merge, and the merge follows the approval rule of `dg guide overview`. The steps below are for a merge that needs approval: the agent then merges a PR only after a human approves that merge. In a flow that a human started with `--auto`, a PR that meets the quality gate is merged without asking, with `dg pr merge <id> --auto`, only where `approval.auto_ok` of the work stage says so (see `dg guide all`).

1. Run the `dg --json --actor agent gate <id> --for merge` in `commands` of `wait_merge`. If it does not pass, ask by the "Merging without meeting the gate" section of `dg guide review` instead (a human's approval overrides every unmet condition except `pr`, `mergeable`, `head`, and `base`; when `base` is unmet, merge base into the work branch, push, and judge again before asking)
2. Ask a human whether to merge, with the choices "Merge" and "Not yet" (the `ask_human` of `wait_merge`). Ask about the PRs that wait together in one question, and show each PR's number and ticket
3. Only for a PR whose merge the human approved, run `dg --json --actor agent pr merge <id> --approved-by human` (`human` is the user who approved; it records who approved as a comment on the PR). Leave out `--method` and `--delete-branch`, so that config decides them. Then clean up by the steps of `dg guide done`
4. When the human declines, or does not answer, do not merge: leave the PR waiting, and do not ask about it again until the human brings it up or something about the PR changes. Never pass `--approved-by` for a merge that no human approved

When config's `review.mode` is `local` (no PR), the same steps apply to the work branch, and `dg pr merge` is refused: in step 3 run the `dg --json --actor agent merge <id> --approved-by human` that `commands` of `wait_merge` give (in a flow started with `--auto`, `dg merge <id> --auto` under the same rule), then `dg --json --actor agent sync`, which moves the ticket to done. `dg merge` deletes the work branch and its worktree when `merge.delete_branch` is true, so call it from the main worktree. If it stops because the push of the base branch was refused, the merge and its record stand: follow `detail`, and run `dg merge <id>` again, which only pushes and cleans up. If it is refused with `REJECTED` because config's `merge.base_methods` gives `merge` or `rebase` for the ticket's base, do not go around it (do not edit config and do not merge with git yourself): tell a person what `error.detail` says (a human changes the entry with `dg config set`).

## Who implements and fixes

- **When dg hooks reach the session** (an agent with hooks, such as Claude Code, where `dg hooks check` passes): always ask a subagent for `implement` and `fix` with the `brief` and the mark, even when `model` is `null` (the parent's model) and even for a small fix. The parent does not implement or fix it itself. In such a session only a subagent asked with the mark has a Run: an agent's claim opens no Run (without `--no-run` it also warns how to ask with the mark), and an agent's `run start` is refused. A Run the parent opens itself cannot count the time it waited, counts the parent's long context in its usage, and looks running while the parent waits for a human, so it cannot be compared with the Runs of subagents
- **When no dg hook reaches the session** (an agent without hooks, or `ticket claim --no-run` and `brief` warn that no hook has reached it): the mark opens no Run, so the parent may implement or fix it itself. Remove `--no-run` from the claim (keep the approval flag it carries) and do "Implement" below (claim opens the implementation Run). For the Run, follow the "When the parent opens the Run itself" section of `dg guide run`
- Work that needs no PR (`--without-branch`) is done by the parent (see "Work that needs no PR"). When dg hooks reach the session, it keeps no Run

## Gate level

- **Setting it**: when the command gave `--gate-<level>`, before the first `next` of each target ticket, compare the level with `gate` of `ticket show` (no `gate` is high). Only when it differs: to raise it, run `dg --json --actor agent ticket update <id> --gate <level>` without asking; to lower it (high → low → free), ask the human to run `dg ticket update <id> --gate <level>` and wait, because only a human can lower the level and dg refuses the agent's call. With no level given, keep the ticket's own level
- **Flow per level**: `next` follows the level. high (the default): implement → review → fix → `ready` → merge. low: implement → `ready` → merge, with no review or fix loop, and `dg gate` still runs the checks. At high and low, `merge_base` comes before `ready` when base has moved on. free: implement → `ready` → merge, with neither the review nor the checks. For low and free, do not start a reviewer (`brief <id> --role review` warns). The conditions per level are in the "Quality gate" section of `dg guide review`

## Before and after claim

- If the assignee (`assignee` of `ticket show`) is another user, avoid the ticket
- **Approval to start**: the Workflow's todo → in_progress boundary judges the claim, and the claim follows the approval rule of `dg guide overview`: run the claim as `commands` of `next` gives it. What counts as a human's approval to start: a human's instruction to advance the ticket or its Plan, and a human's approval of the Plan that includes it. When the claim carries `--approved-by human` and none of these holds, ask a human before you claim. Claiming again for a fix is not judged
- When `lint.require_iteration` is true (current setting: `{{lint.require_iteration}}`), claim puts a ticket with no `iteration` into an Iteration. Whatever the setting, claim starts the ticket's planned Iteration when no other Iteration is active, and is refused (`REJECTED`) when another is active or the Iteration is closed. When the ticket's base comes from its Epic or Iteration and that branch is missing, claim creates and pushes it, and says so in `warnings` and `base_created` (see `ticket claim --help`). When claim is refused (`REJECTED`) because that base cannot be created, do not go around it: tell a human the reason and what `error.detail` says (create the branch by hand, or change the base of the Epic or Iteration). Claim creates the worktree of the work branch (for every claim with a branch, except a promote ticket's) and runs config's `worktree.setup` (the preparation commands) in it. For how the Iteration is chosen, see `ticket claim --help`. If `warnings` says there is no Iteration to put it in, or that several are planned so none was chosen, ask a human for the Iteration (going on without one causes `lint_iteration_missing`). If it says that the worktree could not be created, or that a preparation command stopped, make the worktree by hand at the place the warning shows (when `worktree` is null; the default is `{{worktree.root}}/<branch name>`), and run the preparation commands the warning shows by hand. Keep going with the work
- A ticket in progress or in review must be in the active Iteration, so claim (and `ticket move` into in_progress or review) is rejected with `REJECTED` when the ticket's Iteration is planned while another Iteration is active, or is closed. `--override` does not pass it. Do not go around it: tell a human the ways out that the message gives (move the ticket into the active Iteration, or close the active one), and advance another ticket of `ready` meanwhile
- The preparation commands can take several minutes, and claim does not return until they finish (limit: 10 minutes). If that is longer than the caller's limit (such as the default 2 minutes of an agent's Bash), lengthen the time you give the claim. If it is cut off midway, the claim (and the implementation Run, when the claim opened one) remain, but no warning appears. Run config's `worktree.setup` by hand in the worktree
- **Branch name**: dg records the work branch as `<id>-<value>` (for example `t12-fix-login`), so that the ticket's branch can be found by its ID. Give `--branch` only the value: short English words for the content, in lowercase letters, digits, and hyphens, up to 50 characters (no `/`, so no `feat/` in front). A value that already starts with the ticket's own ID and a hyphen, or that is only the ticket's own ID (`t12`), is used as is, and one that starts with another ticket's ID is rejected. Without `--branch`, the name is `<id>-<slug of the title>` when the title is ASCII only, and `<id>` otherwise. When config's `git.label_prefixes` gives the ticket a prefix by label, dg puts it in front and records `<prefix>/<id>-<value>` (for example `hotfix/t12-fix-login`); do not write the prefix in the value
- **Promote ticket** (a ticket with `promote`, which merges one long-lived branch into another): claim records `promote.from` as its branch, creates no worktree (`worktree` is null; do not make one by hand), and takes no `--branch` (a usage error), so claim as `commands` of `next` gives it. The check of the quality gate needs no worktree from you (see `ticket claim --help` and `gate --help`)
- On `CLAIM_LOST`, go to another ticket. On `BRANCH_IN_USE`, change the `--branch` value and claim again (a promote ticket has no value to change: tell a human which ticket uses the branch, as the message says)

## Implement (up to a draft PR)

The implementer works within the scope and approach of `plan` in `next`, and does the following.

1. Before you push, run `dg --json --actor agent gate <id> --only check` and confirm it passes (the check before the review, on the latest commit: config's `actions.pre_review_test` when it is set, and the gate's own check when it is not or when only light paths changed. The whole check `actions.test` runs at `dg pr ready`, or at `dg ready` when config's `review.mode` is `local`. `dg gate --help` says which check runs). While you work, run the narrower tests that the repository's conventions name (such as the tests for the files you changed). A ticket whose `gate` is free does not need the check (format the changes as the repository's conventions say)
2. Read again the sources of truth for the sections touched (requirements, README, code comments). In the same PR, fix the documents of promises, procedures, and conventions that this PR changed. Report stale documents from before that this PR did not change, without fixing them. If the PR changed a decision, also rewrite the body of that decision's ADR (if there is one) directly in the same PR (keep the number). Delete the details of an ADR that this PR made wrong. Requirements state only promises, so do not add details to them (the sources of details are help, code, and tests)
3. Make a PR with `gh pr create --draft --base <base>`, where `<base>` is the ticket's base branch: `base` of `dg ticket show`, which the text of `dg brief` names, or config's `git.base_branch` (current setting: `{{git.base_branch}}`) for a ticket with no `base` recorded. Without `--base`, GitHub points the PR at the repository's default branch, and `dg pr ready` refuses a PR whose base is not the ticket's. In the body, write the ticket ID (`t12`), the acceptance criteria that could not be met and why, and the sources you read again and the places you fixed. When config's `review.mode` is `local` (current setting: `{{review.mode}}`), make no PR: commit on the work branch, push it when the code has a remote, and write what the PR body would hold in the report instead
4. Report only the acceptance criteria that you confirmed as met by the deliverable or tests (the parent attaches the marks)

## Receive the implementation result

When it returns, compare the result with `acceptance` of `ticket show`, and attach with `dg --json --actor agent ticket check <id> <numbers...>` only the items you confirmed (items that could not be attached get their reasons in the PR body and the report). Record the PR number with `dg --json --actor agent ticket update <id> --pr <number>`. Do not have the drift from before that was reported fixed. Keep it in the PR body, as material for the Iteration review (`dg guide audit`). If details of an ADR that this PR made wrong remain, have them fixed before recording. After recording, go back to `next`.

When config's `review.mode` is `local`, there is no PR number to record: the implementation Run that closed with success hands the work branch to the review (`commands` of `next` say so). Confirm that the work branch has the implementer's commits (pushed when the code has a remote), and go back to `next`. There is no PR body, so keep the reported items (criteria that could not be met, the drift from before) for the report to a human with the result of `dg ready`.

## Following the Plan

Follow the order and contents of the approved Plan (`dg guide plan`).

- Before starting, run `dg --json --actor agent plan show <p> --reserve`, and add `--reserve` each time you read `plan show` again while advancing the Plan. It reserves the Plan and its tickets for this session, so that another session of yours does not claim them. If the call is rejected because another session of yours is advancing the Plan, do not start: tell the human, and take the Plan over with `--take-over` only when that session has stopped or the human told you to
- If `pending_approval` is true, do not start. Ask a human for approval. A Plan awaiting approval is not reserved, so run `plan show <p> --reserve` again once it is approved
- The tickets that can be started are `ready` of `plan show`, in the Plan's order (todo, with no waits). `next` of `plan show` is the first of them. `waiting` is the party to wait for. `after` is not checked by claim, so keep it yourself (when several tickets advance at the same time, see `dg guide parallel`)
- The scope (`scope`) and approach (`approach`) appear in `plan` of `next`. Before you widen the scope or change the approach, confirm with a human
- After a PR is put out (with `review.mode: local`, after `dg ready`), read `plan show` again, and advance what is in `ready`. When all tickets of the Plan are finished, do the "Closing a Plan" section of `dg guide done`

## Work that needs no PR

Work that does not change repository files (data maintenance, checks, research) makes no branch and no PR. It goes to done without relying on reconcile. (`next` assumes a PR, so do not use it.)

1. `dg --json --actor agent ticket claim <id> --without-branch` (when dg hooks reach the session, the claim opens no Run and warns so, and the work keeps no Run: go on; when no dg hook reaches it, claim opens a Run). `next` gives no command here, so the claim follows the approval rule of `dg guide overview`: pass `--approved-by human` when a human instructed or approved starting the ticket (what counts is in "Approval to start" of "Before and after claim"). Treat `warnings` as in "Before and after claim"
2. Confirm the acceptance criteria one item at a time, and attach with `ticket check` only the items that are met
3. When all of them are attached, `dg --json --actor agent ticket move <id> done`. The Workflow's review → done boundary judges the move, which follows the approval rule of `dg guide overview`: when a human instructed or approved finishing this ticket, add `--approved-by human`. The boundary's `requires` on branch and PR facts do not apply to a ticket started with `--without-branch`. If items that cannot be attached remain, `ticket move <id> review`, and report the remaining items and reasons to a human (a human sets done)
4. If you need to change repository files midway, record it with `ticket update <id> --branch <short-english-words>` (the name is built as in "Before and after claim"), and move to the flow above. When the branch is no longer needed, use `--branch none`

## Status

- Advance `status` yourself only from in_progress to review. done is set by reconcile (merge). Run `ticket move <id> done` only when reconcile does not advance it, or when a human has instructed it; a human's instruction is the approval, so pass `--approved-by human` (for the limits, and for a move refused because the PR is not merged, see `dg guide overview`)
- To stop implementing, run `dg --json --actor agent ticket unclaim <id>` (the ticket goes back to todo. For how Runs are handled, see `dg guide run`)
- If you find other work midway, do not mix it into this ticket. Propose filing it with `dg guide import`

{{choices}}

## Choosing the next step

After you open a PR (with `review.mode: local`, after the implementation is handed over; and also after finishing work that needs no PR), read `plan show` again when the target is in a Plan, and advance what is in `ready` by these steps. A ticket with no Plan goes straight to the choices below. Do not wait for the merge, and do not ask after each PR. Ask a human only when approval is needed, or when `ready` is empty and no subagent is running (nothing is left to start or wait for). Then ask with the following choices.

- **Merge** (when PRs, or work branches with `review.mode: local`, wait for their merge and meet the quality gate): asking with this choice is the question of "Merging after approval". When chosen, merge the approved ones by its step 3
- **Mark it done**: if a PR was merged, clean up by the steps of `dg guide done` (if a Skill is available, `/dgdone <ID>`)
- **Stop here**: the Plan waits for merges and for humans. After each merge, `dg guide done`, and then advance the Plan again (if a Skill is available, `/dgwork <p>`)
