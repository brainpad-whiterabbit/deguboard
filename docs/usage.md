# Usage details

English | [日本語](usage.ja.md)

This page covers the things people do that the [README](../README.md) leaves out. The details of each command are in `dg <command> --help`, the steps for agents are in `dg guide <topic>`, and the promises are in [requirements.md](requirements.md) (written in Japanese), which is the source of truth; this page does not copy them.

## Skills

The Skills are for Claude Code. Say the request in plain words, or type the command. The command column shows an example; the arguments are described in the Skill's `argument-hint` and in `dg guide <topic>`. For agents without the Skills, use the plain-text form of Ask Agent.

| Skill       | What it does                                                                                                                                                 | Example request                             | Command                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- | ----------------------- |
| `dgimport`  | Turns a conversation, a plan, or a design document into tickets, after approval                                                                              | "Turn this discussion into tickets"         | `/dgimport`             |
| `dgassign`  | Puts tickets into an Iteration or an Epic, after approval                                                                                                    | "Assign these tickets to a sprint"          | `/dgassign s3`          |
| `dgcheck`   | Finds mismatches among tickets, Epics, Iterations, and Plans, and fixes them                                                                                 | "Check the tickets of s3"                   | `/dgcheck s3`           |
| `dgplan`    | Decides the order of tickets and records it in a Plan awaiting approval                                                                                      | "Plan the tickets of s3"                    | `/dgplan s3`            |
| `dgwork`    | Advances an approved Plan through ready PRs, merges after approval, and cleanup (without PRs, see [Work without pull requests](#work-without-pull-requests)) | "Run plan p3"                               | `/dgwork p3`            |
| `dgall`     | Carries an Iteration or tickets from assignment to release in one flow                                                                                       | "Carry s3 through to release automatically" | `/dgall s3 --auto`      |
| `dgaudit`   | Reviews the whole repository by viewpoint before release, and files findings                                                                                 | "Review the repository before the release"  | `/dgaudit s3`           |
| `dgrelease` | Checks that an Iteration is done, prepares the release, and closes the Iteration after asking you                                                            | "Release s3"                                | `/dgrelease s3`         |
| `dgdone`    | Confirms merged tickets are done. dg keeps their branches and worktrees by default, and deletes them only when `merge.delete_branch` is true                 | "t12 is merged, clean it up"                | `/dgdone t12`           |
| `dgretro`   | Looks back on a closed Iteration by the team's perspectives                                                                                                  | "Look back on s3"                           | `/dgretro s3`           |
| `dgchange`  | Carries out one change a human asked for (edit, close, reopen, abandon, undo)                                                                                | "Close s3"                                  | `/dgchange s3 close it` |
| `dgdiscuss` | Settles the open points of tickets, an Epic, or an Iteration with a human                                                                                    | "Let's discuss t12"                         | `/dgdiscuss t12`        |
| `dgstatus`  | Tells where the work on an in-progress ticket is, and why it stopped                                                                                         | "How far has t12 got?"                      | `/dgstatus t12`         |
| `dgexplain` | Explains what a ticket, Epic, or Iteration is about, with text diagrams                                                                                      | "Explain t12"                               | `/dgexplain t12`        |
| `dgconfig`  | Explains the settings and the Workflow, and changes them after you approve before → after                                                                    | "What is commit.mode?"                      | `/dgconfig commit.mode` |

## Hand off everything

In Claude Code, pass an Iteration or tickets such as `/dgall s3 --auto`, and the agent carries on through the stages of the flow to the release (figure 2 in [What it decides](#what-it-decides)). Assignment only decides the Iteration for given tickets that are in none; with an Iteration, the flow advances the tickets already in it and does not offer other todos (use `/dgassign` for that). It does not create tickets for what you want to build, so first turn your ideas into tickets with `/dgimport`.

- `--auto` changes only the decisions whose value in the board's Workflow (`workflow.yaml`) is `ask_unless_auto`: the agent goes ahead with them without asking. Decisions whose value always asks (`always_ask`) still stop and ask you, and those whose value needs no approval go ahead with or without `--auto`. How the defaults are chosen is in [What the values mean](#what-the-values-mean). Some operations are only for a person (`human_only`): the agent cannot run them even with your approval, so it gives you the command and waits. `dg workflow show` gives the value of each item, and how to change them is in [Workflow](#workflow).
- With the Workflow that `dg init` writes, `/dgall` asks you before it enters the audit and the release at all, and with `--auto` it enters them without asking (the entry checkpoint in [What it decides](#what-it-decides)). The row `flow.<stage>.enter` of `dg workflow show` gives the value in effect for each stage.
- When a PR that passed the quality gate needs your approval to merge, the agent tells you in plain text as soon as it can be merged, and goes on with the other tickets. Reply that you approve, and the agent merges it at once (your approval is recorded on the PR); it does not merge without your approval. It asks you with choices only when nothing else is left to advance, about the PRs that still wait. The value of the review → done boundary in the [Workflow](#workflow) decides whether a merge needs your approval: the agent merges without asking when the value needs no approval, or when it is `ask_unless_auto` and you started the flow with `--auto`. For a PR that does not meet the gate, the agent always shows the unmet conditions and asks whether to merge it anyway. Your approval overrides the unmet conditions, but not the ones that no approval overrides, which `dg gate --help` lists.
- After `dg pr merge` merges a PR, and when `dg sync` moves a merged ticket to done, dg fast-forwards your local base branch to the tip it fetched from the remote, so you do not need `git pull`. When that is not a fast-forward (for example, the local base has unpushed commits), it changes nothing and warns you with the command to do it by hand. To stop it, run `dg config set merge.update_base false` (add `--local` to stop it only for yourself).
- You can follow the progress on the Board. Click the Plan's row in the band to open the dependency graph.
- For agents other than Claude Code, ask them to "read `dg guide all` and carry on to the end with `--auto`."

## Review the whole repository deeply

The audit before each release looks first at what changed since the previous release. To review the whole repository regardless of the changes, ask for `/dgaudit --deep` ("Review the whole repository deeply"). Besides the usual viewpoints, it looks for duplication that has built up (tests included), features and settings that no longer earn their place, and the safety of the repository's own code. Add words to narrow it, such as `/dgaudit --deep only safety`. Without an Iteration, it starts without asking and does not count as the audit of an Iteration; with one, such as `/dgaudit s3 --deep`, it also serves as that Iteration's audit. `/dgall` never starts it. It reports which parts it looked at and which it did not, and asks you before filing the removal of a feature whose use it cannot tell.

## Quality gate levels

The conditions checked before a PR becomes ready or is merged depend on the ticket's gate level (`gate`).

| Gate level       | Conditions checked                                                          |
| ---------------- | --------------------------------------------------------------------------- |
| `high` (default) | Everything, including an independent review                                 |
| `low`            | Everything except the review and the limit on fix rounds (checks still run) |
| `free`           | Only that the PR is open (and, at merge, that it does not conflict)         |

Set the level in the ticket details or with `dg ticket update <id> --gate <level>`. Passing `--gate-high`, `--gate-low`, or `--gate-free` to `/dgall` or `/dgwork` gives the level for the target tickets (without them, each ticket keeps its own level). Raising a level is applied at once. Lowering a level (high → low → free) can only be done by a person: dg rejects an agent's call, so the flow asks you to run `dg ticket update <id> --gate <level>` for each ticket and waits. The details of the conditions are in `dg gate --help`.

The table above is for a board that uses GitHub pull requests (`review.mode: pr` in the config, the default). Without pull requests, see [Work without pull requests](#work-without-pull-requests).

## Choose what the quality gate runs

The quality gate runs a verification (whatever your repository's command checks: format, lint, types, tests) at three scenes: before the review (`dg gate <id> --only verify`, which the agent runs before it pushes), before a PR becomes ready, and before a merge. Give each command a name in the settings, and point each scene at a name in the Workflow.

```yaml
# config.yaml: dg config set verify.related mise,run,verify:related
verify:
  related: [mise, run, verify:related]
  fast: [mise, run, verify:fast]
```

```yaml
# workflow.yaml: dg workflow set
verify:
  pre_review: related
  ready: fast
  merge: fast
```

A command is an argument array and runs without a shell. The Workflow holds only names, never a command. `dg workflow set` refuses a name that the settings do not have, so write the settings first, and `dg config unset` refuses to remove a name while a scene points at it. Scenes that point at the same name share one run for a commit: in the example, `dg pr merge` does not run `fast` again on the commit that `dg pr ready` verified. A name that no scene points at runs nowhere.

A scene left out of the Workflow follows `actions.*` in the settings, as on a board written before `verify`: `actions.test`, or `actions.pre_review_test` before the review, or the lighter `actions.light_test` when only files under `actions.light_paths` changed. A scene with a name runs only that name's command, with no lighter replacement. A scene with neither passes the condition without running anything. In the output of `dg gate` the condition is named `verify`. It was `check` before, and `--only check` still works. The details are in `dg gate --help`.

**Update every `dg` before you write `verify`.** dg v2.6.0 and earlier does not read it and gives no error. It keeps running what `actions.*` says, so when `actions.test` is empty its gate passes without running anything, and a `workflow.yaml` it rewrites loses `verify`. Update the CLI and the VS Code extension of everyone who works on the board first, then write `verify`, and remove `actions.*` only after that.

## Work without pull requests

With `review.mode: local` in the config, the board uses no pull requests, so GitHub and `gh` are not needed. `dg gate` judges the latest commit of the work branch without the conditions on a PR (that it is open, and its head), and before a merge it checks on your machine that the commit merges into the base branch with no conflict (so `free` judges only that). `dg pr ready` and `dg pr merge` are refused (`REJECTED`). Instead, `dg ready <id>` judges the same gate and moves the ticket to review, and `dg merge <id>` judges the same gate and asks for the same approval as `dg pr merge`, squashes the work branch into the base branch on your machine, records the merge on the ticket (the squash commit, who approved it, and the conditions an approval overrode), and pushes the base branch when the code has a remote; `dg sync` then moves the ticket to done. The Skills follow the same path on such a board: the agent commits on the work branch instead of opening a PR, and advances it with `dg ready` and `dg merge`. `dg merge` always squashes; `merge.method` applies only to `dg pr merge`.

## Choose a branching strategy

dg has two branching modes, chosen by `git.branching.mode`. Each ticket records its base branch when it is claimed (from the ticket itself, its Epic, its Iteration, or `git.base_branch`, in this order). With `github-flow` (the default), that is all. With `feature`, the tickets of each Epic or each Iteration (`git.branching.unit`: `epic` or `iteration`) gather on a branch named `<ID>-<value>`, such as `e3-login`, the same form as a ticket's work branch (`t12-fix-login`): when no base is written, the first claim that cuts a work branch names the branch (`--feature-branch <short English words>`; without it the name is the ID alone, `e3`), writes that name as the base of the Epic or the Iteration, and creates the branch from `git.base_branch`. `dg init --branching <mode>` writes the settings of a mode into the config of a new board:

| Mode                    | Settings it writes                                                                 | How the work goes                                                                                                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-flow` (default) | `git.base_branch: main`                                                            | Work branches are cut from `main` and merged into it. The same as `dg init` without `--branching`.                                                                                            |
| `feature`               | `git.base_branch: main`, `git.branching.mode: feature`, `git.branching.unit: epic` | Work branches are cut from the feature branch of the ticket's Epic (`e3-login`) and merged into it. `--unit iteration` makes one branch per Iteration. A ticket outside the unit uses `main`. |

- `main` in the table is `git.base_branch`, which `dg init --base-branch <branch>` chooses. Without `--base-branch`, `dg init` writes `main`; when neither your clone nor the code's remote has a branch named `main`, it writes the remote's default branch (such as `master`) and names it in a warning. When it cannot read one (no remote, or a repository with no commits yet), or that branch is the one for the kanban data, it writes `main` and the warning tells you what to do before the first claim: set the branch with `dg config set git.base_branch <branch>`, or make the first commit.
- **When the base branch does not exist at the claim**, the result depends on where the base comes from:
  - From `git.base_branch` or the ticket itself: the claim succeeds with a warning, but cuts no work branch or worktree. The warning tells you what to fix, and to unclaim and claim again.
  - From the Epic or the Iteration (feature branches included): the claim creates the branch from `git.base_branch`. When it cannot, for example because the branch of `git.base_branch` does not exist either or the remote cannot be reached, the claim is refused and the ticket is not started. The error tells you what to fix before you claim again.
- Until `dg` is on your PATH, run the command through the launcher that the extension installs, from the repository folder: `~/.local/share/deguboard/dg init --branching <mode>`.
- To change the mode or its values later, run `dg config branching set <mode>`, such as `dg config branching set feature --unit iteration` (`--dry-run` shows before and after without writing), or choose the mode in the [Settings screen](#settings-screen). A value you leave out stays as it is.
- **Use a branch name of your own**: write it as the base before the first claim, such as `dg epic update e3 --base feature/login` (or `dg iteration update <id> --base <branch>`). Any branch name works, and the first claim creates the branch if the remote does not have it. A branch that is already there counts as yours: dg uses it, but neither suggests merging it nor checks it when you close the Epic or the Iteration.
- **Merge the feature branch**: a feature branch that dg created is merged into `git.base_branch` by a promote ticket. When every ticket of the Epic or the Iteration is done, `dg next` suggests filing it, and you approve the filing.
- **Before a release**: a ticket is done once it is merged into its feature branch, so with `unit: epic`, the done tickets of an Epic are not in the release until the Epic's branch is merged. Before it prepares a release, `/dgrelease` shows you the Epic or Iteration branches that still hold the Iteration's done tickets, and merges the ones you approve. Closing an Iteration does not check the branches of its Epics.
- **Closing**: `dg epic close` and `dg iteration close` are refused while the branch that dg created for that Epic or Iteration has changes that `git.base_branch` does not have, and the error tells you the steps. `dg epic close --force` does not pass this; it only lets you close an Epic that still has unfinished tickets. When dg cannot compare the two branches (for example, the remote cannot be reached), it closes with a warning, so check the branch yourself then.
- **Return to `github-flow`**: changing the mode does not move work already started. The base that a claim wrote on an Epic or an Iteration stays, and later tickets keep gathering there. Finish the tickets already claimed from that branch, merge it with a promote ticket (`dg ticket create "Merge e3-login" --promote-from e3-login --promote-to main` when `dg next` does not suggest one), and only then remove the base with `dg epic update <id> --base none` or `dg iteration update <id> --base none`.
- **Do not remove or change the base before that merge**: the changes stay on the feature branch and never reach `git.base_branch`, and dg no longer suggests merging them or refuses to close. For a branch that dg created, an agent needs your approval to do this, even with `--auto`, and you get a warning. To undo it, write the branch back (`dg epic update e3 --base e3-login`). If you changed the base to another name and a claim has since created that branch, writing `e3-login` back restores neither the suggestion nor the refusal to close, so file the promote ticket for `e3-login` yourself.

Details are in `dg config branching set --help`, `dg ticket claim --help`, and `dg epic close --help`.

### Replace the removed branching settings

Up to v1.14.0, dg also had the presets `git-flow`, `env`, and `trunk-release`, settings that chose a branch by label or by flow, and backport tickets. These are gone. `dg validate` and `dg config show` warn about a removed setting that still has a value; the value has no effect, so remove it with the command in the warning, such as `dg config unset git.promotions`. `git.base_branch` still works as before, so a board based on `develop` stays on `develop`. Tickets already claimed keep their base and their branch name.

| Before                                                              | Now                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git.label_bases`, such as `[hotfix=main]`                          | Give the base on each ticket: `dg ticket create "<title>" --label hotfix --base main`. Tickets filed but not yet claimed need it too, or they start from `git.base_branch`: `dg ticket update <id> --base main`.                                                                                                                                         |
| `git.label_prefixes`, such as `[hotfix=hotfix]`                     | No replacement. A new work branch is always named `<id>-<value>`, so change CI or branch protection rules that match `hotfix/*`.                                                                                                                                                                                                                         |
| `git.promotions`, such as `[develop=main]` or `[main=staging]`      | File a promote ticket each time you want to merge: `dg ticket create "Merge develop into main" --promote-from develop --promote-to main`.                                                                                                                                                                                                                |
| `merge.base_methods`                                                | `merge.method` applies to every base. For one pull request, use `dg pr merge <id> --method merge`. A promote ticket's pull request still goes in with a merge commit. Without pull requests, `dg merge` now squashes into every base, including the ones it used to refuse.                                                                              |
| Backports (`--backport-to`, `--backport-of`)                        | File an ordinary ticket for each target branch: `dg ticket create "Backport t12" --base release/1.x --depends-on t12`, and write in it to bring the change in with `git cherry-pick` of t12's merged commit. A backport declared on a ticket but not yet filed is no longer suggested, so find it with the command below and file it yourself.           |
| The `feature` preset of v1.14.0, with a base you write on each Epic | A base you write works as before, in both modes. When dg creates that branch on the first claim, it is recorded as `base_created`, so the promote suggestion and the check on close apply to it as in `feature` mode; a branch that was already there does not get them. To have dg name and create the branches, run `dg config branching set feature`. |

To find the backports that were declared but never filed, run this once after the upgrade, before you file any (it needs `jq`). A branch in the `backport_to` of a done ticket is not filed yet if no row has that ticket as `backport_of` and that branch as `base`:

```bash
dg --json ticket list | jq -c '.data[] | select(.backport_to or .backport_of) | {id, status, base, backport_to, backport_of}'
```

dg can no longer choose a base or a branch prefix from a label, choose a merge method by base, or suggest merges between long-lived branches other than the ones it created for an Epic or an Iteration, nor can it suggest backports. Decide these yourself, or write them in your agent instructions.

The former `long-lived` mode, which the settings screen and `dg config branching` showed up to v1.14.0 (the `feature` and `trunk-release` presets both read as this mode), is covered by the `merge.base_methods` row and the `feature` row above. Backports were not part of this mode either: see the Backports row.

Without pull requests (`review.mode: local`), `dg merge` squashes every promote ticket, and each squash leaves on the target branch a commit that the source branch does not have. From the second merge of the same two branches on, the gate's `base` condition is unmet (`dg gate --help`), and the merge can conflict again in the places an earlier merge changed. The promote ticket's work branch is the source branch itself, so the target must first be brought into it by a separate ticket based on the source branch, which is merged with a merge commit (`dg next` gives the steps). This is needed also when the target has changes of its own, not only the squash commits. `dg merge` squashes that ticket too, so this needs pull requests: set `review.mode: pr` for the board (`dg config set review.mode pr`), since `dg pr merge` is refused while the board is local. To avoid the problem, use pull requests, and merge that separate ticket with `dg pr merge <id> --method merge`: its merge commit joins the history of the source branch, so the next promote meets `base` with no extra step.

## Workflow

The board's Workflow (`workflow.yaml`) decides who may do what on the board: which Status moves an agent makes on its own, where it must ask you first, what only a person may do, and which stages `--auto` passes without asking. There is one Workflow for the whole board, shared by the team, with no personal override. It is separate from the settings (`config.yaml`). `dg init` writes the default Workflow, and an item left out of the file (or a missing file) takes the default.

### What it decides

**Figure 1.** Status moves (`boundaries`, `exceptions`, `wip`)

![How a ticket's Status moves: the three forward moves, todo to in_progress, in_progress to review, and review to done, are the boundaries, each with requires (the Git facts it needs) and decide (who decides); the moves outside the flow are the exceptions, back, reopen out of done or abandoned, and abandon to abandoned; wip caps the tickets in a column](images/workflow-states.svg)

**Figure 2.** The stages of the flow (`flow`)

![The stages of the flow in order, assign, check, plan, work, audit, release, retro: each stage except work has a key under flow that says who decides there, and the work follows the boundaries; a stage other than plan and work also has an entry checkpoint, where its enter says who decides entering it; stages in flow.skip are passed over; a stage of your own comes after the bundled stage named in its after](images/workflow-flow.svg)

Under `flow`, a bundled stage takes one value, which says who decides at the stage's checkpoint (`release: human_only`), or the two keys `enter` and `decide` (`release: { enter: always_ask, decide: human_only }`). The single value is short for `decide`. `enter` says who decides entering the stage. `assign`, `check`, `audit`, `release`, `retro`, and a stage of your own take it; `plan` and `work` do not, and `dg workflow validate` reports an `enter` written there.

dg v1.10.0 and earlier cannot read an `enter`, so before you write one, update every `dg` that reads the board. `dg workflow show --help` says when dg writes an `enter`.

A stage whose `enter` is not `anyone` has an entry checkpoint. `dg flow next` returns it before the stage's steps, and an agent passes it with `dg checkpoint <stage> --enter` only as the value allows: after you approve, or without asking in a flow you started with `--auto` when the value is `ask_unless_auto`. If you decline, the flow stops there. It does not skip the stage, and a flow started again comes back to the same checkpoint. Once passed, the entry is recorded on the Iteration and is not asked about again until the Iteration is reopened. `dg workflow show` gives the value in effect for each stage.

`states` gives the display names of the five Statuses, which cannot be added or removed. `governance` says who may delete tickets (`delete`), change the team's settings (`config`), change another person's assignee or claim (`reassign`), close or reopen an Epic (`epic`), create tickets (`create`), and change the vocabulary of the labels (`labels`). `verify` says which verification the quality gate runs at each scene (see [Choose what the quality gate runs](#choose-what-the-quality-gate-runs)).

The facts for `requires` are `deps_done` (the tickets it depends on are done), `branch_exists`, `branch_pushed`, `branch_merged`, `pr_open`, `pr_draft`, and `pr_merged`. A `!` in front, such as `!pr_draft`, requires the fact to be false.

When a column is over its `wip`, dg warns and returns first a step that advances the tickets in the columns further along, but it does not refuse a start.

### What the values mean

`decide` and the values under `exceptions`, `flow`, and `governance` take one of the values in figure 3.

**Figure 3.** The values and `--auto`

![What each value means for an agent: under anyone it goes ahead without asking; under ask_unless_auto it asks first, and goes ahead without asking in a flow started with --auto; under always_ask it asks first even with --auto; under human_only it is refused and gives you the command to run; a person goes ahead under every value except agent_only, where a person needs --override and an agent goes ahead](images/workflow-values.svg)

When an agent goes ahead with your approval, dg records you as the approver in the commit message on the data branch (`dg pr ready` and `dg pr merge` record it as a comment on the PR instead). `dg history` shows the message only for the changes to tickets, Epics, and Iterations that it lists. For the others, such as approving a Plan or changing the settings or the Workflow, read `git log` of the data branch. Moves that `dg sync` makes from Git facts count as the agent's side. A person can pass an unmet `requires` with `--override "<reason>"`.

The defaults follow the weight of each operation. An agent makes the moves that are easy to undo on its own. It asks you before the decisions inside the work you asked for, and `--auto` passes these; your instruction to advance a ticket or your approval of its Plan counts as the approval to start it. It always asks before what is hard to undo or decides what to build and what ships, such as filing and assigning tickets, the release, and changing the team's settings. Only what cannot be undone, such as deleting a ticket, is left to a person. The value and the default of each item are in `dg workflow show` (see below).

### Fixed in Core

Some operations are fixed in Core, and `workflow.yaml` cannot loosen them: changing the Workflow itself (`dg workflow set`) always needs a person's approval, uninstalling the hooks, removing deguboard from the clone (`dg uninstall`), and lowering a ticket's gate level can only be done by a person, and merging a PR, or a work branch with `dg merge` on a board that uses no PR (`review.mode: local`), that does not meet the quality gate always needs a person's approval. An agent also always needs a person's approval to remove or change the base of an Epic or an Iteration while it is the branch that dg created. A ticket in progress or in review must be in the active Iteration, and `--override` does not pass this. The operations that would break it are refused (`REJECTED`). The ways out are in `dg ticket claim --help` and `dg ticket move --help`.

### See and change it

- **See**: `dg workflow show` gives every value with its default and whether it was changed, and its `moves` tell what each Status move means for a person and for an agent. The Workflow tab of the [settings screen](#settings-screen) draws the stages of the flow and the Statuses of a ticket as one vertical diagram (read only), with a mark for who decides at each place. Open a row to read its values and keys and to ask the agent about one of them, or ask about a whole section from its heading. The moves outside the flow and the board management are rows of the same form below the diagram. Searching the tab dims the rows that do not match instead of hiding them, and tells above the diagram how many rows match.
- **Change**: ask `/dgconfig`, for example "What does flow.release do?" or "Let only me close an Iteration". The agent shows each value that changes, before → after, and writes the file with `dg workflow set` only after you approve. Without the Skill, write the `definition` from `dg --json workflow show` to a file, change the values, and run `dg workflow set --file <file>`. Do not edit `workflow.yaml` in the data branch directly.
- **Validate**: `dg workflow validate` finds the errors in the file. A Workflow with errors is not used.

The meaning of each item is in `dg workflow show --help`, and stages of your own are in `dg flow next --help`.

## Resolve a sync conflict

When two people change the same field of a ticket to different values, sync stops before the push. The notification shows the remote and local values of the conflicting field side by side.

- Press "Take remote" or "Take local" in the notification, and only the conflicting field takes that side's value (other changes stay). In a terminal, use `dg sync --resolve remote` or `dg sync --resolve local`.
- Until the conflict is resolved, nothing is pushed. These fail and leave nothing behind: creating a ticket, an Epic, an Iteration, or a Plan; claiming a ticket; starting or reopening an Iteration; and changing a ticket's Status when that puts the ticket in an Iteration or starts one. Other writes stay on your machine.
- Conflicts in `config.yaml` or in the Workflow (`workflow.yaml`) get no buttons. Resolve them by hand, following the warning from `dg sync`.

For agents, see the "When sync stops" section of `dg guide overview`. For details, see `dg sync --help`.

## Keep the data in another repository

By default, the kanban data (the `deguboard` branch) is fetched from and pushed to the same remote as the code. To keep it in a repository other than the code's, write that repository's URL, or the name of a git remote that points to it, in `git.data_remote` in the config. For a URL, each clone uses its remote with the same host and path (an https URL and an ssh one of the same repository count as the same), and dg adds one named `deguboard-data` when the clone has none. The config rejects a URL that carries credentials (`user:token@`); keep them in git's credential helper. Work branches and pull requests still use the code's remote (`git.remote`), and where the data sits in your clone does not change.

**Give write access to the data repository only to people who may also push to the code.** The team's config is part of the data, and dg runs the commands written in it (`worktree.setup` and the checks in `actions.*`) without asking, for example in `dg ticket claim`, `dg gate`, and `dg pr ready`. Anyone who can push to the data branch can therefore run any command on the machines of the teammates who sync the board. People who only need to see the board should get read access, not write access.

To start a new board, or to join one from a new clone, pass the data repository to `dg init` (a remote name or a URL; for a URL, dg adds the remote). A new board records what you pass in `git.data_remote`: pass the URL, so that every clone finds the repository among its own remotes, whatever they are named. When the URL carries credentials, the clone's remote keeps them and the config gets the URL without them:

```sh
dg init --data-remote git@github.com:acme/kanban.git
```

In VS Code, the board item of the setup checklist does the same: choose that the team's board is in another repository, enter the repository and its branch, and check it. The button then runs `dg init` with `--data-remote` and `--data-branch`.

If dg cannot reach the data remote (the network, the credentials, or the URL is wrong), `dg init` stops without creating a board. Fix the connection and run `dg init` again to take in the team's board. In VS Code, the board item shows the reason and a "Check again" button. Under "If you know the team has no board", a separate button ("Create a new board now (pushed once the remote is reached)") runs `dg init --new-board`, which creates the board on this machine first and pushes it once the remote can be reached. If the remote already has a board, the new one shares no history with it, and `dg sync` then stops with `DATA_HISTORY_UNRELATED`. Use `--new-board` only when you know the team has no board yet, or when you want a separate board on purpose. Under "If you do not mean to push the board", another button ("Create a board on this machine only") runs `dg init --no-data-remote` ([Keep the data on this machine only](#keep-the-data-on-this-machine-only)).

To move an existing board to another repository, a person does the following in order:

1. Run `dg sync`, add the new repository as a remote, and push the data to it.

   ```sh
   dg sync
   git remote add kanban git@github.com:acme/kanban.git
   git push kanban deguboard
   ```

2. Change the config, then sync. `dg config set` pushes the change to the old remote right away, and `dg sync` then pushes it to the new one, so both have it.

   ```sh
   dg config set git.data_remote git@github.com:acme/kanban.git
   dg sync
   ```

3. In every other clone, run `dg sync` twice. The first run still uses the old remote: it takes in the changed config and stops with `DATA_REMOTE_CHANGED` before pushing, so that nothing goes to the old place. If the clone has already taken in the changed config (for example, the automatic sync in the screen did), the first run does not stop and already uses the new repository. The second run uses the new repository and sends the commits kept in the clone. **A run that warns `Cannot fetch from the remote`, `Cannot push` (including `Cannot push the reconcile result`), or `Conflicts` has not moved the clone**: `dg sync` can succeed and still warn when the fetch or the push fails, or when there is a conflict, and the commits then stay in the clone. Fix the cause and run `dg sync` again until a run has none of these three warnings; only then has the clone moved. Other warnings (such as ticket reconciliation) do not tell whether the clone has moved. If the config holds a remote name instead of a URL, add the remote under that name in the clone first. For a URL, dg adds the remote that points to the new repository when the clone has none (`deguboard-data`, or a numbered one), and `dg uninstall` lists it. How dg names the remote and when it stops are in the description of `git.data_remote` in `dg config show --fields`. To use another remote in one clone, run `dg config set git.data_remote <name or URL> --local`.
4. After the last `dg sync` of every clone has ended without those warnings, delete the branch from the old remote. A clone that has not moved would push its data to the old remote again, so do this last.

   ```sh
   git push origin --delete deguboard
   ```

If the board's data branch is not `deguboard` (see [Keep several kanbans in one repository](#keep-several-kanbans-in-one-repository)), push with `git push kanban deguboard:<data branch>` in step 1 and delete `<data branch>` in step 4.

## Keep the data on this machine only

To keep the kanban data off every remote even though the code has one, set `git.data_remote` to `none`. dg then never fetches or pushes the data branch: filing, claims, and starting an Iteration commit on this machine and succeed, as they do in a repository with no remote. Work branches and pull requests still use the code's remote (`git.remote`). Use it to keep tickets and the agents' Run records out of a public repository, or to try dg on your own before the team shares a board.

```sh
dg init --no-data-remote
```

`dg init --no-data-remote` does not check whether a remote can be reached. It creates the board on this machine and records `git.data_remote: none` in the config.

In VS Code, the board item of the setup checklist does the same. When the remote has no board, it asks where to keep the board: "Share it with the team (push to the remote)" is selected at first and its button ("Create a new board") runs `dg init`; choose "Keep it on this machine only (no push)" and the button ("Create a board on this machine only") runs `dg init --no-data-remote`. In a repository with no remote, the same item asks whether the board is pushed too once you add a remote later (selected at first) or stays on this machine. After setup, while `git.data_remote` is `none`, a "This machine only" mark sits above the board; open it to see the commands that share the board.

- `none` is for one person on one machine: nothing is shared or backed up, and a claim keeps nobody on another machine from claiming the same ticket. To share a board with a team without making it public, do not use `none`; point `git.data_remote` at a private repository ([Keep the data in another repository](#keep-the-data-in-another-repository)).
- dg does not push the data, but git still can. The local data branch is named `deguboard`, so `git push --all` and `git push --mirror` send it to the remote. Do not use them in this repository.
- Sharing later pushes the whole history. Set `git.data_remote` back to empty (the code's remote), or to a remote's name or the data repository's URL, then run `dg sync`: everything committed so far goes to that remote, including the Run records from the time you kept it to yourself.

  ```sh
  dg config set git.data_remote ""
  dg sync
  ```

- Starting with `none` where the remote already has the team's board creates a separate board, as `--new-board` does. The two share no history, so sharing it later stops `dg sync` with `DATA_HISTORY_UNRELATED`.
- Setting `none` does not delete a data branch that is already on the remote. On such a board, dg rejects `dg config set git.data_remote none` for the team, because every clone would stop syncing without a word. One clone can still leave with `dg config set git.data_remote none --local`; dg warns that its claims no longer keep the others from claiming the same ticket. Run `dg config unset git.data_remote --local` and `dg sync` to come back. Deleting the branch from the remote is a person's step (`git push origin --delete deguboard`).

## Keep several kanbans in one repository

One dedicated data repository can hold the kanbans of several code repositories. Give each repository its own data branch (`deguboard-<name>` is recommended) in `git.data_branch`; each clone fetches and pushes only its own branch. Each kanban stays separate: numbers, dependencies, Iterations, and Epics do not cross repositories.

```sh
# in the webapp repository
dg init --data-remote git@github.com:acme/kanban.git --data-branch deguboard-webapp
# in the api repository
dg init --data-remote git@github.com:acme/kanban.git --data-branch deguboard-api
```

- A new clone runs `dg init` with the same `--data-remote` and `--data-branch`. The branch name is in the config's `git.data_branch`, but the config is inside the data, so the first init needs it.
- A branch name cannot contain `/`: `deguboard/webapp` is rejected, and `deguboard-webapp` is suggested.
- When the data remote or the data branch points at a branch that holds another board (the two share no history and both hold data), `dg sync` and writes stop with `DATA_HISTORY_UNRELATED` before taking anything in. Give this board its own branch: `dg init --data-branch <branch>` (for example `deguboard-<repository>`), `dg sync`, then `dg config set git.data_branch <branch>`. After that, in every other clone of this board, run `dg sync` until it stops with `DATA_HISTORY_UNRELATED` (it may stop with `DATA_REMOTE_CHANGED` first), then `dg init --data-branch <branch>` with the same branch, then `dg sync`. Repeating `dg sync` alone does not move the clone, and running `dg init` before it stops with `DATA_HISTORY_UNRELATED` can create the branch on the old remote and split the board. Changes in the clone that were not synced yet are kept.
- Read access can only be split by repository. Everyone who can read the dedicated repository can read every kanban in it. Keep a kanban that only some people may see in a repository of its own.
- Give write access to the dedicated repository only to people who may push to the code of every repository whose kanban is in it. Someone who can push to it can normally push to every kanban's data branch, and so run commands on the machines of all those teams ([why](#keep-the-data-in-another-repository)). When the developers differ, keep the kanbans in separate repositories.
- To rename the data branch of an existing board, follow the steps of the previous section on the same remote: in step 1 run `git push <data remote> deguboard:<new name>`, in step 2 run `dg config set git.data_branch <new name>` and `dg sync`, in step 3 run `dg sync` twice in every other clone (the first run stops with `DATA_REMOTE_CHANGED` before pushing, or does not stop when the clone has already taken in the new name; the second uses the new branch), check that the last run ends without those warnings, as in the steps above, and in step 4 delete the old branch. To move a board into a shared repository under a new name, rename the branch first and then move it to the repository, one move at a time. Changing both at once makes the next command push to the old branch name in the new repository, which may be another board's branch.

## Retrospective perspectives and metrics

`/dgretro` looks back on a closed Iteration by the team's perspectives, kept in `retro.perspectives` of the team's `config.yaml`. There are eight default perspectives: Scale (`scale`), Outcome (`outcome`), Review effectiveness (`review`), Spec quality (`spec`), Slicing (`slicing`), Agent stability (`stability`), Cost (`cost`), and Improvement tracking (`improvement`). Scale holds the size of the Iteration (tokens, tickets and changed lines, lead time, and the breakdown by label): numbers with no better direction, which are not graded and give the context for reading the other grades. At first, none of them has a metric.

- **What a metric is**: not a formula that dg runs, but a pair of a sentence that says how to count and the commands the numbers come from. At each retrospective, the agent reads the definition, runs the commands, and computes the values for the Iteration and the recent ones to show the trend. The values are not stored.
- **Grades**: a metric can carry a grade criterion, the better direction (higher or lower) and the boundaries of A and B. The agent then shows the value as A, B, or C. A metric without a criterion is not graded and shows its value only. A perspective's grade is the worst grade among its metrics, leaving out the grades marked "(reference)": those of a value whose denominator is under 5 and of a value that can still grow in later Iterations. Write the criterion with `dg retro metric --better <higher|lower> --grade-a <n> --grade-b <n>`.
- **How metrics are decided**: for a perspective with no metric, the agent proposes metrics, referring to the recommended metrics that dg holds. Only the ones a person approves are recorded. At each retrospective, the agent also reviews the adopted metrics with the values of the recent Iterations and proposes removing or replacing the ones that do not help; only the proposals a person approves are reflected, with `dg retro remove` and `dg retro metric`. Metrics that count tokens stay empty when `metrics.read_transcripts` is set to false (see [Count tokens](#count-tokens)).
- **Change**: `dg retro perspective` adds a perspective or changes its name or question, `dg retro metric` records an approved metric, `dg retro remove` removes a metric or a whole perspective, and `dg config unset retro.perspectives` returns to the default perspectives. `dg config set` and the settings screen cannot write them.
- **Who may change them**: the Workflow judges these commands by `governance.config` (see [Workflow](#workflow)).
- **Defaults added later**: the team's list replaces the defaults, so a board that already holds `retro.perspectives` does not get a default perspective added later (Scale). The agent proposes adding it at the retrospective, and after a person approves, adds it with `dg retro perspective scale --name <name> --question <question>`.
- **See**: `dg config show`, or the settings screen (read only).

The recommended metrics and their definitions are in `dg guide retro`, and the arguments of the commands are in `dg retro --help`.

## Label axes and vocabulary

Labels are free text until the team decides their axes. An axis is a point of view that the labels of a ticket follow, such as `area` (which part the ticket touches) or `kind` (what kind of change it makes). The vocabulary is the list of labels of each axis, each with a description. Both are optional: a board with no axes works as before.

- **Axes**: kept in `labels.axes` of the team's `config.yaml`, with no personal override. `dg label axis set <name> --description "<text>"` adds an axis or changes its description, and `dg label axis remove <name>` removes one that has no labels left. `dg label axis list --candidates` shows the candidates that dg holds. `/dgcheck` proposes axes once to a board that has not decided them; `dg label axis remove --all` records the decision not to use them. `dg config set` and the settings screen cannot write them.
- **Vocabulary**: kept in `labels.yaml` on the data branch, so labels added at the same time on two machines merge without a conflict. `dg label add <name> --axis <axis> --description "<text>"` adds a label, `dg label update <name> --description "<text>"` changes its description, and `dg label remove <name>` removes a label that no ticket carries.
- **Merge and rename**: `dg label merge <from>... <to>` merges labels into the last name and rewrites every ticket that carries them, done and abandoned tickets too, in one write. When the last name is new, `--axis` and `--description` create it, so a rename is a merge into a new name. The merged names stay in `labels.yaml` as records of the merge (`dg label list --merged`).
- **Names**: a name is lowered and belongs to one axis only, and letters other than ASCII, such as Japanese, can be used. The rules for lowering, the names that are rejected, and the names that procedures attach (which are not vocabulary) are in `dg label add --help`.
- **Merged names**: when `create`, `import`, or `update` writes a merged name, or `dg ticket list --label` or a screen filters by one, dg reads it as the label it was merged into and returns a warning.
- **Screens**: the label field of the ticket details offers the vocabulary by axis, with descriptions, and the label filter groups its options the same way. While there is a vocabulary, rows show a label in it in the color of its axis and mark a name not in it; the labels that procedures attach are always faint.
- **Drift**: while axes are on, `dg lint` points out the drift between the labels of tickets and the vocabulary, such as a name not in the vocabulary, unused vocabulary, and a name merged into another (the full list is in `dg lint --help`).
- **Who may change them**: the Workflow judges changing the axes by `governance.config` and changing the vocabulary by `governance.labels` (see [Workflow](#workflow)).
- **See**: `dg label list` shows the vocabulary by axis, with how many tickets carry each label; `--undefined` adds the names that tickets carry but the vocabulary does not have. The settings screen shows the axes (read only).

The arguments and what is rejected are in `dg label --help` and the help of each command.

## Count tokens

Some values of a Run are counted from the agent's conversation transcript, which deguboard reads by default as the Run closes. Only the numbers and the model name are recorded, never the conversation itself. When the transcript is not read, these values stay empty:

| Value                                                  | Agents whose transcripts give it |
| ------------------------------------------------------ | -------------------------------- |
| Usage (tokens) and the model                           | Claude Code                      |
| Tool counts, including the failed calls                | Claude Code                      |
| Seconds the Run waited for a request from its parent   | Claude Code                      |
| Seconds the Run ran checks and tests in the foreground | Claude Code                      |

The Runs of other agents are recorded too. Their usage (tokens) stays empty, and their model is recorded only when it is passed with `--model` on `dg run start` or `dg run finish`; otherwise it stays empty. Closing the Run warns that the values could not be taken in.

To stop reading transcripts for your team:

```sh
dg config set metrics.read_transcripts false
```

The setting is shared with your team. To stop on your own machine only, set `DEGUBOARD_NO_TRANSCRIPTS=1`.

The checks and tests counted are the commands under `verify`, `actions.test`, `actions.light_test`, `actions.pre_review_test`, and `dg gate --only verify`. To count more commands, list them in `metrics.check_commands`, separated by commas (for example `dg config set metrics.check_commands "mise run test"`). How a command is matched is in the description of `metrics.check_commands` (`dg config show --fields`). `dg metrics show` adds the values up.

Those seconds add up every run of every check during a Run, so they cannot tell a check that got slower from checks that were run more often. For that, a ticket also carries `full_check`, the seconds, commit, and time of the last passing run of the verification of the ready or merge scene (the command of a `verify` name, or `actions.test`) that the quality gate ran. It is recorded without reading a transcript and is shared with your team. `dg ticket show --help` says what it does and does not count.

## Approval notifications

When there are Plans awaiting approval or tickets in review, the count appears in the sidebar title (for example, "DEGUBOARD: Awaiting Approval/Review 3"), and a notification appears when the count goes up. Press "Open" in the notification to open the details.

You can turn approval notifications off under "Notifications" in the [settings screen](#settings-screen). The count stays visible. To turn them off only for yourself while the team setting stays on, use "Change for me only" on that row, which is the same as running this command (`--local` keeps it to this clone):

```sh
dg config set notify.approvals false --local
```

## Take in remote updates

While the board is open in VS Code, dg fetches the remote from time to time. When the remote updates can be taken in by a fast-forward alone, it takes them in and reloads the screen without asking. It does not take them in while there are unpushed commits, uncommitted changes, a rebase in progress, or changes made outside dg; then press the sync button. While your sync is needed, the sync button in the sidebar title has a dot, and its tooltip shows the counts: while there are unpushed commits (for example, "Sync (1 unpushed / 2 to pull)"), and while remote updates remain because dg could not take them in ("Sync (2 to pull, not pulled automatically)"). The number on the Activity Bar icon is the total of unpushed commits and remote updates that have not been pulled.

## Setup checklist

While items of the setup checklist are missing, the setup icon at the left of the sidebar title has a dot, and its tooltip shows how many are missing (for example, "Setup (2 items missing)").

Once the Skills and hooks are installed, their row has one more line that opens the Walkthrough step on [writing the agent instructions](#write-the-agent-instructions). It is only a pointer: the checklist does not look at `CLAUDE.md` or `AGENTS.md`, and does not count them as missing.

## Use on Windows with WSL

deguboard does not run natively on Windows. On Windows, use it inside WSL (Windows Subsystem for Linux):

1. Inside WSL, install git, Claude Code, and the GitHub CLI (`gh`), and run `gh auth login` there.
2. Clone the repository under the WSL home directory (for example, `~/work/your-repo`), not under `/mnt/c`. Files on `/mnt/c` are reached through the Windows side, which is slow and can change file modes and line endings.
3. In VS Code, install the **WSL** extension (formerly Remote - WSL), then reopen the folder on the WSL side (for example, under `~`).
4. In the WSL window, open the Extensions view, search for **deguboard**, and select **Install**. An extension installed from the Extensions view goes to the right place automatically, which is WSL in this window, so it runs next to git and `dg`. If deguboard is listed dimmed under **Local - Installed**, select **Install** there to install it in WSL.
5. Follow the setup checklist and use the board from there. Run git, Claude Code, and `gh` inside WSL, not from Windows. If the Windows-side git merges the board's branch, it cannot start deguboard's merge driver, and the merge ends in a conflict.

## Go to Ticket

From the Command Palette, run "deguboard: Go to Ticket", or press `Ctrl+K Ctrl+Alt+G` (`⌘K ⌘⌥G` on macOS). Filter tickets, Iterations, Epics, and Plans by ID or title, and open the details.

## Change the view and the sort order

The **View** button beside the filter on the Backlog and Board tabs opens a menu that changes how rows look and how they are sorted:

- **Show labels** and **Show procedure labels** turn the labels under a row's title on and off, and the labels of the procedures (`audit-`, `retro-`, and `release-`). The two tabs share these settings.
- **Sort by** orders the rows inside each Iteration section on the Backlog and inside each Status section on the Board: priority (the default, high first), number, and update date, and on the Backlog also Status. Choose the criterion you already picked again to reverse the direction; the arrow shows it. Each tab keeps its own sort order.

The button is coloured while the view differs from the default. A changed sort order shows a chip, which **×** clears: on the Board, under the heading that stays at the top while you scroll the left panel; on the Backlog, in the filter row, and in the band under the search row once you scroll.

## Copy ticket IDs

Click a row's left edge to select or clear that row, and drag along the edge to select the rows you pass over. Ctrl/⌘+click adds or removes one row and Shift+click selects a range, anywhere on a row except its buttons, its PR link, and its labels. A bar at the bottom shows how many rows are selected. Its copy icon copies their IDs separated by spaces, in the order you see them, so they can be pasted into a request such as `/dgplan t12 t13`. The **▾** beside it chooses another form: IDs, IDs and titles (one ticket per line), or a Markdown list. Ctrl/⌘+C copies the IDs the same way.

## Read the Run dots

On the Board, a row in In Progress, Review, or Done shows its ticket's Runs as dots at the bottom right, the oldest first. Each dot is one Run; up to three are shown, and **+n** counts the older ones. The last dot is larger, and its caption says where the Run is: while it runs, the step and how long it has run; while it waits for a reply, "Awaiting reply" and how long it has waited; once it has ended, the step if it succeeded, or its result (for example "Failure", "Interrupted", or "Heavy findings") and how long ago it ended. The shape and colour give the result:

| Dot                                    | Result                                                 |
| -------------------------------------- | ------------------------------------------------------ |
| Filled, in the colour of Done          | Success                                                |
| Filled, blinking                       | Running                                                |
| Filled, blinking in the warning colour | Waiting for a reply                                    |
| Hollow, in the error colour            | Failed, or passed with heavy review findings (`heavy`) |
| Half filled, in the warning colour     | Interrupted                                            |
| Hollow, grey                           | Unfinished                                             |

A Done row with no Run in progress shows the total number of its Runs (for example "3 runs") to the right of the last dot, in place of that caption and without **+n**. Hover over a dot, or move to it with Tab, to see its step, result, start time, time taken, the number of fixes, and the review findings.

## History tab

The History tab shows finished work in three views, chosen with **View by**: **Iteration**, **Epic**, and **Tickets**. The search box works in all three.

- **Iteration**: the closed Iterations, newest first, each with its number, its goal, and its counts (done, and abandoned or carried over when there are some), then its period and the finished tickets by Epic. Open a row to see its tickets, grouped by result.
- **Epic**: the closed Epics, newest first, with the Iterations their tickets were in. Open one to see its finished tickets.
- **Tickets**: the done and abandoned tickets, newest first, with the date they finished and their PR. A heading marks where the Iteration changes. Filter by result with **All**, **Done**, or **Abandoned**.

Select a number to open the ticket's details. The finish dates come from the board's history. When the history is shallow or incomplete, tickets without one are sorted by their update date, and their dates are marked with `~`.

## Settings screen

Open it with the gear icon in the title bar of the sidebar. It has two tabs, **Settings** and **Workflow**. The Workflow tab is described in [Workflow](#workflow); the rest of this section is about the Settings tab.

The Settings tab shows the value in effect for each setting. A change is saved to the team's `config.yaml` (it reaches everyone), or, for a setting a person can override, to your own value for this clone. The meaning of each setting is in `dg config show --fields`.

- **Sections**: press a section's heading to open or close it. The heading shows how many settings the section has, how many the team has changed from the default, and how many you override. A section you have not opened yourself opens when it has a changed or overridden setting, and "Commit and Push" is open by default. Your choice stays when you reopen the screen.
- **Search and filter**: the search box matches a setting's name, key, summary, and detail. The filter beside it shows all settings, those changed by the team, those changed by you, or those you can change. While searching, the sections with matches open, and a match that is only in a folded key or detail opens that setting's "Details".
- **Your own value**: a setting you can override has "Change for me only" on its row. It opens a field that starts from the team's value, and nothing is written until you change the value; then it is saved for this clone only. A row you override is marked "Mine" and shows the team's value beside it. "Change team value" changes the team's value and keeps yours in effect, and "Remove" drops your override so that the team's value applies again.
- **Confirmation**: a setting that changes where work branches go (the code's remote, and the base branch that a merge is judged against), where worktrees go, where the data is synced (the data remote and branch), or which commands run without confirmation (the test commands and `worktree.setup`) asks you to confirm under its field before it is saved. Removing your own override asks too when the value in effect changes, and shows the team's value that comes back.
- **Branching strategy**: under "Choose a mode and write it", you choose a mode and write its values together, and see each one before and after. Below it, the section draws a graph of where work branches are cut from and how they and the base branches of Epics and Iterations are merged. The mode is read from `git.branching.mode`; while you choose, the graph is a preview of the chosen values, marked "Not saved yet". The mode and its unit (`git.branching.mode` and `git.branching.unit`) are changed only here: a value that differs from the default is marked and has a button that resets it, which also shows before and after first. `git.base_branch` sits below the graph, and `merge.method`, `merge.delete_branch`, and `merge.update_base` are under "Merge settings". `dg config branching` gives the same mode.
- **Notifications**: approval notifications are turned off here (see [Approval notifications](#approval-notifications)).
- **Read only**: the axes of the labels and the retrospective perspectives are shown here but changed with the commands in [Label axes and vocabulary](#label-axes-and-vocabulary) and [Retrospective perspectives and metrics](#retrospective-perspectives-and-metrics).
- **Ask Agent**: the speech bubble on a row or a heading asks an agent to explain a setting or change it (`dg ask`).

## Use the CLI

You can do the same things as on the screen from a terminal with `dg`. The Command Palette command "Install dg command" creates `~/.local/bin/dg` (add `~/.local/bin` to your PATH if it is not there).

```sh
dg ticket create "Validate login" --summary "Check the input" --acceptance "Reject an empty value"
dg ticket list                # --json for machine-readable output
dg --help                     # the list of commands
```

For an agent that does not have the Skill installed, paste the text made by `dg ask --format text --language en` and ask with it (without `--language en`, the text is in Japanese).

## Write the agent instructions

dg does not write or change your agent instructions (`CLAUDE.md`, `AGENTS.md`). The Skills and `dg guide` keep the work on the board only when a request goes through them. A request that matches no Skill, such as "fix this bug", is worked on directly, with no claim and no ticket. A few lines in the agent instructions keep such work on the board:

```markdown
## Tickets

- Read and write tickets with `dg`. Do not edit `.git/deguboard/` directly.
- Start work with `dg ticket claim <id>`, and write the ticket ID (such as `t12`) in the PR body.
- Change files in the repository only through a ticket. If a ticket fits the change, claim it. If none fits, file one first (`dg ticket create`, with the person's approval when the Workflow asks for it), then claim it before you change a file.
- Work that needs no PR, such as a change to the tickets' data, is claimed with `dg ticket claim <id> --without-branch`.
- When dg refuses an operation (`TRANSITION_REJECTED` or `REJECTED`), ask a person to run it or to choose the way out.
- Release: <your release steps>
```

- If `dg` is not on the agent's PATH, also write how to call it, for example `~/.local/share/deguboard/dg` (the launcher the extension installs) or "Install dg command" in [Use the CLI](#use-the-cli).
- The steps of `dg guide release` have the agent look for the release steps in the repository's rules (the agent instructions, README, and development docs). Without them, the agent does not guess the steps and asks you whether to close the Iteration with no release.

Do not copy dg's steps (how to plan, implement, review, and merge) into the agent instructions. `dg guide` does not read such a copy, and because the guides come with dg, the copy goes stale when dg is updated. To change a step for your repository, write a document without headings and set its path in `guide.notes.<topic>` (for example `guide.notes.work`); dg inserts it just after the title of `dg guide <topic>`. The check commands go in `actions.test` and `actions.light_test`. See the values with `dg config show`, and change them with `/dgconfig`.

## Use other agents

deguboard's hooks record Runs and guard the data and the merges without the agent's cooperation. At present, the hooks reach only Claude Code. To see whether the hooks reach the session, run `dg hooks check` in the repository. It checks that the hooks are in Claude Code's settings, runs each hook's dg command with `--version` to confirm that it works, and checks the records of the hooks that dg received. For an agent without hooks it warns that they are missing, and it can be run again after you install or change them.

Where the hooks do not reach the agent:

- Runs are recorded only from the ticket operations and the agent's own `dg run` calls. A `ticket claim` opens the implement Run, and a second claim (for a fix) opens a fix Run; the Run closes when its step's fact exists. dg tells only Claude Code from the environment, so other agents pass their name with `--agent` (without it, `ticket claim` opens no Run and `dg run start` is refused as a usage error). Sub-agents' Runs are not recorded, so the parent agent may implement and fix the ticket itself. The guides say so.
- The guard against direct edits to the data and against ready or merge without `dg` does not work. Nothing stops a direct edit of `.git/deguboard/` or a `gh pr merge` that skips `dg pr merge`, and at the end of a response, a change made outside `dg` is not reported.
- Usage (tokens) is taken in only for Claude Code. A Run of another agent records the model only when it is passed with `--model` on `dg run start` or `dg run finish` (it is used only when the conversation record cannot give it); otherwise the model stays empty (see [Count tokens](#count-tokens)).
- An agent that cannot start a reviewer asks a person to review the PR, and writes in the PR body that the PR was not reviewed by a reviewer.

## Use it from Claude Desktop (MCP)

`dg mcp` is an MCP server over stdio that offers the `dg` commands as tools. In `claude_desktop_config.json`, set `command` to the absolute path of the launcher `~/.local/share/deguboard/dg` that the extension installs (JSON does not expand `~`, so use `/Users/<you>/...` on macOS and `/home/<you>/...` on Linux), and pass `-C <target repository>` and `mcp` as `args`. Claude Code can call `dg` through Bash, so it needs no registration.

```json
{
  "mcpServers": {
    "deguboard": {
      "command": "/Users/<you>/.local/share/deguboard/dg",
      "args": ["-C", "/path/to/repo", "mcp"]
    }
  }
}
```

## What it writes and runs

Board data is stored in `.git/deguboard/`. At startup, the extension writes outside `.git` only these two things:

- The `dg` launcher, which terminals and hooks call, and its `current` file pointing to the bundled `dg`, in `~/.local/share/deguboard/`.
- The dg Skills (`dg*`) already installed in the repository's `.claude/skills/` and in `~/.claude/skills/`. It updates them only where an older version of `dg` wrote them. It does not overwrite a Skill written by a newer `dg`, and it keeps a Skill you edited by hand and shows a warning.

It does not install a Skill that is not already there by itself. Where some dg Skills are installed, a notice lists the missing bundled ones:

- **Install** installs them. In the repository, it also adds a line per installed Skill to `.claude/.gitignore`, as `dg skill install` does (commit it).
- **Don't show again** stops the notice for those Skills.

`~/.local/bin/dg` is written only by "Install dg command" and removed by "Uninstall dg command".

The extension itself starts only `git`, `gh`, and `dg --version`, and only in trusted folders. Other commands and text go into a terminal, and only when you press a button:

- The buttons of the setup checklist type their commands into the deguboard terminal and press Enter: `git init`, `dg init`, the `dg skill install` and `dg hooks install` that the checklist shows, or `dg uninstall` (`dg uninstall --personal`). The line first changes to the folder (`cd`), joins the commands with `&&`, and stops at the first one that fails. `dg` is called by the launcher's absolute path, not from your PATH. The extension opens this terminal only when you press one of these buttons.
- Sending a request from **Ask Agent** on a row or heading puts the request text (the same text as `dg ask`) into an open terminal that you choose, without pressing Enter. A multi-line request is pasted through the clipboard, which is restored afterwards. It does not open a terminal or start an agent.

The sync button does the same as `dg sync`. Besides syncing the board data, it moves a ticket to done when it finds that the ticket's PR or work branch is merged. It can then change your code repository:

- **Working tree**: on a board that uses pull requests, it fast-forwards your local base branch (such as `main`) to the remote, and the files change if you have that branch checked out. `merge.update_base: false` stops this.
- **Branches**: when `merge.delete_branch` is true, it deletes the ticket's worktree and its local and remote work branch. By default they stay.
- **PRs**: when another ticket's work is stacked on the finished one, it points that ticket's PR at the new base branch, merges the new base into its work branch, and pushes it.

It does not delete a worktree that has uncommitted changes. When it cannot do one of these steps, it warns you with the reason. The details are in `dg sync --help`.

The Skills only tell the agent to read `dg guide`. The hooks only call `dg hook <event>`, which records Runs and refuses to mark a PR ready, merge it, or write to the data outside `dg`. See the Skills with `dg skill install --dry-run` and the hooks with `dg hooks install --dry-run`. Remove the dg Skills with `dg skill uninstall` (your own Skills and `.claude/.gitignore` stay). To remove all of deguboard, see [Uninstall](#uninstall).

## Uninstall

There are three ways to stop using deguboard: stop on this machine, remove it from one clone, or stop as a team. Only the last one touches the board data on the remote, so after removing it from a clone, `dg init` takes the board in again (after stopping on this machine, reinstall the extension first).

Remove the VS Code extension last. The hooks and the merge driver call `dg` by absolute path, through the launcher that the extension installs (`~/.local/share/deguboard/dg`). If the extension goes first, every hook fails, and `dg hooks uninstall` can no longer run to remove them; you would have to edit the Claude Code settings by hand.

### Stop on this machine

What goes: everything in each clone (as in the next section), dg's hooks in `~/.claude/settings.json`, the dg Skills in `~/.claude/skills`, and the extension with its launcher.

1. Remove deguboard from every clone where you used it, as in the next section. In the last clone, run `dg uninstall --personal` to also remove the personal hooks and Skills, which every repository on this machine uses. If the clones are already removed, run `dg hooks uninstall --personal` and `dg skill uninstall --personal` instead.
2. Uninstall the VS Code extension. It also removes the launcher, its `current` file, and the `~/.local/bin/dg` link when they point to that extension's `dg`. A launcher that another version or another editor's extension uses stays.

### Remove it from this clone

What goes: dg's hooks in `.claude/settings.local.json`, the dg Skills in `.claude/skills` (Skills you edited by hand stay), the board's worktree (`.git/deguboard`), the local data branch, the merge driver in git config (`merge.deguboard`), and `.git/deguboard-local` (personal settings, transcripts, and caches). What stays: the data branch on the remote, the data remote, the committed `.claude/.gitignore`, and dg's hooks in `.claude/settings.json`.

Run these at the repository root. Only a person can run `dg uninstall`; an agent can run only `--dry-run`.

```sh
dg sync
dg uninstall --dry-run
dg uninstall
```

- `--dry-run` lists what it would remove, what stays (with the command that removes each one by hand), and what stops it.
- It removes nothing and stops when something exists only in this clone (data not pushed, changes to the data made outside dg or not committed by dg, or worktrees of tickets in progress or in review), when a rebase is in progress, or when the data cannot be read. `--dry-run` shows each reason with what to do next (for example `dg sync`, `dg adopt`, or `dg commit`); do that, then run it again. `--force` removes them anyway, and they are lost.

In VS Code, open the **Uninstall** section at the end of the setup checklist (the checklist icon in the sidebar's title bar), or run "deguboard: Uninstall from This Repository" from the Command Palette.

1. Choose **This repository only**, or **Personal Skills and hooks too** (the same as `--personal`).
2. Check the **Removed** and **Kept** lists, which come from `dg uninstall --dry-run`. While something blocks the removal, the button is disabled; press **Sync** to push the data.
3. Press **Remove…**, then **Remove**. It runs `dg uninstall` (or `dg uninstall --personal`) in the deguboard terminal.

Once it is removed, the view goes back to the setup checklist, and a notice reminds you to uninstall the extension last.

### Stop as a team

1. If the hooks were installed into the shared settings, one person removes them with `dg hooks uninstall --shared` and commits `.claude/settings.json`. Do this first: a teammate who removes the extension while those hooks are still there gets failing hooks.
2. Everyone removes deguboard from their clones, as in [Remove it from this clone](#remove-it-from-this-clone).
3. Delete dg's lines from `.claude/.gitignore` and commit it.
4. Decide what to do with the data branch on the remote. We recommend keeping it: it holds the history of the tickets, Plans, and Runs, and it can still be read without dg (for example `git show origin/deguboard:tickets/t1.md`). To delete it, which cannot be undone, run:

   ```sh
   git push origin --delete deguboard
   ```

   If the data is in another repository, use its remote and data branch instead, such as `git push deguboard-data --delete deguboard`.

5. If dg added a remote for the data (`deguboard-data`, or a numbered one), remove it in each clone. `dg uninstall` lists the remotes that stay in the clone. Remove each with `git remote remove <name>`:

   ```sh
   git remote remove deguboard-data
   ```
