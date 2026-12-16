// dg config branching set の決定（decideBranchingSet）の組み合わせを、git もファイルも読まずに確かめる。
// 書く経路（1 回のコミット・権限・base の記録）の代表は branching.test.ts が見る

import { describe, expect, it } from "vitest";
import { BRANCHING_MODES, BRANCHING_UNITS, readBranchingMode } from "../model/branching.js";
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
    expect(BRANCHING_MODES.map(flagsOf)).toEqual(["--base", "--base, --unit"]);
  });
});

/** 前後の表（キーの後ろだけ → [前, 後]。変わらない値は 1 つ） */
const rows = (decided: BranchingSetPlan) =>
  Object.fromEntries(
    decided.changes.map((c) => {
      expect(c.changed).toBe(c.before !== c.after);
      return [c.key.split(".").at(-1)!, c.changed ? [c.before, c.after] : [c.before]];
    }),
  );
/** config.yaml に書くキーと値 */
const writes = (decided: BranchingSetPlan) =>
  Object.fromEntries(decided.writes.map((w) => [w.key, w.after]));

describe("書く値と前後の決定（decideBranchingSet）", () => {
  it("今のモードと単位のどの組からどのモードへも決まり、書いた値は選んだモードとして読み戻せる。前後はいつも 3 つの値を並べる", () => {
    for (const from of BRANCHING_MODES)
      for (const unit of BRANCHING_UNITS)
        for (const mode of BRANCHING_MODES) {
          const before = team({ base_branch: "trunk", branching: { mode: from, unit } });
          const decided = plan(before, { mode });
          // 省いた base と unit は、今のモードによらず今の値
          expect(decided.mode).toEqual(
            mode === "feature" ? { mode, base: "trunk", unit } : { mode, base: "trunk" },
          );
          expect(decided.previous).toEqual(readBranchingMode(before));
          expect(readBranchingMode(decided.values)).toEqual(decided.mode);
          expect(rows(decided)).toEqual({
            base_branch: ["trunk"],
            mode: from === mode ? [mode] : [from, mode],
            unit: [unit],
          });
          if (from === mode) expect(decided.writes).toEqual([]);
        }
  });

  it("省いた base は今の git.base_branch を保ち、渡した base だけが変わる", () => {
    const trunk = team({ base_branch: "trunk" });
    const moved = plan(trunk, { mode: "github-flow", base: "main" });
    expect(moved.previous).toEqual({ mode: "github-flow", base: "trunk" });
    expect(rows(moved)).toEqual({
      base_branch: ["trunk", "main"],
      mode: ["github-flow"],
      unit: ["epic"],
    });
    expect(writes(moved)).toEqual({ "git.base_branch": "main" });
  });

  it("feature の --unit を省くと、config に unit がなければ epic。どちらでも mode と unit の 2 つを config に書く", () => {
    const omitted = plan(team(), { mode: "feature" });
    expect(omitted.mode).toEqual({ mode: "feature", base: "main", unit: "epic" });
    const both = { "git.branching.mode": "feature", "git.branching.unit": "epic" };
    expect(writes(omitted)).toEqual(both);
    expect(writes(plan(team(), { mode: "feature", unit: "epic" }))).toEqual(both);

    const iteration = plan(team(), { mode: "feature", unit: "iteration" });
    expect(rows(iteration)).toEqual({
      base_branch: ["main"],
      mode: ["github-flow", "feature"],
      unit: ["epic", "iteration"],
    });
    expect(writes(iteration)).toEqual({ ...both, "git.branching.unit": "iteration" });
  });

  it("feature のまま単位だけ、feature と一緒に base も替えられる", () => {
    const feature = team({ branching: { mode: "feature", unit: "iteration" } });
    expect(rows(plan(feature, { mode: "feature", unit: "epic" }))).toEqual({
      base_branch: ["main"],
      mode: ["feature"],
      unit: ["iteration", "epic"],
    });
    const based = plan(team(), { mode: "feature", unit: "iteration", base: "develop" });
    expect(based.mode).toEqual({ mode: "feature", base: "develop", unit: "iteration" });
    expect(writes(based)).toEqual({
      "git.base_branch": "develop",
      "git.branching.mode": "feature",
      "git.branching.unit": "iteration",
    });
  });

  it("github-flow に戻すときは unit に触れず、feature に戻すと前の単位になる", () => {
    const back = plan(team({ branching: { mode: "feature", unit: "iteration" } }), {
      mode: "github-flow",
    });
    expect(writes(back)).toEqual({ "git.branching.mode": "github-flow" });
    expect(back.values.git.branching).toEqual({ mode: "github-flow", unit: "iteration" });
    const again = plan(team({ branching: back.values.git.branching }), { mode: "feature" });
    expect(again.mode).toEqual({ mode: "feature", base: "main", unit: "iteration" });
  });

  it("渡した値は config に書く形にそろえる（前後の空白を除く）", () => {
    for (const mode of BRANCHING_MODES)
      expect(plan(team(), { mode, base: " dev " }).values.git.base_branch).toBe("dev");
  });
});

describe("断る決定（decideBranchingSet）", () => {
  it("config の検査を通らない値は、検査の指摘を添えて断る", () => {
    // 空白だけの base は、そろえると空になり git.base_branch の検査を通らない
    for (const mode of BRANCHING_MODES) {
      const rejected = reject(team(), { mode, base: "  " }, "invalid_config");
      expect(rejected.message).toBe(`The values of the mode ${mode} do not make valid settings`);
      expect(rejected.how).not.toBe("");
    }
  });

  it("github-flow に渡した unit は、今のモードによらず、黙って捨てずに断る", () => {
    for (const from of BRANCHING_MODES)
      for (const unit of BRANCHING_UNITS) {
        const before = team({ branching: { mode: from } });
        const rejected = reject(before, { mode: "github-flow", unit }, "unused_value");
        expect(rejected.message).toBe("The mode github-flow does not take --unit");
        expect(rejected.how).toBe("Leave --unit out, or choose the mode that takes it (feature)");
      }
  });
});
