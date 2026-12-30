// すべてのコマンド。入口（CLI・HTTP・Webview・MCP）はこの配列を写す

import { askCommands } from "./ask.js";
import { branchingCommands } from "./branching.js";
import { briefCommands } from "./brief.js";
import type { AnyCommand } from "./define.js";
import { epicCommands } from "./epic.js";
import { historyCommands } from "./history.js";
import { iterationCommands } from "./iteration.js";
import { labelCommands } from "./label.js";
import { metricsCommands } from "./metrics.js";
import { planCommands } from "./plan.js";
import { retroCommands } from "./retro.js";
import { runCommands } from "./run.js";
import { setupCommands } from "./setup.js";
import { ticketClaimCommands } from "./ticket-claim.js";
import { ticketCommands } from "./ticket.js";
import { workflowCommands } from "./workflow.js";
import { hookCommands } from "./hook.js";
import { gateCommands } from "./gate.js";
import { nextCommands } from "./next.js";
import { flowCommands } from "./flow.js";
import { checkpointCommands } from "./checkpoint.js";
import { prCommands } from "./pr.js";
import { readyCommands } from "./ready.js";
import { mergeCommands } from "./merge.js";

export const commands: readonly AnyCommand[] = [
  ...setupCommands,
  ...branchingCommands,
  ...ticketCommands,
  ...ticketClaimCommands,
  ...iterationCommands,
  ...epicCommands,
  ...planCommands,
  ...historyCommands,
  ...metricsCommands,
  ...retroCommands,
  ...labelCommands,
  ...workflowCommands,
  ...runCommands,
  ...askCommands,
  ...hookCommands,
  ...gateCommands,
  ...prCommands,
  ...readyCommands,
  ...mergeCommands,
  ...nextCommands,
  ...flowCommands,
  ...checkpointCommands,
  ...briefCommands,
] as AnyCommand[];

/** 群のエイリアス（`sprint` は `iteration`） */
export const GROUP_ALIASES: Readonly<Record<string, string>> = { sprint: "iteration" };

/** 名前（エイリアスも可）でコマンドを引く。list を渡せばその中から引く */
export function findCommand(
  name: string,
  list: readonly AnyCommand[] = commands,
): AnyCommand | undefined {
  const [group, ...rest] = name.split(".");
  const canonical = [GROUP_ALIASES[group ?? ""] ?? group, ...rest].join(".");
  return list.find((c) => c.name === canonical);
}
