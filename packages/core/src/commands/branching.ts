// 今の設定が作るブランチ戦略を読むだけで返す config.branching（要件 5.10）。結果を決めるのは git もファイルも読まない
// model/branching-graph.ts の branchingViewOf で、ここは config の値と、終わっていない Epic・Iteration の base を集めて渡すだけ。
// 設定画面はこの結果を描くだけにし、CLI とエージェントも同じ答えを読む。
// config.branching.set は、モードと中の値から 5 つの値を作ってチームの config.yaml に 1 回で書く（モードの名前は記録しない。ADR-039）。
// 値と前後を決めるか断るかは git・ファイルを読まない branching-set-judge.ts の decideBranchingSet で、ここは今のチームの値を渡し、
// config.set と同じ権限・base の記録・接頭辞の検査を通して書く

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
  type BranchingChange,
  type BranchingMode,
  type BranchingReading,
  type BranchingValues,
} from "../model/branching.js";
import type { BaseCreated } from "../model/common.js";
import { nestedConfigValue } from "../model/config.js";
import { decideBranchingSet, flagsOf, type BranchingSetInput } from "./branching-set-judge.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { sortedDocs } from "./helpers.js";
import { hasRecord, permissionFields, recordNote, requireOperation } from "./permission.js";
import {
  BASE_PIN_NOTE,
  pinBaseBeforeChange,
  requirePrefixesFree,
  TEAM_GOVERNANCE_NOTE,
} from "./setup.js";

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
  BranchingReading,
  ModeValueInput,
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
    `mode.mode is one of ${BRANCHING_MODES.join(", ")}, with the mode's values beside it: github-flow has base; long-lived (the base plus long-lived branches) has base and branches (the patterns of the long-lived branches, such as feature/* or release/*); git-flow has develop, main, hotfixLabel, and hotfixPrefix; env has base and envs (the environment branches, in the order they are promoted through). It is custom, with no values, when no mode makes exactly these five values. The mode is not recorded anywhere: it is read from the values every time, and dg does not change what it does by it. ` +
    `graph shows what dg does under the current rules, for the config values and the base branches of the open Epics and the Iterations that are not closed. Git is not read, so it does not tell which branches exist. ` +
    `graph.lanes: each lane has name, kind, base, default, labels, epics, and iterations. kind branch is a long-lived branch that the settings, an Epic, or an Iteration name (default: it is git.base_branch; labels: the labels that git.label_bases sends here; epics and iterations: the ones whose base it is). kind pattern is a pattern of merge.base_methods with a *, standing for the branches it matches. kind work stands for the work branches of the tickets based on the lane named by base: name is the form of their names (${WORK_BRANCH_FORM}, or <prefix>/${WORK_BRANCH_FORM} under a rule of git.label_prefixes) and labels are the labels whose rules lead a ticket to it (empty: the tickets no rule applies to). A work lane is told apart by its name and base together; a prefix rule whose label has no base rule is drawn on git.base_branch. A branch or pattern that only merge.base_methods names gets a work lane unless git.promotions promotes into it. ` +
    `graph.forks: { from, to, kind, created }, where the branch named by to is cut from the one named by from. kind work: dg ticket claim cuts a work branch (to is the name of the work lane and from is its base). kind base: the base of an Epic or an Iteration, which the first claim creates from git.base_branch when the code remote does not have it; created tells whether dg recorded that it created it (null for kind work). ` +
    `graph.merges: { from, to, kind, method, refused }, where the branch named by from is merged into the one named by to. kind work: a work branch is merged into its base (from is the name of the work lane and to is its base). kind promote: a promote ticket merges the long-lived branch from into to, for each entry of git.promotions and for each Epic base that dg created (into the to that git.promotions gives it, or else git.base_branch), as dg next suggests. method is what the merging command chooses when --method is omitted (dg pr merge --help; with review.mode local, dg merge --help), and refused is true when review.mode is local and method is not squash, which dg merge refuses. ` +
    `keys lists the config keys that the mode is read from (${BRANCHING_CONFIG_KEYS_TEXT}), in that order. ` +
    `starts gives, for each mode, the values that dg config branching set <mode> starts from when a value is omitted: the current values for the mode that was read, and for the others the mode's defaults with the current git.base_branch as the base (the defaults are kept as they are when that base is also another branch of them, such as main for git-flow). ` +
    `inputs maps the name of each mode value (as in mode and starts, such as hotfixLabel) to the name of the input of config.branching.set that takes it (such as hotfix_label)`,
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

/** dg config branching set の結果 */
export interface BranchingSetResult {
  /** 書いた（dry_run では書くことになる）モードと中の値。記録はしない */
  mode: BranchingMode;
  /** 書く前の値から読み取ったモード。custom なら、手で入れた決まりを選んだモードの値で置き換える */
  previous: BranchingReading;
  /** 5 つの値それぞれの書く前と後（BRANCHING_CONFIG_KEYS の順）。モードが使わないキーは after が空 */
  changes: BranchingChange[];
  /** 何も書かずに changes だけを返したか */
  dry_run: boolean;
}

/**
 * 今のチームの値（個人の上書きを重ねない）で、書く 5 つの値と前後を決める（書かない）。決めるのは git・ファイルを読まない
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
    `Write the branching strategy of a mode to the team's config.yaml: the five values ${BRANCHING_CONFIG_KEYS_TEXT} are replaced together, in one commit, by the ones that the mode and its values make, and the keys that the mode does not use are emptied (rules written by hand are removed). ` +
    `The modes and their values: ${BRANCHING_MODES.map((name) => `${name} takes ${flagsOf(name)}`).join("; ")} (what each mode and value means is in dg config branching --help). A value that is omitted keeps the current one when the current settings already read as this mode, and otherwise takes the mode's default with the current git.base_branch as its base (dg config branching gives these as starts); a value of another mode is rejected. ` +
    `The name of the mode is not recorded anywhere: only the values are written, and dg config branching reads the mode back from them. Values that the config does not accept, or that would not read back as the mode, are rejected (VALIDATION_FAILED), and so is a new prefix when a branch with the same name exists. ` +
    `Returns mode (the mode and values written), previous (the mode read from the values before; custom means rules written by hand are replaced), and changes: { key, before, after, changed } for each of the five keys. --dry-run writes nothing and returns the same, to show before and after first. Personal settings are not written. When nothing would change, nothing is written. ` +
    BASE_PIN_NOTE +
    TEAM_GOVERNANCE_NOTE,
  input: z.object({
    mode: z.enum(BRANCHING_MODES).describe("Mode to write"),
    base: z
      .string()
      .min(1)
      .optional()
      .describe("Branch that work branches are cut from (github-flow, long-lived, env)"),
    branches: z
      .array(z.string().min(1))
      .optional()
      .describe("Patterns of the long-lived branches, such as feature/* (long-lived)"),
    develop: z
      .string()
      .min(1)
      .optional()
      .describe("Branch that gathers the work and that work branches are cut from (git-flow)"),
    main: z.string().min(1).optional().describe("Branch that develop is promoted into (git-flow)"),
    hotfix_label: z
      .string()
      .min(1)
      .optional()
      .describe("Label whose tickets are cut from main (git-flow)"),
    hotfix_prefix: z
      .string()
      .min(1)
      .optional()
      .describe("Prefix of the work branches of the tickets with that label (git-flow)"),
    envs: z
      .array(z.string().min(1))
      .optional()
      .describe("Environment branches, in the order they are promoted through (env)"),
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
      const { result, values } = planBranchingSet(ctx, input);
      // 書くときと同じに、新しい接頭辞と同じ名前のブランチがあれば先に知らせる
      await requirePrefixesFree(ctx, "git.label_prefixes", [...(values.git.label_prefixes ?? [])]);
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
        const prefixes = [...(values.git.label_prefixes ?? [])];
        // base の記録と接頭辞の検査は config.set と同じ処理を通す（前の値と比べるので、書く前に呼ぶ）
        notes = await pinBaseBeforeChange(ctx, "git.base_branch", values.git.base_branch);
        await requirePrefixesFree(ctx, "git.label_prefixes", prefixes);
        // ファイルに書いてあるとおりの値を元にし、5 つのキーだけを置き換える。空の一覧はキーを消す（既定と同じ）
        const raw = await ctx.store.readTeamConfigRaw();
        const list = (entries: readonly string[] | undefined) =>
          entries === undefined || entries.length === 0 ? undefined : [...entries];
        let git = nestedConfigValue(raw["git"], ["base_branch"], values.git.base_branch);
        git = nestedConfigValue(git, ["label_bases"], list(values.git.label_bases));
        git = nestedConfigValue(git, ["label_prefixes"], list(values.git.label_prefixes));
        git = nestedConfigValue(git, ["promotions"], list(values.git.promotions));
        const merge = nestedConfigValue(
          raw["merge"],
          ["base_methods"],
          list(values.merge?.base_methods),
        );
        await ctx.store.writeConfig({ git, merge });
        return result;
      },
      {
        // モードの名前は記録しないので、コミットメッセージにも書かない（変えたキーだけを書く）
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
