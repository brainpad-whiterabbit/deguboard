# Recording a Run (run)

A Run is the record of one piece of work, and it keeps the usage (tokens). This guide covers only the claim and PR recording when the parent does the work itself, and cleaning up a stopped Run.

When dg hooks reach the session, implementation and fixes are always asked of a subagent with the mark, and only those subagents have Runs: the parent's claim opens none, and work the parent does itself (such as work that needs no PR) keeps none (see "Who implements and fixes" in `dg guide work`). The parent opens a Run itself only when no dg hook reaches the session.

## When the parent opens the Run itself

This section applies only when no dg hook reaches the session.

- dg tells only Claude Code from the environment. Any other agent adds `--agent <its name>` to the claim, to the claim for a fix, and to `run start`. Without it, the claim opens no Run (it only warns) and `run start` is a usage error
- Call the claim that opens a Run alone, and do not chain other commands to it (if the ID shows up late in the conversation record, the responses of Runs stacked in the same conversation cannot be told apart correctly)
- `ticket claim` (with `--agent` as above) opens the implementation Run. Its step is `implement`. The ID is in `data.run`. Pass `--approved-by human` or `--auto` on it as the "Before and after claim" section of `dg guide work` says (claiming again for a fix, below, needs neither)
- `ticket update --pr <number>` closes the implementation Run as `success` (finished_at is the time the PR was created). `run finish` is not needed. When config's `review.mode` is `local` (no PR), close it after committing with `run finish <Run ID> --result success`, as `dg next` says. For work that needs no PR, `ticket move` to done or review closes it
- To stop, `ticket unclaim` closes it as `failure`. To leave a reason, first run `run finish <Run ID> --result failure --error <reason>`
- To fix findings yourself, claim a ticket that you already claimed and that has a PR, with `ticket claim <id> --retry-reason <one-line summary of each finding>`. Repeat it once per finding. The ticket does not change, and the fix Run (step `fix`) opens. The start of the next review Run or `sync` closes it at the time of the last push
- Keep each reason to one line, and do not write secrets, command strings, or paths

## Stopped Run

Find a Run that is still open and has not returned with `dg --json --actor agent run list --running --ticket <id>`, and close it with `run finish <Run ID> --result interrupted --error <reason>`. After that, follow `dg next` for the next step.
