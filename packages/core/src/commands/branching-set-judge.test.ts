// dg config branching set の決定（decideBranchingSet）の組み合わせを、git もファイルも読まずに確かめる。
// 書く経路（1 回のコミット・権限・base の記録・接頭辞と同じ名前のブランチ）の代表は branching.test.ts が見る

import { describe, expect, it } from "vitest";
import { BRANCHING_MODES, readBranchingMode } from "../model/branching.js";
import { configSchema } from "../model/config.js";
import {
  decideBranchingSet,
  flagOf,
  flagsOf,
  type BranchingSetInput,
  type BranchingSetPlan,
  type BranchingSetRejectionReason,
} from "./branching-set-judge.js";

/** 今のチームの値（git と merge だけを渡し、ほかは既定） */
const team = (git: Record<string, unknown> = {}, merge: Record<string, unknown> = {}) =>
  configSchema.parse({ git, merge });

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
    expect(BRANCHING_MODES.map(flagsOf)).toEqual(["--base"]);
  });
});

describe("書く値と前後の決定（decideBranchingSet）", () => {
  it("どのモードも、値を省けば既定の値で決まり、書いた値は選んだモードとして読み戻せる", () => {
    for (const mode of BRANCHING_MODES) {
      const decided = plan(team(), { mode });
      expect(decided.mode.mode).toBe(mode);
      expect(readBranchingMode(decided.values)).toEqual(decided.mode);
      expect(decided.previous).toEqual({ mode: "github-flow", base: "main" });
      expect(decided.changes.map((c) => c.key)).toEqual([
        "git.base_branch",
        "git.label_bases",
        "git.label_prefixes",
        "git.promotions",
        "merge.base_methods",
      ]);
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
    expect(moved.changes.filter((c) => c.changed).map((c) => c.key)).toEqual(["git.base_branch"]);
  });

  it("手で入れた決まり（カスタム）からは、選んだモードの値で置き換え、使わないキーは後を空にする", () => {
    const custom = team(
      { label_bases: ["core=lts"], promotions: ["develop=main"] },
      { base_methods: ["lts=rebase"] },
    );
    const decided = plan(custom, { mode: "github-flow" });
    expect(decided.previous).toEqual({ mode: "custom" });
    expect(decided.changes).toEqual([
      { key: "git.base_branch", before: "main", after: "main", changed: false },
      { key: "git.label_bases", before: ["core=lts"], after: [], changed: true },
      { key: "git.label_prefixes", before: [], after: [], changed: false },
      { key: "git.promotions", before: ["develop=main"], after: [], changed: true },
      { key: "merge.base_methods", before: ["lts=rebase"], after: [], changed: true },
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
});
