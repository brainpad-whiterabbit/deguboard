// 今の設定が作るブランチ戦略を読むだけで返す config.branching（要件 5.10）。結果を決めるのは git もファイルも読まない
// model/branching-graph.ts の branchingViewOf で、ここは config の値と、終わっていない Epic・Iteration の base を集めて渡すだけ。
// 設定画面はこの結果を描くだけにし、CLI とエージェントも同じ答えを読む

import { z } from "zod";
import {
  branchingViewOf,
  WORK_BRANCH_FORM,
  type BranchingGroupFacts,
  type BranchingView,
} from "../model/branching-graph.js";
import { BRANCHING_MODES } from "../model/branching.js";
import type { BaseCreated } from "../model/common.js";
import { defineCommand, ok } from "./define.js";
import { sortedDocs } from "./helpers.js";

// 結果の型（設定画面が描くときに読む）
export type {
  BranchingFork,
  BranchingGraph,
  BranchingLane,
  BranchingMerge,
  BranchingView,
} from "../model/branching-graph.js";
export type { BranchingMode, BranchingReading } from "../model/branching.js";

const groupFacts = (data: {
  id: string;
  base?: string | undefined;
  base_created?: BaseCreated | undefined;
}): BranchingGroupFacts => ({
  id: data.id,
  base: data.base,
  baseCreated: data.base_created?.branch,
});

export const configBranching = defineCommand({
  name: "config.branching",
  group: "setup",
  summary:
    `Show the branching strategy that the current settings make, without writing anything: the mode read from config's git.base_branch, git.label_bases, git.label_prefixes, git.promotions, and merge.base_methods, and the data of its git graph. ` +
    `mode.mode is one of ${BRANCHING_MODES.join(", ")}, with the mode's values beside it: github-flow has base; long-lived (the base plus long-lived branches) has base and branches (the patterns of the long-lived branches, such as feature/* or release/*); git-flow has develop, main, hotfixLabel, and hotfixPrefix; env has base and envs (the environment branches, in the order they are promoted through). It is custom, with no values, when no mode makes exactly these five values. The mode is not recorded anywhere: it is read from the values every time, and dg does not change what it does by it. ` +
    `graph shows what dg does under the current rules, for the config values and the base branches of the open Epics and the Iterations that are not closed. Git is not read, so it does not tell which branches exist. ` +
    `graph.lanes: each lane has name, kind, base, default, labels, epics, and iterations. kind branch is a long-lived branch that the settings, an Epic, or an Iteration name (default: it is git.base_branch; labels: the labels that git.label_bases sends here; epics and iterations: the ones whose base it is). kind pattern is a pattern of merge.base_methods with a *, standing for the branches it matches. kind work stands for the work branches of the tickets based on the lane named by base: name is the form of their names (${WORK_BRANCH_FORM}, or <prefix>/${WORK_BRANCH_FORM} under a rule of git.label_prefixes) and labels are the labels whose rules lead a ticket to it (empty: the tickets no rule applies to). A work lane is told apart by its name and base together; a prefix rule whose label has no base rule is drawn on git.base_branch. A branch or pattern that only merge.base_methods names gets a work lane unless git.promotions promotes into it. ` +
    `graph.forks: { from, to, kind, created }, where the branch named by to is cut from the one named by from. kind work: dg ticket claim cuts a work branch (to is the name of the work lane and from is its base). kind base: the base of an Epic or an Iteration, which the first claim creates from git.base_branch when the code remote does not have it; created tells whether dg recorded that it created it (null for kind work). ` +
    `graph.merges: { from, to, kind, method, refused }, where the branch named by from is merged into the one named by to. kind work: a work branch is merged into its base (from is the name of the work lane and to is its base). kind promote: a promote ticket merges the long-lived branch from into to, for each entry of git.promotions and for each Epic base that dg created (into the to that git.promotions gives it, or else git.base_branch), as dg next suggests. method is what the merging command chooses when --method is omitted (dg pr merge --help; with review.mode local, dg merge --help), and refused is true when review.mode is local and method is not squash, which dg merge refuses`,
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    // 同じ文脈で config.set した後も今の値を出すよう、ctx.config（開いたときの写し）でなく store から読む。
    // 5 つの値はどれもチームだけが持つので、個人の設定を重ねた値でも同じ
    const config = ctx.store.config;
    return ok<BranchingView>(
      branchingViewOf({
        values: config,
        mergeMethod: config.merge.method,
        reviewMode: config.review.mode,
        epics: sortedDocs(ctx.store.epics.values())
          .filter((d) => d.data.status === "open")
          .map((d) => groupFacts(d.data)),
        iterations: sortedDocs(ctx.store.iterations.values())
          .filter((d) => d.data.status !== "closed")
          .map((d) => groupFacts(d.data)),
      }),
    );
  },
});

export const branchingCommands = [configBranching];
