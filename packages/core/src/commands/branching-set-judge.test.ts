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
  it("中の値の名前を CLI のオプションにし、一覧は 1 つずつ渡す単数の名前にする", () => {
    expect(flagOf("hotfixLabel")).toBe("--hotfix-label");
    expect(flagOf("branches")).toBe("--branch");
    expect(flagOf("envs")).toBe("--env");
    expect(BRANCHING_MODES.map(flagsOf)).toEqual([
      "--base",
      "--base, --branch",
      "--develop, --main, --hotfix-label, --hotfix-prefix",
      "--base, --env",
    ]);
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

  it("省いた中の値は、今の値が同じモードならその値を保ち、違うモードなら既定で base を今の base にする", () => {
    const github = team({ base_branch: "trunk" });
    expect(plan(github, { mode: "env", envs: ["qa", "prod"] }).mode).toEqual({
      mode: "env",
      base: "trunk",
      envs: ["qa", "prod"],
    });
    expect(plan(github, { mode: "long-lived" }).mode).toEqual({
      mode: "long-lived",
      base: "trunk",
      branches: ["feature/*"],
    });

    // 今の値が env なら、base だけを渡しても環境の並びは今の値のまま
    const env = team(
      { base_branch: "trunk", promotions: ["trunk=qa", "qa=prod"] },
      { base_methods: ["qa=merge", "prod=merge"] },
    );
    const moved = plan(env, { mode: "env", base: "main" });
    expect(moved.previous).toEqual({ mode: "env", base: "trunk", envs: ["qa", "prod"] });
    expect(moved.mode).toEqual({ mode: "env", base: "main", envs: ["qa", "prod"] });
    expect(moved.changes.filter((c) => c.changed).map((c) => c.key)).toEqual([
      "git.base_branch",
      "git.promotions",
    ]);
    // 同じモードを値なしで選ぶと、何も変わらない
    expect(plan(env, { mode: "env" }).changes.every((c) => !c.changed)).toBe(true);
  });

  it("今の base が既定のほかのブランチと同じ名前なら、既定のまま始める（git-flow の main）", () => {
    expect(plan(team(), { mode: "git-flow" }).mode).toEqual({
      mode: "git-flow",
      develop: "develop",
      main: "main",
      hotfixLabel: "hotfix",
      hotfixPrefix: "hotfix",
    });
    expect(plan(team({ base_branch: "dev" }), { mode: "git-flow" }).mode).toMatchObject({
      develop: "dev",
      main: "main",
    });
  });

  it("手で入れた決まり（カスタム）からは、選んだモードの値で置き換え、使わないキーは後を空にする", () => {
    const custom = team({ label_bases: ["core=lts"] }, { base_methods: ["lts=rebase"] });
    const decided = plan(custom, { mode: "git-flow", develop: "develop" });
    expect(decided.previous).toEqual({ mode: "custom" });
    expect(decided.changes).toEqual([
      { key: "git.base_branch", before: "main", after: "develop", changed: true },
      { key: "git.label_bases", before: ["core=lts"], after: ["hotfix=main"], changed: true },
      { key: "git.label_prefixes", before: [], after: ["hotfix=hotfix"], changed: true },
      { key: "git.promotions", before: [], after: ["develop=main"], changed: true },
      { key: "merge.base_methods", before: ["lts=rebase"], after: [], changed: true },
    ]);
  });

  it("渡した値は config に書く形にそろえる（前後の空白を除き、ラベルは小文字）", () => {
    expect(
      plan(team(), { mode: "git-flow", develop: " dev ", hotfix_label: "HotFix" }).mode,
    ).toMatchObject({ develop: "dev", hotfixLabel: "hotfix" });
    expect(plan(team(), { mode: "long-lived", branches: [" release/* "] }).values).toEqual({
      git: { base_branch: "main" },
      merge: { base_methods: ["release/*=squash"] },
    });
  });
});

describe("断る決定（decideBranchingSet）", () => {
  it("モードが使わない中の値は、並びの順にオプションの形で挙げ、ほかを確かめる前に断る", () => {
    // develop と main が同じ（config の検査を通らない）値も渡すが、使わない値の拒否が先
    const rejected = reject(
      team(),
      { mode: "github-flow", envs: ["staging"], main: "main", develop: "main" },
      "unused_values",
    );
    expect(rejected).toEqual({
      kind: "reject",
      reason: "unused_values",
      message: "The mode github-flow does not take --develop, --main, --env",
      how: "Its values are --base",
    });
  });

  it("long-lived・env の空の一覧は、そのモードのオプションを案内して断る", () => {
    expect(reject(team(), { mode: "long-lived", branches: [] }, "empty_list").how).toBe(
      "Give at least one with --branch",
    );
    expect(reject(team(), { mode: "env", envs: [] }, "empty_list").how).toBe(
      "Give at least one with --env",
    );
  });

  it("config の検査を通らない値は、検査の指摘を添えて断る", () => {
    // 統合の流れの入れ元と入れ先が同じ（develop=develop）・環境の並びが base に戻る・同じパターンが 2 つ・接頭辞に使えない文字
    for (const input of [
      { mode: "git-flow", main: "develop" },
      { mode: "env", envs: ["main"] },
      { mode: "long-lived", branches: ["feature/*", "feature/*"] },
      { mode: "git-flow", hotfix_prefix: "hot/fix" },
    ] satisfies BranchingSetInput[]) {
      const rejected = reject(team(), input, "invalid_config");
      expect(rejected.message).toBe(
        `The values of the mode ${input.mode} do not make valid settings`,
      );
      expect(rejected.how).not.toBe("");
    }
  });

  it("config の検査は通るが選んだモードとして読み戻せない値（環境の並びが base を通って輪になる）は断る", () => {
    // main → x → main。読み取りは輪の手前で並びを切るので、作り直した値と合わずにカスタムと読む
    const input = { mode: "env", envs: ["x", "main"] } as const;
    expect(
      readBranchingMode({
        git: { base_branch: "main", promotions: ["main=x", "x=main"] },
        merge: { base_methods: ["x=merge", "main=merge"] },
      }),
    ).toEqual({ mode: "custom" });
    expect(reject(team(), input, "not_read_back")).toEqual({
      kind: "reject",
      reason: "not_read_back",
      message: "The values of the mode env would not read back as env",
      how: "Check --base, --env (dg config branching set --dry-run shows the values a mode writes)",
    });
    // 今の値が同じモードのときも、渡した値が輪を作れば同じに断る
    const env = team(
      { base_branch: "main", promotions: ["main=qa"] },
      { base_methods: ["qa=merge"] },
    );
    expect(reject(env, input, "not_read_back").message).toBe(
      "The values of the mode env would not read back as env",
    );
  });
});
