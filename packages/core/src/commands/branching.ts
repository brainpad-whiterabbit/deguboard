// 今の設定が作るブランチ戦略を読むだけで返す config.branching（要件 5.10）。結果を決めるのは git もファイルも読まない
// model/branching-graph.ts の branchingViewOf で、ここは config の値と、終わっていない Epic・Iteration の base を集めて渡すだけ。
// 設定画面はこの結果を描くだけにし、CLI とエージェントも同じ答えを読む。
// config.branching.set は、モードと中の値から 5 つの値を作ってチームの config.yaml に 1 回で書く（モードの名前は記録しない。ADR-039）。
// 値と前後を決めるのは model/branching.ts の関数で、ここは今のチームの値を渡し、config.set と同じ権限・base の記録・接頭辞の検査を通して書く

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
  BRANCHING_MODE_VALUES,
  BRANCHING_MODES,
  branchingChangesOf,
  branchingModeWith,
  branchingStartOf,
  branchingValuesOf,
  readBranchingMode,
  unusedModeValues,
  type BranchingChange,
  type BranchingMode,
  type BranchingModeName,
  type BranchingModeValues,
  type BranchingReading,
  type BranchingValues,
} from "../model/branching.js";
import type { BaseCreated } from "../model/common.js";
import { configSchema, nestedConfigValue } from "../model/config.js";
import { defineCommand, ok, type CommandContext } from "./define.js";
import { sortedDocs } from "./helpers.js";
import { hasRecord, permissionFields, recordNote, requireOperation } from "./permission.js";
import {
  BASE_PIN_NOTE,
  pinBaseBeforeChange,
  requirePrefixesFree,
  TEAM_CONFIG_NOTE,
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
  BranchingReading,
} from "../model/branching.js";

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
    `starts gives, for each mode, the values that dg config branching set <mode> starts from when a value is omitted: the current values for the mode that was read, and for the others the mode's defaults with the current git.base_branch as the base (the defaults are kept as they are when that base is also another branch of them, such as main for git-flow)`,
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

/** モードの中の値を渡すオプション（入力の名前と、BranchingMode の値の名前） */
const MODE_VALUE_INPUTS = {
  base: "base",
  branches: "branches",
  develop: "develop",
  main: "main",
  hotfix_label: "hotfixLabel",
  hotfix_prefix: "hotfixPrefix",
  envs: "envs",
} as const satisfies Record<string, keyof BranchingModeValues>;

type ModeValueInput = keyof typeof MODE_VALUE_INPUTS;

/** 中の値の名前（BranchingMode）から、CLI のオプションの形（--hotfix-label） */
function flagOf(value: keyof BranchingModeValues): string {
  const key = (Object.keys(MODE_VALUE_INPUTS) as ModeValueInput[]).find(
    (k) => MODE_VALUE_INPUTS[k] === value,
  )!;
  // 一覧は 1 つずつ繰り返して渡す（--branch・--env）
  const name = key === "branches" ? "branch" : key === "envs" ? "env" : key;
  return `--${name.replaceAll("_", "-")}`;
}

const flagsOf = (name: BranchingModeName) => BRANCHING_MODE_VALUES[name].map(flagOf).join(", ");

/**
 * 選んだモードと中の値から、書く 5 つの値と、その前後を決める（書かない）。今のチームの値を元にする（個人の上書きを重ねない）。
 * 形の誤りはここで断る：モードが使わない値、config の検査を通らない値（入れ元と入れ先が同じ統合の流れなど）、
 * 読み取ると選んだモードにならない値（書いた後に画面と dg config branching が別のモードと読む）
 */
function planBranchingSet(
  ctx: CommandContext,
  input: { mode: BranchingModeName } & Partial<
    Record<ModeValueInput, string | string[] | undefined>
  >,
): { result: Omit<BranchingSetResult, "dry_run">; values: BranchingValues } {
  const given: BranchingModeValues = Object.fromEntries(
    (Object.keys(MODE_VALUE_INPUTS) as ModeValueInput[])
      .filter((key) => input[key] !== undefined)
      .map((key) => [MODE_VALUE_INPUTS[key], input[key]]),
  );
  const unused = unusedModeValues(input.mode, given);
  if (unused.length > 0)
    throw new OperationError(
      "VALIDATION_FAILED",
      `The mode ${input.mode} does not take ${unused.map(flagOf).join(", ")}`,
      `Its values are ${flagsOf(input.mode)}`,
    );
  const team = ctx.store.teamConfig;
  const previous = readBranchingMode(team);
  const mode = branchingModeWith(
    branchingStartOf(input.mode, previous, team.git.base_branch),
    given,
  );
  let values: BranchingValues;
  try {
    values = branchingValuesOf(mode);
  } catch (error) {
    throw new OperationError(
      "VALIDATION_FAILED",
      error instanceof Error ? error.message : String(error),
      `Give at least one with ${flagOf(input.mode === "env" ? "envs" : "branches")}`,
    );
  }
  const probe = configSchema.safeParse({
    ...team,
    git: {
      ...team.git,
      base_branch: values.git.base_branch,
      label_bases: values.git.label_bases ?? [],
      label_prefixes: values.git.label_prefixes ?? [],
      promotions: values.git.promotions ?? [],
    },
    merge: { ...team.merge, base_methods: values.merge?.base_methods ?? [] },
  });
  if (!probe.success)
    throw new OperationError(
      "VALIDATION_FAILED",
      `The values of the mode ${input.mode} do not make valid settings`,
      z.prettifyError(probe.error),
    );
  if (readBranchingMode(values).mode !== input.mode)
    throw new OperationError(
      "VALIDATION_FAILED",
      `The values of the mode ${input.mode} would not read back as ${input.mode}`,
      `Check ${flagsOf(input.mode)} (dg config branching set --dry-run shows the values a mode writes)`,
    );
  return { result: { mode, previous, changes: branchingChangesOf(team, values) }, values };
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
    TEAM_CONFIG_NOTE,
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
