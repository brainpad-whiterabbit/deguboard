---
description: Explains the deguboard settings (config.yaml) and the board's Workflow (workflow.yaml) to a human - what each item means, its current value, its default, and its scope (team or personal) - and changes them when a human asks. Recommends a value only when the repository gives a basis for it. Shows before → after for each item (and team or personal (--local) for a setting), and writes with dg config set, dg config branching set (the branching strategy), or dg workflow set only after a human approves. Use when asked「設定を説明して」「commit.mode って何？」「設定を変えて」「おすすめの設定は？」「workflow.flow.release を変えて」.
argument-hint: "[key...] (followed by what to explain or change)"
---

# Settings (config)

Explains the settings of deguboard (`config.yaml`) and the board's Workflow (`workflow.yaml`) to a human, and changes them when a human asks. Reading and explaining proceed without approval. Every change is written only after a human approves its before → after, with `dg config set` for one item, with `dg config branching set <mode>` for the branching strategy (see "The branching strategy" below), and for the Workflow with `dg workflow set` (see "The Workflow" below). Do not edit `config.yaml`, the personal settings file (`deguboard-local/config.yaml`), or `workflow.yaml` directly. The perspectives of the retrospective (`retro.perspectives`) are not written here: they go to `dg retro` (see "The perspectives of the retrospective" below). The axes of the labels (`labels.axes`) are not written here either: they go to `dg label axis` (see "The axes of the labels" below).

## Deciding the target

- The keys after the Skill call (`/dgconfig commit.mode work.parallel`), or the items named in the instruction, are the targets. A group (`models`, `verify`) means every item under it. The instruction says whether to explain or to change, and gives the new value
- A key that starts with `workflow.` (`workflow.flow`, `workflow.flow.assign`, as the Workflow tab of the settings screen passes) is an item of `workflow.yaml`: follow "The Workflow" below
- A question ("what is `commit.mode`?", "what do you recommend?") asks for an explanation: explain and stop, without proposing to write. Change only when a human asks for a change
- A name that is not among the `fields` of `config show --fields` (other than `retro.perspectives` and `labels.axes`, which `fields` leaves out): say so and show the keys that are close. Do not guess. When the `warnings` of `config show` name it as an item that dg no longer uses, say that its value has no effect, and propose removing it with the command in the warning (approved and written as in "Changing"). When the warning also says how to move the value to a current item, propose that move too, before the removal
- No target given: show the items whose value differs from the default (key, value, default, scope) and the groups of the rest, and ask what to explain or change, with the choices below

{{choices}}

## Reading

`dg --json --actor agent config show --fields` returns the items and values this guide reads (it does not write). The branching strategy that the values make is read with `config branching` (see "The branching strategy" below):

- `fields`: every leaf item, with its `key`, `type`, `options`, `option_descriptions`, `summary`, `description`, `example`, `empty` (what an empty value does), `default`, `scope`, and `clears_to_default`
- `config`: the value in effect, read in the order personal > team > default. `team`: the team's value, without the personal overrides. `local`: the personal overrides on this machine (key → value). `defaults`: every default
- `verify.<name>` is in `fields` once for each name that the team's `config.yaml` has (the words of that verification's command). A new name is not there until it is written: `config set verify.<name> <words, separated by commas>`
- `retro.perspectives` is not in `fields`. Its value is in `config`, and its default in `defaults`
- `labels.axes` is not in `fields` either. Its value is in `config` (it has no default: not written means not decided yet). `label_axes_state` has its state (`undecided`, `off`, or `on`, as in `dg label axis list`). `label_axis_candidates` has the candidate axes that dg holds
- `remotes`: this clone's git remotes as `{ name, url }`, with credentials removed from the URL. Use it to say which URL `git.remote` points to
- `data_remotes`: what the saved `git.data_remote` points to in this clone, for the team's value (`team`) and for the value in effect (`config`). `kind: url` has the remote's `name` and `url` (`from_code` when `git.data_remote` is empty and `git.remote`'s remote is used); dg has already matched a URL against the remotes by host and path, so do not compare URLs yourself. `none`: the data is not synced. `missing`: no remote has that name. `by_url`: the value is a URL that no remote of this clone points to, so dg adds one (`deguboard-data`), as the item's description says

## Explaining

Answer in the language the human used, in plain words. For each target item, give:

- **Meaning**: what the item decides and which commands or behavior it changes, from `description`. For an item with choices, what each choice does (`option_descriptions`); for an item that can be empty, what an empty value does (`empty`); for a number, the allowed range
- **Current value**: the value in effect (`config`). When `local` has the key, say that it is a personal override on this machine, and give the team's value (`team`) too
- **Default**: `default`, and whether the current value is the default
- **Scope**: `team` is decided only by the team's `config.yaml`, which everyone shares through the data branch. `local` can also be overridden per person with `--local` (the personal file is not in Git, and is never committed or pushed)
- **Recommended value**: only when the repository gives a basis for it, and always together with that basis (the file and what it says). For example, the check commands that the repository's task file or agent instructions name are a basis for the commands under `verify` and for the scenes that the Workflow's `verify` assigns them to, and the remote's default branch is a basis for `git.base_branch`. When the repository gives no basis, say that there is no recommendation. Do not recommend from general preference, and do not present the default as a recommendation

For several items, use one table with the columns item, meaning, current, default, and scope, and add the recommendations with their basis below it. Explaining writes nothing.

## Changing

1. **Read**: `config show --fields`. Keep the current value of each item to change as "before" (the team's value from `team`, the personal override from `local`)
2. **Decide where to write, per item**: the team's `config.yaml` (changes the value for everyone) or the personal settings (`--local`: only this person, on this machine). An item whose `scope` is `team` can only be written to the team's file. For an item whose `scope` is `local`, use what the instruction says; if it does not say, put the question in the approval of step 3. When the team's value changes while `local` has the key, say that the value in effect on this machine stays the personal one
3. **Approval**: show a table with one row per item (item, before, after, where: team or personal (`--local`), and what the change affects, from `description`), and ask with choices. Ask for every change, even when the instruction settles the value: a setting changes how every later command behaves, for the whole team when it is written to the team's file. Write nothing until approval is obtained
4. **Write**: only the approved rows, one call per item: `dg --json --actor agent config set <key> <value>`, with `--local` for the personal settings. To remove a value and return to the default (with `--local`, to the team's value), use `config unset <key>`. A write to the team's file is judged by the Workflow's `governance.config`: the approval of step 3 is the human's approval, so add `--approved-by human` to it (dg records the approver; `--local` is not judged and does not take it). How values are written (lists, empty values, numbers) is in `dg config set --help`
5. **When refused**: on `TRANSITION_REJECTED` (the board's Workflow limits changing the team's settings to humans), do not retry in another way; give the human the exact command to run (without `--actor agent` and `--approved-by`). On `VALIDATION_FAILED`, show `error.message` and ask for the value again; do not pick another value yourself
6. **Report**: for each item, before → after, where it was written, the value in effect now, and the `warnings` of the result

Moving the data to another remote or branch (`git.data_remote`, `git.data_branch`) is more than one write: follow the "Data in another repository" section of `dg guide overview`.

## The branching strategy

`git.base_branch`, `git.branching.mode`, and `git.branching.unit` make the branching strategy, together with the base branches of the Epics and Iterations. When asked about the branching strategy, or to explain or change one of these items, do not work out from their values which strategy they make or where a ticket's branch goes: run `dg --json --actor agent config branching` (it does not write) and explain from its result.

- **Mode**: `mode.mode` and the mode's values beside it
- **Work**: from `graph.forks` and `graph.merges` whose `kind` is `work`, which branch the work branches are cut from and merged into, under which name, and by which method
- **Promotion**: from `graph.merges` whose `kind` is `promote`, which base branch that dg created (or, in the feature mode, will create) for an Epic or an Iteration is merged into `git.base_branch` by a promote ticket, and by which method (until it is merged, closing that Epic or Iteration is refused)
- **Epics and Iterations**: from `graph.lanes`, the ones that have their own base (a lane with `example` set stands for none)

What each field means is in `dg config branching --help`.

To change only `git.base_branch`, follow "Changing". To change the mode or its unit (`git.branching.mode`, `git.branching.unit`), use `config branching set <mode>` instead of `config set`: it writes the mode and its values together (`dg config branching set --help` lists the modes and their values):

1. **Read what would change**: `dg --json --actor agent config branching set <mode> --dry-run`, with the mode's values as options (`dg config branching set --help` lists them; a value left out starts from `starts` of `config branching`). It writes nothing and returns `changes` (before and after of each item), `previous`, and `graph` (the graph after the change)
2. **Approval**: show `changes` as a table (item, before, after), say what happens to work already started when the mode or the unit changes (`dg config branching set --help`), and ask with choices. Write nothing until approval is obtained
3. **Write**: the same command without `--dry-run`, with `--approved-by human` (the team's file, judged by `governance.config` as in "Changing")
4. **Report**: `changes` and `warnings` of the result, then run `config branching` again and give the mode and the graph after the change. Refusals are handled as in step 5 of "Changing"

## The perspectives of the retrospective

`retro.perspectives` is nested by perspective (ID → name, question, and the approved metric definitions), and `config set` refuses it. Explain it by reading it from `config` (each perspective's ID, name, question, and how many metrics it has). Send every change to `dg retro`: `dg retro perspective` adds a perspective or changes its name or question, `dg retro remove` removes a perspective or one definition, and `dg retro metric` records a metric definition. Run them by the "Perspectives" section of `dg guide retro`, with the same approval of before → after as in "Changing": the Workflow's `governance.config` judges them too, so add `--approved-by human` only after the human approves. Metric definitions are proposed and approved in the retrospective itself, so do not make them up here.

## The axes of the labels

`labels.axes` is a list of axes (each a name and a description), only in the team's `config.yaml` (no personal override), and `config set` refuses it. Explain it by reading it from `config`, with its state from `label_axes_state` (do not work the state out yourself): `undecided` (not written, not decided yet, the default), `off` (an empty list, decided not to use axes), or `on` (a list of axes). The candidate axes that dg holds are in `label_axis_candidates`. Send every change to `dg label axis`: `dg label axis set <name> --description <text>` adds an axis or changes its description, `dg label axis remove <name>` removes one, and `dg config unset labels.axes` returns to not decided. They are judged by the Workflow's `governance.config` as in "Changing": show before → after, and add `--approved-by human` only after the human approves (details in `dg label axis --help`).

When asked what axes to use, recommend them this way (`dg guide inspect` proposes the same axes to a board that has not decided them). Start from the candidates whose `group` is `default`, which fit any project. Add a candidate whose `group` is `recommended` only when the repository gives a basis for it, and give that basis (the file and what it says): for example, release notes or a changelog written for the users are a basis for `impact`, builds or packages for more than one environment for `platform`, and documents written for different readers (users and contributors) for `audience`. A recommended candidate with no basis is left out. Give each axis with its name and description as the candidate has them. Recommending writes nothing.

## The Workflow

`workflow.yaml` decides, for the whole board, the Status names (`states`), the three boundaries and who decides at each (`boundaries`), the moves outside the flow (`exceptions`), the WIP limits (`wip`), who decides at each stage of the flow and the stages of your own (`flow`), who may manage the board (`governance`), and which verification runs at each scene (`verify`). It is one file for the team, with no personal override.

- **Reading**: `dg --json --actor agent workflow show` (it does not write). `sections` has one row per value: `key` (the target `workflow.flow.assign` is the row `flow.assign`; the target `workflow.flow` is every row of the section `flow`), `kind` (what the value is, such as `decision` for who decides; read the value by it, not by the shape of the key), `value` (the value in effect), `default`, and `modified` (whether it differs from the default). A stage that can have an entry checkpoint has two rows: `flow.<stage>` is its `decide` (who decides inside the stage), and `flow.<stage>.enter` after it is its `enter` (who decides entering the stage; the entry checkpoint is returned and recorded with every value, and with `anyone` an agent passes it without asking). The row of a stage of your own has `custom` (its `after` and `guide`) and no default. `definition` is the whole Workflow in the shape `workflow set` takes (in `flow`, a stage whose `enter` is the default is one value, its `decide`, and a stage whose `enter` differs is the object `{enter, decide}`; to change the `enter` of a stage written as one value, write `{enter, decide}` with that value as `decide`, and tell the human that dg v1.10.0 and earlier cannot read a `workflow.yaml` that has an `enter`), and `fixed` lists the operations that `workflow.yaml` cannot change. What each item and value means is in `dg workflow show --help`
- **The verification** (`verify`): `definition.verify`, when the file writes it, assigns to a scene (`push`, `review`, `ready`, `merge`, and `release` for a ticket; `audit` and `publish` for an Iteration) one name under config's `verify`, or a list of them; a scene it does not write runs nothing (`dg gate --help`). `sections` has one row per scene (the target `workflow.verify.push` is the row `verify.push`), with an empty list where nothing is assigned, and `verifications` gives the command of each assigned name. The commands are in `config.yaml` (`verify.<name>`), never in the Workflow. To change what a scene runs, show the human both files' before → after together (the names of the scene, and the command of each name), write a new name with `config set verify.<name>` before the Workflow points at it, and take a name out of the Workflow before removing it with `config unset` (dg refuses the other order). Say which scenes would run nothing after the change. A name can also say how its passing result is reused (`config set verify.<name>.reuse`: `commit`, `tree`, or `never`; `dg gate --help`): before proposing `tree`, check that the command does not choose what it runs from the diff against base, and say so. Assigning a verification to `audit` or `release` makes the checkpoints of those stages refuse until it has passed (`dg checkpoint --help`), so tell the human that too
- **Explaining**: for each target row, give the meaning (what the value decides, and what it means for a person, for an agent, and with `--auto`), the current value, and the default, as in "Explaining". There is no scope to give. Recommend a value only with a basis from the repository
- **Changing**: `workflow set` replaces the whole file, so write the file from `definition` with only the asked values changed (to return a value to the default, write the row's `default`). Show the human a table with one row per value that changes (key, before, after, and what the change lets an agent do or stops it from doing), and ask with choices. Only when the human approves, run `dg --json --actor agent workflow set --file <file> --approved-by human`. This approval is fixed in Core: ask for every change, in a flow started with `--auto` too, and never write without it
- **When refused**: on `TRANSITION_REJECTED`, do not retry in another way; give the human the exact command to run (without `--actor agent` and `--approved-by`). On `VALIDATION_FAILED`, show the problems in `error.detail` and ask again; nothing was written
- **Report**: for each value, before → after (from `changed`, `before`, and `after` of the result), and the `warnings`

## Choosing the next step

This guide asks no choices of its own for the next step. It ends with the explanation or the report. If the human asks for a change after an explanation, continue with "Changing". To propose metrics for the perspectives of the retrospective, name `dg guide retro` (if a Skill is available, `/dgretro <S>`) in one line, and do not start it here.
