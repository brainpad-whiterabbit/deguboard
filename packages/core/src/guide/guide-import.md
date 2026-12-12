---
description: Breaks down the results of a conversation (design discussion, bug investigation, review findings, etc.) or a plan or design document into deguboard tickets, and files them in one batch after approval. Fixes or splits existing tickets when that is enough. Use when asked「起票して」「チケットにして」「チケットを直して」, or when proposing to turn settled requirements into tickets.
argument-hint: "[target (plan name, document path, or ticket ID)]"
---

# Filing (import)

Turns the requirements, research results, and review findings settled in the conversation into tickets.

## Deciding the target

- Plan name or document path: targets that plan or document (a design doc or research results)
- Ticket ID: targets fixing or splitting that ticket (fix it with `ticket update`, and to split it, file a new ticket and narrow the original's scope)
- No target given: targets the results of this conversation that are not yet tickets. First show what is targeted and what is held back

## Flow

1. When the requirements are settled, **propose** turning them into tickets. Do not file on your own. Show the decomposition (title, summary, acceptance criteria, dependencies, Epic, labels) in a table, and get approval with the choices "File after approval", "Revise", and "Cancel". Choose the labels as "Labels" below says; when it adds new vocabulary, show it in the same table. Do not ask about the axes of the labels (`labels.axes`) here, even when the board has not decided them: `dg guide check` proposes them
2. When the approved table has new vocabulary, add it first, as "Labels" below says, so the tickets are filed with labels that are in the vocabulary
3. For one ticket: `dg --json --actor agent ticket create "<title>" --created-by human --approved-by human --summary "<summary>" --acceptance "<criterion>" --acceptance "<criterion>" [--epic e3] [--depends-on t9,t10] [--label ui,bug] [--priority high] [--gate high] [--assignee agent] [--origin t9] [--origin-cause tests]`. A ticket on another base takes `--base <branch>`; a backport takes `--backport-of <id>` and `--base <branch>` (see "Backport tickets" in `dg guide work`)
4. For several: write a YAML draft to one file and run `dg --json --actor agent ticket import <file> --approved-by human`. IDs are assigned together in one commit
5. Read the IDs from the result's `data` and report them to a human

## Creator and assignee

- The Workflow's `governance.create` judges filing (`ticket create` and `ticket import`), which follows the approval rule of `dg guide overview`: pass `--approved-by human` only after a human approved or instructed the filing (step 1)
- The creator (`created_by`) is the person who instructed or approved the filing, or the AI that filed without a human's check. When filing on a human's instruction or approval, pass `--created-by human` so the user is the creator. In an automatic step that files without a human's check (only where the board's `governance.create` lets an agent file without asking), do not pass it (it becomes `<user>/agent`)
- The assignee (`assignee`) is optional. If you will continue advancing it, use `--assignee agent`. If a human will advance it, use `--assignee human`. Claim overwrites it with the claiming actor

## Labels

Read the state of the axes with `dg --json --actor agent label list`. When `state` is not `on` (the axes are not decided, or the board decided not to use them), the labels are free as before: attach the names that fit, and skip the rest of this section.

When `state` is `on`, choose the labels of each ticket from the vocabulary, axis by axis:

- **Pick the main one per axis**: read the descriptions of the labels of the axis, and attach the one that fits the ticket best. Attach one per axis, not every label that touches it
- **Create new vocabulary only when it will be reused**: when no label of the axis fits, create a new one only when it would go on two or more tickets of the same filing (one `ticket create` or `ticket import`), or more tickets of the same kind are expected to follow. Otherwise leave the axis empty. An axis may stay empty
- **Describe a new label in one line** that tells what goes in and what does not (for example "Kanban and backlog screens of the web view; not the VS Code settings screen"). Its name follows the rules in `dg label add --help`
- **Show new vocabulary in the approval table**: in the labels column, mark each new label as new (in the human's language, for example 「新規」), and list each new label once, with its axis and description, under the table. The human approves it together with the filing
- **Add it before filing**: after approval, run `dg --json --actor agent label add <name> --axis <axis> --description "<description>"` for each new label, then file. Writing the vocabulary is judged by the Workflow's `governance.labels`, which follows the approval rule of `dg guide overview`: pass `--approved-by human` only when the human approved the table that showed the label. On `TRANSITION_REJECTED`, file the tickets without that label and give the human the exact command to run
- Labels that procedures attach (`audit-<S>`, `release-<S>`, and the like) are not vocabulary: attach them as those procedures say

## Origin of a defect

- A ticket that fixes a defect which got past a merged ticket's review (wrong behavior, or documents that should have been fixed in that same change) gets `origin` (the IDs of those merged tickets) and `origin_cause` (the cause kind, one of the kinds of a review finding's `cause`; their meaning is in `dg run review-result --help`). Use `unknown` when you cannot tell
- `origin` takes existing tickets only. The temporary keys of the same draft are refused
- Leave both out for findings the review judged out of scope, cleanup of light findings a review left, drift from before the change, retro Tries, and feature additions

## Draft format (import)

```yaml
- key: schema # Temporary key used only inside this draft
  title: Decide the schema
  summary: …
  acceptance: [criterion 1, criterion 2] # Goes into the checklist of the body template
  epic: e3 # Existing Epic. Optional
  iteration: s3 # Existing Iteration. Optional
  priority: high # low / medium / high. Default is medium
  gate: high # Quality gate level: high / low / free. Default is high. Lower it only on a human's instruction
  labels: [backend]
  origin: [t9] # Existing tickets whose merged change caused the defect. Optional, for a defect fix only (see "Origin of a defect")
  origin_cause: tests # Cause kind of the defect. Optional, and only with origin (dg rejects it without origin)
  created_by: human # Creator. If omitted, the acting actor (for you, <user>/agent)
  assignee: agent # Assignee. Optional
- key: api
  title: Implement the API
  depends_on: [schema] # Temporary key or existing ID (t9)
  body: | # Whole body instead of summary. Keep the headings ## Summary and ## Acceptance criteria exact
    ## Summary

    …

    ## Acceptance criteria

    - [ ] …
```

- In an unquoted value, "a space followed by #" and everything after it become a YAML comment and are dropped. Write a value containing `#` (such as `#/config`) inside quotes, or in the body with `|`
- In the body items (title, summary, acceptance, body), a trailing comment on an unquoted value is refused (the error message says how to fix it). Trailing comments and comment-only lines are allowed in other items

## Priority criteria

Choose `priority` by these criteria (they can be changed in `priority` of `config.yaml`).

- high: {{priority.high}}
- medium (default): {{priority.medium}}
- low: {{priority.low}}

## How to write a good ticket

- The title is one line where "what is done, and how" is clear at a glance. Write it by the result, not the means of implementation
- The body has `## Summary` and `## Acceptance criteria` (a `- [ ]` checklist). Keep these headings as written; dg reads them literally (it also reads the Japanese names `## 概要` and `## 受け入れ条件` of older tickets). `dg lint` flags a missing section and a section with no items
- Write the references you looked up while filing in an optional `## References` section (dg also reads `## 参考`). It is passed to the agent that works the ticket. It also helps the planner (`dg guide plan`) connect tickets whose reference files overlap with `after` instead of running them in parallel, and gives humans (and the reviewer) a filing-time estimate to compare with the PR. Write the file paths you expect to change as an estimate, as paths from the top of the repository. `dg lint` flags a path that is not in the repository, so write `(new)` right after the path of a file the ticket will create (such as `src/feature.ts (new)`). You may write requirement IDs, ADR numbers, related ticket IDs, file paths, function names, and command names. Do not include line numbers or copies of docs (they go stale quickly), and do not write how to change it (the means of implementation). The section is optional, and `dg lint` does not flag its absence
- When a ticket changes the shape of a value (its keys, its type, or its allowed values), a wording (such as a message or a term), or a way of comparing (such as case-sensitive matching), search the repository for every place that reads that value and every place that uses the same wording or the same comparison: the commands, the screens, comments, test names, the callers, and the documents that state it. List each place you find in the scope or in `## References`, so that none of them is left unchanged
- Acceptance criteria are sentences whose truth can be judged by looking at the PR or the deliverable
- Add a requirement document or ADR as an acceptance criterion only when the decision needs a migration to reverse, is a promise to users or a data shape, is a choice of structure or technology, or rejects a plausible alternative. Otherwise, make the criterion show the promise through tests and comments
- One ticket should be sized to finish in one PR. If it is large, split it and connect the parts with `depends_on`
- When a ticket reaches 7 or more acceptance criteria, recommend splitting it (in deguboard's own development, 9 of 10 tickets with 7 or more criteria needed rework). If you do not split it, show a human the reason to proceed with one ticket
- Work that needs no PR (data maintenance, checks, research) says so in the summary. Make its acceptance criteria sentences whose truth can be judged from data or a report
- To group tickets by purpose, use an Epic (see existing ones with `dg --json --actor agent epic list`. If there are none, propose creating one)

## What not to do

- Do not create a dependency cycle (it is refused at creation)
- Do not add a ticket to a closed Epic (it is refused)
- Do not change `status` without starting work. A filed ticket stays todo
- Do not set `gate` to `low` or `free` without a human's instruction. The level decides which conditions the PR must meet (see the "Quality gate" section of `dg guide review`). On a ticket that already exists, only a human can lower it (dg refuses the agent's `ticket update --gate`)
- When the result has `provisional: true`, do not tell a human the ID as final (see `dg guide overview`)

{{choices}}

## Choosing the next step

When you have reported the result (including when you stopped), ask with these choices.

- **Assign** (recommended): put the filed tickets into Iterations and Epics by the steps of `dg guide assign` (if a Skill is available, `/dgassign <ID...>`)
- **Make a plan**: if no assignment is needed, decide the order of advancing by the steps of `dg guide plan` (if a Skill is available, `/dgplan <ID...>`)
- **Discuss**: when the filed tickets still have open points to decide (what is unclear, or which option to take), discuss them with a human by the steps of `dg guide discuss`, with the filed IDs (if a Skill is available, `/dgdiscuss <ID...>`)
- **Stop here**
