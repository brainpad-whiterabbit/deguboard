# 4. Write the agent instructions

Add lines like these to your agent instructions (`CLAUDE.md`, `AGENTS.md`), so that a request that matches no Skill goes on the board too:

```markdown
## Tickets

- Read and write tickets with `dg`. Do not edit `.git/deguboard/` directly.
- Start work with `dg ticket claim <id>`, and write the ticket ID (such as `t12`) in the PR body.
- When dg refuses an operation (`TRANSITION_REJECTED` or `REJECTED`), ask a person to run it or to choose the way out.
- Release: <your release steps>
```

Why, what else to write, and what not to copy are in [Write the agent instructions](https://github.com/brainpad-whiterabbit/deguboard/blob/main/docs/usage.md#write-the-agent-instructions).
