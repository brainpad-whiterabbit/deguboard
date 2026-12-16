// dg config branching set が、選んだモードと中の値から書くブランチ戦略の値と前後を決めるか、断るかの決定（要件 5.10、判断は ADR-039）。
// 今のチームの値と入力を受け取って決めるだけで、git・ファイルを読まない。値と前後を作るのは model/branching.ts の関数で、
// ここはその連なり（入れ始めと渡した値の重ね、値の組み立て、config の検査）と拒否の文を持つ。
// 書く権限と base の記録は事実を読むので branching.ts に残す。
// 組み合わせは branching-set-judge.test.ts が git なしで確かめ、git を通すテスト（branching.test.ts）は経路の代表だけを見る

import { z } from "zod";
import {
  BRANCHING_MODE_VALUES,
  branchingChangesOf,
  branchingModeWith,
  branchingStartOf,
  branchingValuesOf,
  MODE_VALUE_INPUTS,
  readBranchingMode,
  type BranchingChange,
  type BranchingMode,
  type BranchingModeValues,
  type ModeValueInput,
  type BranchingValues,
  type WritableMode,
  type WritableModeName,
} from "../model/branching.js";
import { configSchema, type Config } from "../model/config.js";

/** dg config branching set の入力のうち、決定に使うもの（モードと中の値） */
export type BranchingSetInput = { mode: WritableModeName } & Partial<
  Record<ModeValueInput, string | undefined>
>;

/** 中の値の名前（BranchingMode）から、CLI のオプションの形（--base） */
export function flagOf(value: keyof BranchingModeValues): string {
  return `--${MODE_VALUE_INPUTS[value].replaceAll("_", "-")}`;
}

/** モードが受けるオプションの並び（--base, --branch） */
export const flagsOf = (name: WritableModeName) =>
  BRANCHING_MODE_VALUES[name].map(flagOf).join(", ");

/** 書くことになる値（書くかどうかと権限は呼ぶ側が決める） */
export interface BranchingSetPlan {
  kind: "plan";
  /** 書くモードと中の値 */
  mode: WritableMode;
  /** 書く前の値から読み取ったモード */
  previous: BranchingMode;
  /** ブランチ戦略の値それぞれの書く前と後 */
  changes: BranchingChange[];
  /** 書くブランチ戦略の値 */
  values: BranchingValues;
}

/**
 * 断る理由。どれも何も書かずに VALIDATION_FAILED にする
 *   - invalid_config：作った値が config の検査を通らない（空の base）
 *   - feature_mode：今のチームの値が feature モード。このコマンドが書くのは BRANCHING_WRITTEN_KEYS だけで、git.branching.mode を
 *     書かないので、github-flow の値を書いても feature のままになる。書いたと答えないよう断り、モードの替え方を案内する
 */
export type BranchingSetRejectionReason = "invalid_config" | "feature_mode";

export interface BranchingSetRejection {
  kind: "reject";
  reason: BranchingSetRejectionReason;
  /** 何がいけないか */
  message: string;
  /** どう直すか（config の検査の指摘） */
  how: string;
}

export type BranchingSetDecision = BranchingSetPlan | BranchingSetRejection;

/**
 * 選んだモードと中の値から、書くブランチ戦略の値と、その前後を決める。team は今のチームの値（個人の上書きを重ねない）。
 * 省いた中の値は、team から読み取ったモードが同じならその値、違えばモードの既定で base を今の git.base_branch にする
 */
export function decideBranchingSet(team: Config, input: BranchingSetInput): BranchingSetDecision {
  const given: BranchingModeValues = Object.fromEntries(
    Object.entries(MODE_VALUE_INPUTS)
      .filter(([, key]) => input[key] !== undefined)
      .map(([value, key]) => [value, input[key]]),
  );
  const previous = readBranchingMode(team);
  if (previous.mode === "feature")
    return {
      kind: "reject",
      reason: "feature_mode",
      message: `The team's settings are in the feature mode (git.branching.mode), which dg config branching set does not write, so the mode would stay feature. Nothing was written`,
      how: `To change the mode, run dg config set git.branching.mode ${input.mode}; to change only the base, run dg config set git.base_branch <branch>`,
    };
  const mode = branchingModeWith(
    branchingStartOf(input.mode, previous, team.git.base_branch),
    given,
  );
  const values: BranchingValues = branchingValuesOf(mode);
  const probe = configSchema.safeParse({
    ...team,
    git: { ...team.git, base_branch: values.git.base_branch },
  });
  if (!probe.success)
    return {
      kind: "reject",
      reason: "invalid_config",
      message: `The values of the mode ${input.mode} do not make valid settings`,
      how: z.prettifyError(probe.error),
    };
  return { kind: "plan", mode, previous, changes: branchingChangesOf(team, values), values };
}
