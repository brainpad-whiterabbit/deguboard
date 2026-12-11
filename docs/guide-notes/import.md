Before you write a ticket's acceptance criteria or its scope, open the files (Read, or search them with Grep) and confirm that every section number, file path, and function name you are about to write exists under that number, path, and name now. Write only what you confirmed, never from memory or copied from an earlier ticket.
Basis: in s36, 10 light review findings were caused by the tickets themselves (t984 cited the config items as requirements section 5.1 instead of 5.10). Drop this rule when the light findings caused by tickets (reviews.causes.light.ticket) stay at 5 or fewer for 3 Iterations in a row.

When a ticket would change a screen in more than one state (such as several states of a checklist, or a screen and what it shows afterwards), file one ticket per state, and chain them with depends_on when one needs another.
Basis: in s44, t1207 put the three states of the setup checklist and the mark shown after setup in one ticket, which grew to +1182 -98 lines and took 3 review rounds (the most per reviewed ticket in s44). Drop this rule when no ticket that changes a screen takes more than 2 review rounds for 3 Iterations in a row.

When a ticket changes what a command does, its `## References` section names that command's help, the guide that gives its steps, and each file it expects to add, marked `(new)`.
Basis: in s50, the ticket-caused review findings were 0.462 per reviewed ticket (ticket-cause-findings-per-reviewed), and t1315 alone had 3 of them. Drop this rule when ticket-cause-findings-per-reviewed stays at grade A (0.2 or lower) for 3 Iterations in a row.
