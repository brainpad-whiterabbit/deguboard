# How it works

English | [日本語](how-it-works.ja.md)

This page shows how deguboard is put together, what each Run records from start to end, how a ticket's base branch is chosen and how stacked work and integration fit in, and how it compares with a ticket tool and MCP. How to do things is in the [usage details](usage.md), the promises are in [requirements.md](requirements.md) (written in Japanese), which is the source of truth, and the reasons for the decisions are in the [ADRs](adr/README.md). This page does not copy them.

## Overview

![Architecture of deguboard: people and agents go through the entry points, the VS Code extension, the CLI and MCP, and dg hook (dg serve is for development only); every entry point calls the same commands of Core, which reads and writes the data branch, the work branches, and deguboard-local on this machine, and connects to the Git remote, GitHub, and the transcripts](images/how-it-works.svg)

Arrows show the direction of dependency and calls. People and agents go through the entry points, and every entry point calls the same commands of Core. Only Core reads and writes the data.

- **Entry points**: the VS Code extension, the CLI and MCP, and `dg hook` only map the same commands of Core and hold no logic. `dg serve` is an HTTP server for development only (layout checks and screenshots, see `dg serve --help`), not an entry point for users ([ADR-027](adr/ADR-027-screen-vscode-writes-and-asks.md)). The judgment for a hook event (what opens or closes a Run, what a tool call refuses) is also in Core, and the CLI's fast path for hooks calls the same functions. An operation on a screen and an agent's `dg` call give the same result
- **Core**: holds the domain model, storage, the board's Workflow, Git sync and reconcile, Run records, and the guide texts. What differs between agent products (hook input, how to read transcripts) is kept inside `agents`. The rule of which package may depend on which is in [ADR-033](adr/ADR-033-architecture.md)
- **Data**: tickets, Epics, Iterations, Plans, and Runs are files, one per item, on an orphan branch (`deguboard` by default, set by `git.data_branch`) of the data remote (`git.data_remote`: empty for the code's remote, or a remote's name, or a repository's URL). Pushing it shares them with your team. The review findings of a ticket that are still open are kept there too (`reviews/<ticket>.yaml`), so that whoever takes the ticket over gets them, and are deleted when the work on the ticket stops (it goes back to todo, is done or abandoned, or is deleted). Where it is kept can be changed: see [Keep the data in another repository](usage.md#keep-the-data-in-another-repository), [Keep the data on this machine only](usage.md#keep-the-data-on-this-machine-only), and [Keep several kanbans in one repository](usage.md#keep-several-kanbans-in-one-repository). There is no server or database. The records of running Runs, the records of the sessions that claimed tickets, the reservations of Plans and tickets, and the locks stay in `deguboard-local/` on your machine, outside Git
- **Reconcile**: `dg sync` reads the facts of work branches and PRs, and moves tickets forward (to review when the PR is ready, to done when it is merged)
- **Agents**: read the steps from the Skills or `dg guide <topic>`, and carry out the next step that `dg next` returns with `dg`. Runs are recorded not by the agent but by the harness's hooks, through `dg hook` (see [How Runs are recorded](#how-runs-are-recorded) and [ADR-025](adr/ADR-025-runs-by-hooks.md))

## How the agent decides the next step

An agent does not carry the steps in its memory. Each time it asks `dg next`, dg derives the stage from the facts of the ticket, its work branch, its PR, its Runs, its Plan (approval and waits), and its gate level, and returns one next step. The stage is not stored, so after a stop the same question resumes the work.

![How the agent asks dg next and carries out the one step it returns: dg derives the stage from facts such as ticket state, work branches, PRs, Runs, Plans (approval and waits), and gate level; the agent carries out the step and asks again; decisions only a person makes come back as a question](images/how-it-works-next.svg)

The agent carries out only the one step that dg returns, then asks again. A decision that only a person makes, such as approving a merge, is returned by dg as a step that asks a person.

### Rules of this section

- The steps are in dg (the Skills, `dg guide`, and `dg next`; the Skills are also steps that dg ships): the agent looks at the facts and carries out the one step returned
- The stage is not stored, so when the work stops, `dg next` resumes it from the same facts
- Decisions that a person makes (approving a merge, release, or stopping a ticket) are stopped by dg, which asks. The gate level changes whether the review is done

### Linked, not written here

- The steps and how each runs → `dg guide work` and `dg next --help`
- The conditions of the quality gate → [Quality gate levels](usage.md#quality-gate-levels) and `dg gate --help`
- Why the steps are in dg, not in the guide text → [ADR-011](adr/ADR-011-procedure-in-code.md) and [ADR-030](adr/ADR-030-flow-and-guide-in-core.md)

## How Runs are recorded

A Run is the record of one piece of AI work (implement, review, or fix), with its usage (tokens) and time. Each colored span below is one Run. The parent session's work outside the spans is in no Run.

```mermaid
sequenceDiagram
  participant H as Human
  participant P as Parent session
  participant K as Hooks (Claude Code)
  participant D as dg
  participant S as Subagent

  Note over P,D: Not in any Run (the parent's own work)
  K->>P: Session start puts the actor and session ID in the environment
  P->>D: ticket claim --no-run --approved-by human (todo → in_progress)

  rect rgba(80,140,255,0.18)
  Note over K,S: Run 1 — implement (usage from the subagent's transcript only)
  P->>S: Launch with the mark "deguboard: ticket=t12 step=implement"
  K->>D: Open the Run (it starts at the launch)
  S->>D: gate --only verify, draft PR
  S-->>P: Asks a question and stops
  P-->>S: Answers (the same Run goes on, the wait is counted apart)
  K->>D: On stop, a PR exists → close the Run
  end

  P->>D: Record the acceptance marks and the PR number

  rect rgba(255,170,60,0.18)
  Note over K,S: Run 2 — review
  P->>S: Launch with the mark step=review
  K->>D: Open the Run
  S->>D: run review-result (findings, pass or not)
  K->>D: On stop, the result is recorded → close the Run
  end

  rect rgba(80,200,120,0.18)
  Note over K,S: Run 3 — fix
  P->>S: Launch with the mark step=fix
  K->>D: Open the Run
  S->>D: push, run retry-reason
  K->>D: On stop, a push after the start exists → close the Run
  end

  Note over P,D: Not in any Run
  P->>D: pr ready (reconcile: in_progress → review)
  H->>P: Approve the merge
  P->>D: pr merge, clean up (review → done)
  K->>D: Session end closes any subagent Run left open
```

### What a Run covers

- **Opens**: when the parent launches a subagent with the mark `deguboard: ticket=<id> step=<step>` on the first line of its request, the hook opens that Run. A launch without the mark (such as research) is not a Run
- **Closes**: when the subagent stops and the fact that ends the step exists (a PR for implement, a recorded result for review, a push after the start for fix). When `review.mode` is `local` and the code has no remote, there is no PR and no push: implement closes on a commit on the work branch after the start, and fix on a commit there too. Without the fact, the Run stays open and waits, and the work after a resume counts in the same Run
- **Usage**: counted only from that subagent's transcript, never from numbers the agent reports, and only when `metrics.read_transcripts` is true (the default; set it to false to stop, see [Count tokens](usage.md#count-tokens)). The parent session's tokens are in no Run

### Cases not drawn

- At gate `low`, there is no review Run, but a fix Run opens when a merge of the base before ready stops on a conflict. At `free`, there are no review or fix Runs ([Quality gate levels](usage.md#quality-gate-levels))
- Where the hooks reach the session, only marked subagents have Runs. An agent's `ticket claim` opens no Run there, and work the parent does itself (such as work that needs no PR) is in no Run
- Where the hooks do not reach the agent, the Runs of marked subagents are not recorded, and work the parent does itself gets its Run from the claim (a repeated claim and `run start` also open one). Agents other than Claude Code must pass their name with `--agent`: without it, claim opens no Run and `run start` is a usage error. Check with `dg hooks check` ([Use other agents](usage.md#use-other-agents))
- Usage, tool counts, and the seconds a Run waited for its parent or ran checks and tests stay empty when `metrics.read_transcripts` is false (true by default) or the machine sets `DEGUBOARD_NO_TRANSCRIPTS`. All four are counted only for Claude Code ([Count tokens](usage.md#count-tokens))
- Before ready at gate `high` or `low`, when the remote work branch does not contain the current base, `dg next` returns a step to merge the base in and push, and opens no Run (details in `dg next --help`)
- Edge cases, such as what a crashed session leaves, a review result that no Run owns, and a fix Run still open at the next boundary, are in `dg hook --help` and [ADR-025](adr/ADR-025-runs-by-hooks.md)

## How branches are chosen

Each ticket has a base branch: the branch its work branch is cut from, and the branch its PR merges into. The base is decided once, when the ticket is claimed, and is recorded on the ticket. How to choose a strategy with the settings is in [Choose a branching strategy](usage.md#choose-a-branching-strategy).

### Where the base comes from

```mermaid
flowchart LR
  T["Ticket's own base<br/>(set at create or update)"] -->|set| R["Use it"]
  T -->|not set| E["Epic's base"]
  E -->|set| R
  E -->|not set| I["Iteration's base"]
  I -->|set| R
  I -->|not set| F["Feature mode, and the ticket<br/>is in an Epic or Iteration of its unit"]
  F -->|yes| W["e3-login or s5-search<br/>(claim names it and writes it as their base)"]
  W --> R
  F -->|no| D["git.base_branch"]
  D --> R
  R --> C["claim records base and its source<br/>(base_from)"]
  C --> U["Cutting the work branch, the quality gate,<br/>the merge, sync, and cleanup read this base"]
```

In the feature mode (`git.branching.mode: feature`), a claim that cuts a work branch gives the ticket's Epic (or its Iteration, by `git.branching.unit`) a feature branch as its base when no base is written. The branch is named `<ID>-<value>` (`e3-login`), with the short English words that the claim gives, or the ID alone without them. The claim writes that name as the base of the Epic or the Iteration, and creates the branch from `git.base_branch` when the remote does not have it. Later tickets read it as a written base, also after the mode returns to `github-flow`.

The ticket's labels do not choose its base. The recorded base does not follow later changes to the config, the Epic, or the Iteration. Only `dg ticket update --base` and the retargeting of stacked work below change it.

The ticket's screen shows its recorded base in the "Work" group, with the source (`base_from`) beside it when it is not the ticket's own. `dg ticket show` gives `base` and `base_from`. The Epic and Iteration screens show the base they name, which is where their tickets' base comes from when they have none of their own.

### Integration and stacked work

Each diagram shows one case. The ticket names are examples.

**Integration (a promote ticket).** A long-lived branch, here the feature branch `e3-login`, is merged into `main`. The promote ticket records two branches: `from`, the branch to merge (`e3-login`), and `to`, the branch it goes into (`main`). Its work branch is `from` itself and its base is `to`, so the PR's head is the long-lived branch itself. When dg created `from` as the base of an Epic or an Iteration and every ticket of that Epic or Iteration is done, `dg next` suggests filing the promote ticket into `git.base_branch`; a person approves the filing. Until the branch is merged, dg refuses to close that Epic or Iteration. For any other pair of branches, such as `develop` into `main`, dg suggests nothing, and a person files the ticket with `dg ticket create "<title>" --promote-from <from> --promote-to <to>`.

```mermaid
gitGraph
  commit id: "main"
  branch e3-login
  commit id: "t20 work"
  commit id: "t21 work"
  checkout main
  merge e3-login id: "t30 promote (merge commit)"
```

**Stacked work.** Ticket t11 is based on the work branch of t10: `dg ticket update t11 --base t10-a` sets that, and claim then cuts t11's work branch from `t10-a`, so its PR points at `t10-a`. When t10 becomes done, `dg sync` rewrites t11's base to t10's base (`main`), points its PR at `main`, and merges `main` into t11's branch. It does not rebase, so pushed commits are kept.

```mermaid
gitGraph
  commit id: "main"
  branch t10-a
  commit id: "t10"
  branch t11-b
  commit id: "t11"
  checkout main
  merge t10-a id: "t10 merged"
  checkout t11-b
  merge main id: "sync brings main in"
  commit id: "t11 continues"
```

### Rules of this section

- The base is recorded at claim, from the first source that applies at that time, and is judged against that record afterwards (the recorded source is kept as `base_from`)
- A promote ticket uses its long-lived branch `from` as the work branch and records `to` as its base before any other source
- Stacked work is retargeted by `dg sync`, after the earlier ticket is done, and the earlier work branch is kept until then

### Linked, not written here

- The order of the sources, what claim records, and what it refuses → `dg ticket claim --help`
- Which suggestions `dg next` makes, and when → `dg next --help`
- How stacked work is retargeted, and what it does not do → `dg sync --help`
- Why the base is recorded per ticket, and why dg has two branching modes → [ADR-039](adr/ADR-039-branching.md)
- Why a merge between long-lived branches is a ticket of its own, and which one `dg next` suggests → [ADR-040](adr/ADR-040-promote.md)

## Compared with a ticket tool and MCP

With an MCP server added to a ticket tool such as Jira, Redmine, or GitHub Projects, agents can read and write tickets too. That setup gives the tickets a home, but how the work proceeds, and whether the rules are kept, is left to the agent's instructions. deguboard puts the development flow itself in dg, and agents proceed by dg's judgment. The table compares the two setups; ✅ marks the side with the advantage.

| Axis                | Point                 | Ticket tool + MCP                                                                                | deguboard                                                                                                                                                                  |
| ------------------- | --------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hand work to agents | What to do next       | The agent decides from its instructions and the conversation                                     | ✅ dg returns the one next step from the facts of the ticket, its work branch, its PR, and its Runs                                                                        |
|                     | Stop and resume       | Picking up again relies on the conversation's context and on what a person explains              | ✅ The stage is not stored but derived from the facts, so the same request resumes the work                                                                                |
|                     | Parallel work         | A person or the agent prepares the work branches and working copies                              | ✅ A claim creates a work branch and a worktree per ticket, and agents implement the tickets that are not blocked in parallel                                              |
| Rules and approvals | Human approval        | Where to ask a person is written in the instructions, and keeping to it is up to the agent       | ✅ The Workflow decides which operations need a person, and dg refuses an agent's operation that has no recorded approval or that only a person may do                     |
|                     | Quality gate          | Can be built with CI checks and branch protection                                                | Judges the checks and an independent review by a separate agent against the reviewed commit, at the ticket's gate level; merging a PR that fails needs a person's approval |
|                     | Agent mistakes        | The agent acts within what its MCP token allows; keeping to the steps relies on the instructions | ✅ dg refuses operations that break the rules. The hooks stop merges and data edits that bypass dg, and dg finds a data edit that slipped past at its next command         |
| Measure and improve | Records of agent work | No record per piece of agent work                                                                | ✅ The hooks record the time and rework of each piece of work (Run), and the tokens unless you turn it off                                                                 |
|                     | Retrospective metrics | Rich metrics of human work, such as velocity and burndown                                        | Computes the trends of the metrics your team chose from the Run records, and files improvements as tickets                                                                 |
| Made for teams      | Concurrent edits      | ✅ A server keeps the one copy, so conflicts are rare                                            | Merged field by field automatically; for a conflict it cannot merge, it shows both values and a person chooses                                                             |
|                     | Who can see the board | ✅ People outside engineering can see it on the web, with fine-grained permissions               | People who clone the repository and use VS Code or the CLI                                                                                                                 |
|                     | Other services        | ✅ Many integrations                                                                             | Git and GitHub only                                                                                                                                                        |
| Setup and operation | Where the data lives  | An external service or server; agents read it through MCP with credentials                       | ✅ A branch of your repository; anyone who clones it, person or agent, reads the same board                                                                                |
|                     | Setup effort and cost | A service subscription, or a server to run                                                       | ✅ Install the extension and follow the checklist. MIT licensed, with no server                                                                                            |

Today, the hooks work in full only in Claude Code. Other agents that can run a shell (Codex, Copilot CLI, and others) get the same judgment from the Workflow and the quality gate, but their Runs are recorded only from the ticket operations (a claim with `--agent` opens the implement Run) and their own `dg run` calls, without token usage, and nothing stops, on the spot, a merge or a data edit that bypasses dg (dg finds such a data edit the next time it runs and stops writing). The differences are in [Use other agents](usage.md#use-other-agents) in the usage guide.
