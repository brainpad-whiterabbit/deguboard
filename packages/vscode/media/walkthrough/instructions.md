# 4. Write the agent instructions

dg does not write or change your agent instructions (`CLAUDE.md`, `AGENTS.md`). The Skills and `dg guide` keep the work on the board only when a request goes through them. A request that matches no Skill, such as "fix this bug", is worked on directly, with no claim and no ticket. A few lines in the agent instructions keep such work on the board:

```markdown
## Tickets

- Read and write tickets with `dg`. Do not edit `.git/deguboard/` directly.
- Start work with `dg ticket claim <id>`, and write the ticket ID (such as `t12`) in the PR body.
- When dg refuses an operation (`TRANSITION_REJECTED` or `REJECTED`), ask a person to run it or to choose the way out.
- Release: <your release steps>
```

If `dg` is not on the agent's PATH, also write how to call it. What else to write, and what not to copy into the agent instructions, is in [Write the agent instructions](https://github.com/brainpad-whiterabbit/deguboard/blob/main/docs/usage.md#write-the-agent-instructions).
