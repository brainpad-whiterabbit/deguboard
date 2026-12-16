// dg config branching set の決定（decideBranchingSet）の組み合わせを、git もファイルも読まずに確かめる。
// 書く経路（1 回のコミット・権限・base の記録）の代表は branching.test.ts が見る

import { describe, expect, it } from "vitest";
import { readBranchingMode, WRITABLE_BRANCHING_MODES } from "../model/branching.js";
import { configSchema } from "../model/config.js";
import {
  decideBranchingSet,
  flagOf,
  flagsOf,
  type BranchingSetInput,
  type BranchingSetPlan,
  type BranchingSetRejectionReason,
} from "./branching-set-judge.js";

/** 今のチームの値（git だけを渡し、ほかは既定） */
const team = (git: Record<string, unknown> = {}) => configSchema.parse({ git });

const plan = (t: ReturnType<typeof team>, input: BranchingSetInput): BranchingSetPlan => {
  const decision = decideBranchingSet(t, input);
  if (decision.kind !== "plan")
    throw new Error(`plan でない: ${decision.reason} ${decision.message}`);
  return decision;
};

const reject = (
  t: ReturnType<typeof team>,
  input: BranchingSetInput,
  reason: BranchingSetRejectionReason,
) => {
  const decision = decideBranchingSet(t, input);
  if (decision.kind !== "reject") throw new Error(`拒否でない: ${JSON.stringify(decision.mode)}`);
  expect(decision.reason).toBe(reason);
  return decision;
};

describe("オプションの形（flagOf・flagsOf）", () => {
  it("中の値の名前を CLI のオプションにする", () => {
    expect(flagOf("base")).toBe("--base");
    expect(WRITABLE_BRANCHING_MODES.map(flagsOf)).toEqual(["--base"]);
  });
});

describe("書く値と前後の決定（decideBranchingSet）", () => {
  it("書けるどのモードも、値を省けば既定の値で決まり、書いた値は選んだモードとして読み戻せる", () => {
    for (const mode of WRITABLE_BRANCHING_MODES) {
      const decided = plan(team(), { mode });
      expect(decided.mode.mode).toBe(mode);
      expect(readBranchingMode(decided.values)).toEqual(decided.mode);
      expect(decided.previous).toEqual({ mode: "github-flow", base: "main" });
      expect(decided.changes.map((c) => c.key)).toEqual(["git.base_branch"]);
    }
  });

  it("省いた base は今の git.base_branch を保ち、同じモードを値なしで選ぶと何も変わらない", () => {
    const trunk = team({ base_branch: "trunk" });
    expect(plan(trunk, { mode: "github-flow" }).mode).toEqual({
      mode: "github-flow",
      base: "trunk",
    });
    expect(plan(trunk, { mode: "github-flow" }).changes.every((c) => !c.changed)).toBe(true);
    const moved = plan(trunk, { mode: "github-flow", base: "main" });
    expect(moved.previous).toEqual({ mode: "github-flow", base: "trunk" });
    expect(moved.changes).toEqual([
      { key: "git.base_branch", before: "trunk", after: "main", changed: true },
    ]);
  });

  it("渡した値は config に書く形にそろえる（前後の空白を除く）", () => {
    expect(plan(team(), { mode: "github-flow", base: " dev " }).values).toEqual({
      git: { base_branch: "dev" },
    });
  });
});

describe("断る決定（decideBranchingSet）", () => {
  it("config の検査を通らない値は、検査の指摘を添えて断る", () => {
    // 空白だけの base は、そろえると空になり git.base_branch の検査を通らない
    const rejected = reject(team(), { mode: "github-flow", base: "  " }, "invalid_config");
    expect(rejected.message).toBe("The values of the mode github-flow do not make valid settings");
    expect(rejected.how).not.toBe("");
  });

  it("feature モードの config には書かずに断り、モードの替え方を案内する（git.branching.mode を書かないので、書いても feature のまま）", () => {
    for (const unit of ["epic", "iteration"]) {
      const feature = team({ branching: { mode: "feature", unit } });
      // base を渡しても、渡さなくても断る（base だけ書いて「github-flow にした」と答えない）
      for (const input of [
        { mode: "github-flow" },
        { mode: "github-flow", base: "dev" },
      ] as const) {
        const rejected = reject(feature, input, "feature_mode");
        expect(rejected.message).toBe(
          "The team's settings are in the feature mode (git.branching.mode), which dg config branching set does not write, so the mode would stay feature. Nothing was written",
        );
        expect(rejected.how).toBe(
          "To change the mode, run dg config set git.branching.mode github-flow; to change only the base, run dg config set git.base_branch <branch>",
        );
      }
    }
  });

  it("github-flow で unit だけを書いた config は断らない（unit は読まない）", () => {
    const decided = plan(team({ branching: { unit: "iteration" } }), { mode: "github-flow" });
    expect(decided.previous).toEqual({ mode: "github-flow", base: "main" });
  });
});
