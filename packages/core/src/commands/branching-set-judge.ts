// dg config branching set が、選んだモードと中の値から書くブランチ戦略の値と前後を決めるか、断るかの決定（要件 5.10、判断は ADR-039）。
// 今のチームの値と入力を受け取って決めるだけで、git・ファイルを読まない。値と前後を作るのは model/branching.ts の関数で、
// ここはその連なり（モードが使わない値の拒否、入れ始めと渡した値の重ね、値の組み立て、config の検査）と拒否の文を持つ。
// 書く権限と base の記録は事実を読むので branching.ts に残す。
// 組み合わせは branching-set-judge.test.ts が git なしで確かめ、git を通すテスト（branching.test.ts）は経路の代表だけを見る

import { z } from "zod";
import {
  BRANCHING_MODE_VALUES,
  BRANCHING_MODES,
  branchingAfter,
  branchingChangesOf,
  branchingModeWith,
  branchingStartOf,
  MODE_VALUE_INPUTS,
  readBranchingMode,
  unusedModeValues,
  type BranchingChange,
  type BranchingMode,
  type BranchingModeName,
  type BranchingModeValues,
  type BranchingUnit,
  type BranchingValues,
} from "../model/branching.js";
import { configSchema, type Config } from "../model/config.js";

/** dg config branching set の入力のうち、決定に使うもの（モードと中の値。名前は MODE_VALUE_INPUTS） */
export interface BranchingSetInput {
  mode: BranchingModeName;
  base?: string | undefined;
  unit?: BranchingUnit | undefined;
}

/** 中の値の名前（BranchingMode）から、CLI のオプションの形（--base） */
export function flagOf(value: keyof BranchingModeValues): string {
  return `--${MODE_VALUE_INPUTS[value].replaceAll("_", "-")}`;
}

/** モードが受けるオプションの並び（--base, --unit） */
export const flagsOf = (name: BranchingModeName) =>
  BRANCHING_MODE_VALUES[name].map(flagOf).join(", ");

/** 書くことになる値（権限は呼ぶ側が決める） */
export interface BranchingSetPlan {
  kind: "plan";
  /** 書くモードと中の値 */
  mode: BranchingMode;
  /** 書く前の値から読み取ったモード */
  previous: BranchingMode;
  /** ブランチ戦略の値それぞれの書く前と後 */
  changes: BranchingChange[];
  /** 書いた後のブランチ戦略の値 */
  values: BranchingValues;
  /**
   * config.yaml に書くキーと値。変わる値が 1 つもなければ空（何も書かない）。あれば変わる値と、feature では mode と unit の 2 つ：
   * unit が既定のままで値としては変わらなくても、選んだ単位を config から読めるようにする
   */
  writes: Pick<BranchingChange, "key" | "after">[];
}

/**
 * 断る理由。どれも何も書かずに VALIDATION_FAILED にする
 *   - unused_value：モードが使わない値を渡した（github-flow の unit）。捨てると、単位を選んだつもりの人に効いていないことが伝わらない
 *   - invalid_config：作った値が config の検査を通らない（空の base）
 */
export type BranchingSetRejectionReason = "unused_value" | "invalid_config";

export interface BranchingSetRejection {
  kind: "reject";
  reason: BranchingSetRejectionReason;
  /** 何がいけないか */
  message: string;
  /** どう直すか（使わない値の行き先か、config の検査の指摘） */
  how: string;
}

export type BranchingSetDecision = BranchingSetPlan | BranchingSetRejection;

/** モードが使わない値を渡したときの拒否（dg init --branching も同じ文で断る）。使わない値がなければ undefined */
export function unusedValueRejection(
  name: BranchingModeName,
  given: BranchingModeValues,
): BranchingSetRejection | undefined {
  const [value] = unusedModeValues(name, given);
  if (value === undefined) return undefined;
  const takers = BRANCHING_MODES.filter((mode) => BRANCHING_MODE_VALUES[mode].includes(value));
  return {
    kind: "reject",
    reason: "unused_value",
    message: `The mode ${name} does not take ${flagOf(value)}`,
    how: `Leave ${flagOf(value)} out, or choose the mode that takes it (${takers.join(", ")})`,
  };
}

/**
 * 選んだモードと中の値から、書くブランチ戦略の値と、その前後を決める。team は今のチームの値（個人の上書きを重ねない）。
 * 省いた中の値は、今のモードによらず今の値のままにする（branchingStartOf）
 */
export function decideBranchingSet(team: Config, input: BranchingSetInput): BranchingSetDecision {
  const given: BranchingModeValues = {
    base: input[MODE_VALUE_INPUTS.base],
    unit: input[MODE_VALUE_INPUTS.unit],
  };
  const unused = unusedValueRejection(input.mode, given);
  if (unused) return unused;
  const mode = branchingModeWith(branchingStartOf(input.mode, team), given);
  const values = branchingAfter(team, mode);
  const probe = configSchema.safeParse({
    ...team,
    git: {
      ...team.git,
      base_branch: values.git.base_branch,
      branching: { ...team.git.branching, ...values.git.branching },
    },
  });
  if (!probe.success)
    return {
      kind: "reject",
      reason: "invalid_config",
      message: `The values of the mode ${input.mode} do not make valid settings`,
      how: z.prettifyError(probe.error),
    };
  const changes = branchingChangesOf(team, values);
  return {
    kind: "plan",
    mode,
    previous: readBranchingMode(team),
    changes,
    values,
    writes: changes.some((c) => c.changed)
      ? changes.filter((c) => c.changed || (mode.mode === "feature" && c.key !== "git.base_branch"))
      : [],
  };
}
