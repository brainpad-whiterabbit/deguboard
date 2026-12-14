// dg config branching set が、選んだモードと中の値から書く 5 つの値と前後を決めるか、断るかの決定（要件 5.10、判断は ADR-039）。
// 今のチームの値と入力を受け取って決めるだけで、git・ファイルを読まない。値と前後を作るのは model/branching.ts の関数で、
// ここはその連なり（使わない値の拒否、入れ始めと渡した値の重ね、値の組み立て、config の検査、読み戻し）と拒否の文を持つ。
// 書く権限・base の記録・接頭辞と同じ名前のブランチの検査は事実を読むので branching.ts に残す。
// 組み合わせは branching-set-judge.test.ts が git なしで確かめ、git を通すテスト（branching.test.ts）は経路の代表だけを見る

import { z } from "zod";
import {
  BRANCHING_MODE_VALUES,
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
import { configSchema, type Config } from "../model/config.js";

/** モードの中の値を渡すオプション（入力の名前と、BranchingMode の値の名前） */
export const MODE_VALUE_INPUTS = {
  base: "base",
  branches: "branches",
  develop: "develop",
  main: "main",
  hotfix_label: "hotfixLabel",
  hotfix_prefix: "hotfixPrefix",
  envs: "envs",
} as const satisfies Record<string, keyof BranchingModeValues>;

export type ModeValueInput = keyof typeof MODE_VALUE_INPUTS;

/** dg config branching set の入力のうち、決定に使うもの（モードと中の値） */
export type BranchingSetInput = { mode: BranchingModeName } & Partial<
  Record<ModeValueInput, string | readonly string[] | undefined>
>;

/** 中の値の名前（BranchingMode）から、CLI のオプションの形（--hotfix-label） */
export function flagOf(value: keyof BranchingModeValues): string {
  const key = (Object.keys(MODE_VALUE_INPUTS) as ModeValueInput[]).find(
    (k) => MODE_VALUE_INPUTS[k] === value,
  )!;
  // 一覧は 1 つずつ繰り返して渡す（--branch・--env）
  const name = key === "branches" ? "branch" : key === "envs" ? "env" : key;
  return `--${name.replaceAll("_", "-")}`;
}

/** モードが受けるオプションの並び（--base, --branch） */
export const flagsOf = (name: BranchingModeName) =>
  BRANCHING_MODE_VALUES[name].map(flagOf).join(", ");

/** 書くことになる値（書くかどうかと権限は呼ぶ側が決める） */
export interface BranchingSetPlan {
  kind: "plan";
  /** 書くモードと中の値（記録はしない） */
  mode: BranchingMode;
  /** 書く前の値から読み取ったモード */
  previous: BranchingReading;
  /** 5 つの値それぞれの書く前と後 */
  changes: BranchingChange[];
  /** 書く 5 つの値 */
  values: BranchingValues;
}

/**
 * 断る理由。どれも何も書かずに VALIDATION_FAILED にする（branchingSetError）
 *   - unused_values：モードが使わない中の値を渡した
 *   - empty_list：long-lived・env の一覧が空（作ると github-flow と同じ値になる）
 *   - invalid_config：作った値が config の検査を通らない（入れ元と入れ先が同じ統合の流れなど）
 *   - not_read_back：作った値を読み取ると選んだモードにならない（書いた後に画面と dg config branching が別のモードと読む）
 */
export type BranchingSetRejectionReason =
  | "unused_values"
  | "empty_list"
  | "invalid_config"
  | "not_read_back";

export interface BranchingSetRejection {
  kind: "reject";
  reason: BranchingSetRejectionReason;
  /** 何がいけないか */
  message: string;
  /** どう直すか（invalid_config では config の検査の指摘） */
  how: string;
}

export type BranchingSetDecision = BranchingSetPlan | BranchingSetRejection;

/**
 * 選んだモードと中の値から、書く 5 つの値と、その前後を決める。team は今のチームの値（個人の上書きを重ねない）。
 * 省いた中の値は、team から読み取ったモードが同じならその値、違えばモードの既定で base を今の git.base_branch にする
 */
export function decideBranchingSet(team: Config, input: BranchingSetInput): BranchingSetDecision {
  const given: BranchingModeValues = Object.fromEntries(
    (Object.keys(MODE_VALUE_INPUTS) as ModeValueInput[])
      .filter((key) => input[key] !== undefined)
      .map((key) => [MODE_VALUE_INPUTS[key], input[key]]),
  );
  const unused = unusedModeValues(input.mode, given);
  if (unused.length > 0)
    return {
      kind: "reject",
      reason: "unused_values",
      message: `The mode ${input.mode} does not take ${unused.map(flagOf).join(", ")}`,
      how: `Its values are ${flagsOf(input.mode)}`,
    };
  const previous = readBranchingMode(team);
  const mode = branchingModeWith(
    branchingStartOf(input.mode, previous, team.git.base_branch),
    given,
  );
  let values: BranchingValues;
  try {
    values = branchingValuesOf(mode);
  } catch (error) {
    return {
      kind: "reject",
      reason: "empty_list",
      message: error instanceof Error ? error.message : String(error),
      how: `Give at least one with ${flagOf(input.mode === "env" ? "envs" : "branches")}`,
    };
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
    return {
      kind: "reject",
      reason: "invalid_config",
      message: `The values of the mode ${input.mode} do not make valid settings`,
      how: z.prettifyError(probe.error),
    };
  if (readBranchingMode(values).mode !== input.mode)
    return {
      kind: "reject",
      reason: "not_read_back",
      message: `The values of the mode ${input.mode} would not read back as ${input.mode}`,
      how: `Check ${flagsOf(input.mode)} (dg config branching set --dry-run shows the values a mode writes)`,
    };
  return { kind: "plan", mode, previous, changes: branchingChangesOf(team, values), values };
}
