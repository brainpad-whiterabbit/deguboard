// 今の設定が作るブランチ戦略を読むだけで返す config.branching（要件 5.10）。結果を決めるのは git もファイルも読まない
// model/branching-graph.ts の branchingViewOf で、ここは config の値と、終わっていない Epic・Iteration の base を集めて渡すだけ。
// 設定画面はこの結果を描くだけにし、CLI とエージェントも同じ答えを読む。
// config.branching.set は、書けるモード（github-flow）と中の値からブランチ戦略の値を作ってチームの config.yaml に 1 回で書く
// （git.branching.mode と unit は書かない。feature モードの config には書かずに断る。ADR-039）。
// 値と前後を決めるか断るかは git・ファイルを読まない branching-set-judge.ts の decideBranchingSet で、ここは今のチームの値を渡し、
// config.set と同じ権限と base の記録を通して書く

import { z } from "zod";
import {
  branchingViewOf,
  WORK_BRANCH_FORM,
  type BranchingGroupFacts,
  type BranchingView,
} from "../model/branching-graph.js";
import { OperationError } from "../errors.js";
import { withWrite } from "../git/write.js";
import {
  BRANCHING_CONFIG_KEYS_TEXT,
  BRANCHING_MODES,
  BRANCHING_WRITTEN_KEYS_TEXT,
  WRITABLE_BRANCHING_MODES,
  type BranchingChange,
  type BranchingMode,
  type BranchingValues,
  type WritableMode,
} from "../model/branching.js";
import type { BaseCreated } from "../model/common.js";
import { nestedConfigValue } from "../model/config.js";
import { decideBranchingSet, flagsOf, type BranchingSetInput } from "./branching-set-judge.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { sortedDocs } from "./helpers.js";
import { hasRecord, permissionFields, recordNote, requireOperation } from "./permission.js";
import { BASE_PIN_NOTE, pinBaseBeforeChange, TEAM_GOVERNANCE_NOTE } from "./setup.js";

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
  ModeValueInput,
  WritableMode,
  WritableModeName,
} from "../model/branching.js";
// 設定画面のテストが config.branching の starts と inputs を core と同じ決まりで組む
export { branchingStartsOf, MODE_VALUE_INPUTS } from "../model/branching.js";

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
    `Show the branching strategy that the current settings make, without writing anything: the mode read from config's ${BRANCHING_CONFIG_KEYS_TEXT}, and the data of its git graph. ` +
    `mode.mode is config's git.branching.mode (one of ${BRANCHING_MODES.join(", ")}), with the mode's values beside it: github-flow has base (git.base_branch: work branches are cut from it and merged into it); feature has base and unit (git.branching.unit: epic or iteration), and gathers the tickets of each Epic or Iteration on a branch named feature/<ID>, which dg ticket claim writes as the base of the Epic or the Iteration and creates from base (dg ticket claim --help). ` +
    `graph shows what dg does under the current rules, for the config values and the base branches of the open Epics and the Iterations that are not closed. In the feature mode, an open Epic (unit epic) or an Iteration that is not closed (unit iteration) with no base written is shown with feature/<ID>, the base that the first claim cutting a work branch writes on it. Git is not read, so it does not tell which branches exist. ` +
    `graph.lanes: each lane has name, kind, base, default, epics, and iterations. kind branch is a long-lived branch that the settings, an Epic, or an Iteration name (default: it is git.base_branch; epics and iterations: the ones whose base it is). kind work stands for the work branches of the tickets based on the lane named by base: name is the form of their names (${WORK_BRANCH_FORM}). A work lane is told apart by its base. ` +
    `graph.forks: { from, to, kind, created }, where the branch named by to is cut from the one named by from. kind work: dg ticket claim cuts a work branch (to is the name of the work lane and from is its base). kind base: the base of an Epic or an Iteration, which the first claim creates from git.base_branch when the code remote does not have it; created tells whether dg recorded that it created it (null for kind work). ` +
    `graph.merges: { from, to, kind, method }, where the branch named by from is merged into the one named by to. kind work: a work branch is merged into its base (from is the name of the work lane and to is its base). kind promote: a promote ticket merges the base of an open Epic that dg created (from) into git.base_branch (to), as dg next suggests. method is what the merging command chooses: dg pr merge when --method is omitted (dg pr merge --help), or, with review.mode local, dg merge, which always squashes (dg merge --help). ` +
    `keys lists the config keys that the mode is read from (${BRANCHING_CONFIG_KEYS_TEXT}). ` +
    `starts gives, for each mode that dg config branching set writes (${WRITABLE_BRANCHING_MODES.join(", ")}), the values that dg config branching set <mode> starts from when a value is omitted: the current values for the mode that was read, and for the others the mode's defaults with the current git.base_branch as the base. ` +
    `inputs maps the name of each mode value (as in mode and starts, such as base) to the name of the input of config.branching.set that takes it`,
  input: z.object({}),
  write: false,
  needs: "store",
  async run(ctx) {
    // 同じ文脈で config.set した後も今の値を出すよう、ctx.config（開いたときの写し）でなく store から読む。
    // ブランチ戦略の値はどれもチームだけが持つので、個人の設定を重ねた値でも同じ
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

/** dg config branching set の結果 */
export interface BranchingSetResult {
  /** 書いた（dry_run では書くことになる）モードと中の値 */
  mode: WritableMode;
  /** 書く前の値から読み取ったモード */
  previous: BranchingMode;
  /** 書くブランチ戦略の値それぞれの書く前と後（BRANCHING_WRITTEN_KEYS の順） */
  changes: BranchingChange[];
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
): { result: Omit<BranchingSetResult, "dry_run">; values: BranchingValues } {
  const decision = decideBranchingSet(ctx.store.teamConfig, input);
  if (decision.kind === "reject")
    throw new OperationError("VALIDATION_FAILED", decision.message, decision.how);
  const { mode, previous, changes, values } = decision;
  return { result: { mode, previous, changes }, values };
}

const changedKeys = (changes: readonly BranchingChange[]) =>
  changes.filter((c) => c.changed).map((c) => c.key);

export const configBranchingSet = defineCommand({
  name: "config.branching.set",
  positionals: ["mode"],
  group: "setup",
  summary:
    `Write the values of a mode to the team's config.yaml, in one commit: what the mode and its values make replaces ${BRANCHING_WRITTEN_KEYS_TEXT}. ` +
    `The modes and their values: ${WRITABLE_BRANCHING_MODES.map((name) => `${name} takes ${flagsOf(name)}`).join("; ")} (what each mode and value means is in dg config branching --help). A value that is omitted keeps the current one when the current settings already read as this mode, and otherwise takes the mode's default with the current git.base_branch as its base (dg config branching gives these as starts). ` +
    `git.branching.mode and git.branching.unit are not written: the feature mode is chosen with dg config set git.branching.mode feature (and git.branching.unit). When the team's settings are in the feature mode, this command is rejected (VALIDATION_FAILED) and writes nothing, because the mode would stay feature; change the mode with dg config set git.branching.mode github-flow. Values that the config does not accept are rejected (VALIDATION_FAILED). ` +
    `Returns mode (the mode and values written), previous (the mode read from the values before), and changes: { key, before, after, changed } for each of these keys. --dry-run writes nothing and returns the same, to show before and after first. Personal settings are not written. When nothing would change, nothing is written. ` +
    BASE_PIN_NOTE +
    TEAM_GOVERNANCE_NOTE,
  input: z.object({
    mode: z.enum(WRITABLE_BRANCHING_MODES).describe("Mode to write"),
    base: z
      .string()
      .min(1)
      .optional()
      .describe("Branch that work branches are cut from and merged into (github-flow)"),
    dry_run: z
      .boolean()
      .optional()
      .describe("Write nothing; return only what would be written (before and after)"),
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
        const { result, values } = planBranchingSet(ctx, input);
        notes = [];
        wrote = changedKeys(result.changes).length > 0;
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
          git: nestedConfigValue(raw["git"], ["base_branch"], values.git.base_branch),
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
