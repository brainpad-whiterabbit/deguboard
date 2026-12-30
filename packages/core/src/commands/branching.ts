// 今の設定が作るブランチ戦略を読むだけで返す config.branching（要件 5.10）。結果を決めるのは git もファイルも読まない
// model/branching-graph.ts の branchingViewOf で、ここは config の値と、終わっていない Epic・Iteration の base を集めて渡すだけ。
// 設定画面はこの結果を描くだけにし、CLI とエージェントも同じ答えを読む。
// config.branching.set は、選んだモードと中の値からブランチ戦略の値を作ってチームの config.yaml に 1 回で書く（ADR-039）。
// 値と前後を決めるか断るかは git・ファイルを読まない branching-set-judge.ts の decideBranchingSet で、ここは今のチームの値を渡し、
// config.set と同じ権限と base の記録を通して書く。書いた後の値が作るグラフも返す（設定画面が保存の前の下見に描く）

import { z } from "zod";
import {
  branchingGraphOf,
  branchingViewOf,
  WORK_BRANCH_FORM,
  type BranchingFacts,
  type BranchingGraph,
  type BranchingGroupFacts,
  type BranchingView,
} from "../model/branching-graph.js";
import { OperationError } from "../errors.js";
import { withWrite } from "../git/write.js";
import {
  BRANCHING_CONFIG_KEYS_TEXT,
  BRANCHING_MODES,
  BRANCHING_UNITS,
  type BranchingChange,
  type BranchingMode,
  type BranchingReadValues,
} from "../model/branching.js";
import type { BaseCreated } from "../model/common.js";
import { nestedConfigValue } from "../model/config.js";
import {
  decideBranchingSet,
  flagsOf,
  type BranchingSetInput,
  type BranchingSetPlan,
} from "./branching-set-judge.js";
import { BASE_PIN_NOTE, pinBaseBeforeChange, TEAM_GOVERNANCE_NOTE } from "./config.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { sortedDocs } from "./helpers.js";
import { hasRecord, permissionFields, recordNote, requireOperation } from "./permission.js";

// 結果の型（設定画面が描くときに読む）
export type {
  BranchingGraph,
  BranchingLane,
  BranchingMerge,
  BranchingView,
} from "../model/branching-graph.js";
export type {
  BranchingChange,
  BranchingMode,
  BranchingModeName,
  BranchingModeValues,
  BranchingUnit,
  ModeValueInput,
} from "../model/branching.js";
// 設定画面のテストが config.branching の starts・inputs・choices と、config.branching.set の前後とグラフを core と同じ決まりで組む
export { branchingGraphOf } from "../model/branching-graph.js";
export { branchingStartsOf, MODE_VALUE_CHOICES, MODE_VALUE_INPUTS } from "../model/branching.js";
export { decideBranchingSet } from "./branching-set-judge.js";

const groupFacts = (data: {
  id: string;
  base?: string | undefined;
  base_created?: BaseCreated | undefined;
}): BranchingGroupFacts => ({
  id: data.id,
  base: data.base,
  baseCreated: data.base_created?.branch,
});

/**
 * values が作るグラフを決める事実を、今のカンバンから集める。値のほかは、同じ文脈で config.set した後も今の値を出すよう、
 * ctx.config（開いたときの写し）でなく store から読む
 */
function branchingFacts(ctx: CommandContext, values: BranchingReadValues): BranchingFacts {
  const { config, epics, iterations } = ctx.store;
  return {
    values,
    mergeMethod: config.merge.method,
    reviewMode: config.review.mode,
    epics: sortedDocs(epics.values())
      .filter((d) => d.data.status === "open")
      .map((d) => groupFacts(d.data)),
    iterations: sortedDocs(iterations.values())
      .filter((d) => d.data.status !== "closed")
      .map((d) => groupFacts(d.data)),
  };
}

export const configBranching = defineCommand({
  name: "config.branching",
  group: "setup",
  summary:
    `Show the branching strategy that the current settings make, without writing anything: the mode read from config's ${BRANCHING_CONFIG_KEYS_TEXT}, and the data of its git graph. ` +
    `mode.mode is config's git.branching.mode (one of ${BRANCHING_MODES.join(", ")}), with the mode's values beside it: github-flow has base (git.base_branch: work branches are cut from it and merged into it); feature has base and unit (git.branching.unit: epic or iteration), and gathers the tickets of each Epic or Iteration on a branch named <ID>-<value> (the first claim gives the value; without one the name is the ID alone), which dg ticket claim writes as the base of the Epic or the Iteration and creates from base (dg ticket claim --help). ` +
    `graph shows what dg does under the current rules, for the config values and the base branches of the open Epics and the Iterations that are not closed. In the feature mode, an open Epic (unit epic) or an Iteration that is not closed (unit iteration) with no base written is still shown as a lane. When dg recorded that it created a branch for it before (base_created), the lane has that branch's name (such as e3-login), because the next claim cutting a work branch writes that branch as the base again. With no such record either, the lane has the form <ID>-<value> (such as e3-<value>): the first claim cutting a work branch names that branch and writes it as the base, so that lane's name is a form and not yet a branch name. When the unit has no Epic or Iteration whose branch dg creates (none is open, or each has a base that a person wrote), one example lane named <ID>-<value> stands for the branch the mode would make. Git is not read, so it does not tell which branches exist. ` +
    `graph.lanes: each lane has name, kind, base, default, epics, iterations, and example. kind branch is a long-lived branch that the settings, an Epic, or an Iteration name (default: it is git.base_branch; epics and iterations: the ones whose base it is). kind work stands for the work branches of the tickets based on the lane named by base: name is the form of their names (${WORK_BRANCH_FORM}). A work lane is told apart by its base. example: the unit (epic or iteration) on the example lane, which stands for no real Epic or Iteration, and null on the other lanes. ` +
    `graph.forks: { from, to, kind, created }, where the branch named by to is cut from the one named by from. kind work: dg ticket claim cuts a work branch (to is the name of the work lane and from is its base). kind base: the base of an Epic or an Iteration, which the first claim creates from git.base_branch when the code remote does not have it; created tells whether dg recorded that it created it (null for kind work). ` +
    `graph.merges: { from, to, kind, method }, where the branch named by from is merged into the one named by to. kind work: a work branch is merged into its base (from is the name of the work lane and to is its base). kind promote: a promote ticket merges the base that dg created for an open Epic or for an Iteration that is not closed (from) into git.base_branch (to), as dg next suggests; while that base has changes that git.base_branch does not have, closing the Epic or the Iteration is rejected. In the feature mode, a lane whose branch the first claim has yet to create and the example lane have this merge too (their fork has created false). method is what the merging command chooses: dg pr merge when --method is omitted (dg pr merge --help), or, with review.mode local, dg merge, which always squashes (dg merge --help). ` +
    `keys lists the config keys that the mode is read from (${BRANCHING_CONFIG_KEYS_TEXT}). ` +
    `starts gives, for each mode, the values that dg config branching set <mode> starts from when a value is omitted: the current git.base_branch and git.branching.unit, whichever mode was read. ` +
    `inputs maps the name of each mode value (as in mode and starts, such as base) to the name of the input of config.branching.set that takes it. ` +
    `choices lists, for each mode value that takes one of a fixed set (unit), the values it accepts`,
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    // ブランチ戦略の値はどれもチームだけが持つので、個人の設定を重ねた値でも同じ
    return ok<BranchingView>(branchingViewOf(branchingFacts(ctx, ctx.store.config)));
  },
});

/** dg config branching set の結果 */
export interface BranchingSetResult {
  /** 書いた（dry_run では書くことになる）モードと中の値 */
  mode: BranchingMode;
  /** 書く前の値から読み取ったモード */
  previous: BranchingMode;
  /** ブランチ戦略の値それぞれの書く前と後（BRANCHING_CONFIG_KEYS の順。変わらない値も並べる） */
  changes: BranchingChange[];
  /** 書いた後の値が作るグラフ（config.branching の graph と同じ形。同じカンバンなら、書いた後の config.branching と同じになる） */
  graph: BranchingGraph;
  /** 何も書かずに changes だけを返したか */
  dry_run: boolean;
}

/**
 * 今のチームの値（個人の上書きを重ねない）で、書くブランチ戦略の値と前後を決める（書かない）。決めるのは git・ファイルを読まない
 * branching-set-judge.ts の decideBranchingSet で、断る決定はここで VALIDATION_FAILED にする
 */
function planBranchingSet(
  ctx: CommandContext,
  input: BranchingSetInput,
): { result: Omit<BranchingSetResult, "dry_run"> } & Pick<BranchingSetPlan, "values" | "writes"> {
  const decision = decideBranchingSet(ctx.store.teamConfig, input);
  if (decision.kind === "reject")
    throw new OperationError("VALIDATION_FAILED", decision.message, decision.how);
  const { mode, previous, changes, values, writes } = decision;
  const graph = branchingGraphOf(branchingFacts(ctx, values));
  return { result: { mode, previous, changes, graph }, values, writes };
}

const changedKeys = (changes: readonly BranchingChange[]) =>
  changes.filter((c) => c.changed).map((c) => c.key);

export const configBranchingSet = defineCommand({
  name: "config.branching.set",
  positionals: ["mode"],
  group: "setup",
  summary:
    `Write the values of a mode to the team's config.yaml, in one commit: what the mode and its values make replaces ${BRANCHING_CONFIG_KEYS_TEXT}. ` +
    `The modes and their values: ${BRANCHING_MODES.map((name) => `${name} takes ${flagsOf(name)}`).join("; ")} (what each mode and value means is in dg config branching --help). A value that is omitted keeps the current one (dg config branching gives these as starts; a unit that was never set is ${BRANCHING_UNITS[0]}). github-flow does not use the unit: --unit with it is rejected (VALIDATION_FAILED), and the git.branching.unit in the config stays as it is, so that returning to feature takes the same unit. Values that the config does not accept are rejected too (VALIDATION_FAILED). ` +
    `Changing the mode or the unit does not move work already started: the base recorded on a ticket stays, and so does the base written on an Epic or an Iteration, by a person or by a claim in the feature mode, which its later tickets still take in either mode (dg ticket claim --help tells how to change it; for the base that dg created, merge its changes with a promote ticket first, because dg stops suggesting that once it is changed or removed). In the feature mode, an Epic or an Iteration (by the unit) with no base gets its feature branch at its next claim that takes no other written base, also when some of its tickets were started from git.base_branch. ` +
    `Returns mode (the mode and values written), previous (the mode read from the values before), and changes: { key, before, after, changed } for each of these keys, with the ones that stay the same too, and graph: the git graph that the values written make, in the form of graph of dg config branching (dg config branching --help). --dry-run writes nothing and returns the same, to show before and after first. Personal settings are not written. When nothing would change, nothing is written. ` +
    BASE_PIN_NOTE +
    TEAM_GOVERNANCE_NOTE,
  input: z.object({
    mode: z.enum(BRANCHING_MODES).describe("Mode to write"),
    base: z
      .string()
      .min(1)
      .optional()
      .describe(
        "git.base_branch. github-flow: the branch that work branches are cut from and merged into. feature: the branch that feature branches are created from, and the base of the tickets outside the unit",
      ),
    unit: z
      .enum(BRANCHING_UNITS)
      .optional()
      .describe("git.branching.unit: what gets its own feature branch (feature only)"),
    dry_run: z
      .boolean()
      .optional()
      .describe(
        "Write nothing; return only what would be written (before and after) and its graph",
      ),
    ...permissionFields,
  }),
  write: true,
  needs: "store",
  async run(ctx, input) {
    if (input.dry_run) {
      const { result } = planBranchingSet(ctx, input);
      return ok<BranchingSetResult>({ ...result, dry_run: true });
    }
    // 変更からやり直すと mutate がもう一度走るので、知らせと変わるキーは最後に通った回のものを使う
    let notes: string[] = [];
    let wrote = false;
    const written = await withWrite(
      ctx,
      async () => {
        // 取り込んだ後のチームの値で決め直す（ほかの人の変更を取り込むと、前の値と省いた値の始まりが変わりうる）
        const { result, values, writes } = planBranchingSet(ctx, input);
        notes = [];
        wrote = writes.length > 0;
        if (!wrote) return result;
        // 書く権限は config.set と同じ（Workflow の governance.config）
        requireOperation(
          ctx,
          { command: "config.branching.set", governs: "config" },
          input,
          `changing the team's settings ${changedKeys(result.changes).join(", ")}`,
        );
        // base の記録は config.set と同じ処理を通す（前の値と比べるので、書く前に呼ぶ）
        notes = await pinBaseBeforeChange(ctx, "git.base_branch", values.git.base_branch);
        // ファイルに書いてあるとおりの値を元にし、ブランチ戦略のキーだけを置き換える
        const raw = await ctx.store.readTeamConfigRaw();
        await ctx.store.writeConfig({
          git: writes.reduce<unknown>(
            (git, { key, after }) => nestedConfigValue(git, key.split(".").slice(1), after),
            raw["git"],
          ),
        });
        return result;
      },
      {
        // 書くのは値だけなので、コミットメッセージには変えたキーだけを書く
        message: (done) =>
          `Change config ${changedKeys(done.changes).join(", ")}${recordNote(ctx, input)}`,
        // 承認者と強制の理由は、その操作のコミットに残す（まとめ待ちにしない。config.set と同じ）
        ...(hasRecord(input) ? { immediate: true as const } : {}),
      },
    );
    return ok<BranchingSetResult>(
      { ...written.value, dry_run: false },
      wrote ? written.write : undefined,
      notes,
    );
  },
});

export const branchingCommands = [configBranching, configBranchingSet];
