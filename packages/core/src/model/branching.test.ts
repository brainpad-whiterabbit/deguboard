import { describe, expect, it } from "vitest";
import { BRANCHING_PRESETS, BRANCHING_VALUES, DEFAULT_BRANCHING } from "./branching.js";
import { configSchema } from "./config.js";
import { decideMergeMethod } from "./merge-method.js";

describe("ブランチ戦略のプリセット", () => {
  it.each(BRANCHING_PRESETS)("%s の値は config の検査を通り、書いた値のまま読める", (preset) => {
    const values = BRANCHING_VALUES[preset];
    const parsed = configSchema.safeParse(values);
    expect(parsed.success, parsed.success ? "" : parsed.error.message).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.git).toMatchObject(values.git);
    if (values.merge) expect(parsed.data.merge).toMatchObject(values.merge);
  });

  it("既定は github-flow で、base を main にするだけ（省いたときの今までの init と同じ）", () => {
    expect(DEFAULT_BRANCHING).toBe("github-flow");
    expect(BRANCHING_VALUES["github-flow"]).toEqual({ git: { base_branch: "main" } });
  });

  // merge.base_methods はチケットの base だけで方法を選ぶ。main に merge を書くと、main を base にする普通のチケットが
  // マージコミットになり、review.mode: local の dg merge に拒まれる
  it.each([
    ["feature", "main", "Epic の外の普通のチケット"],
    ["git-flow", "main", "hotfix のラベルのチケット"],
    ["git-flow", "develop", "普通のチケット"],
  ] as const)("%s では base が %s の%sを squash でマージする", (preset, base, _ticket) => {
    const { merge } = configSchema.parse(BRANCHING_VALUES[preset]);
    const decided = decideMergeMethod({
      base,
      baseMethods: merge.base_methods,
      fallback: merge.method,
    });
    expect(decided.method).toBe("squash");
  });

  it("空の一覧を書かない（既定と同じ値をファイルに足さない）", () => {
    for (const preset of BRANCHING_PRESETS) {
      const { git, merge } = BRANCHING_VALUES[preset];
      for (const list of [git.label_bases, git.label_prefixes, git.promotions, merge?.base_methods])
        if (list !== undefined) expect(list.length, preset).toBeGreaterThan(0);
    }
  });
});
