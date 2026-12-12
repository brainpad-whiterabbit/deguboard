import { describe, expect, it } from "vitest";
import { BRANCHING_PRESETS, BRANCHING_VALUES, DEFAULT_BRANCHING } from "./branching.js";
import { configSchema } from "./config.js";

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

  it("空の一覧を書かない（既定と同じ値をファイルに足さない）", () => {
    for (const preset of BRANCHING_PRESETS) {
      const { git, merge } = BRANCHING_VALUES[preset];
      for (const list of [git.label_bases, git.label_prefixes, git.promotions, merge?.base_methods])
        if (list !== undefined) expect(list.length, preset).toBeGreaterThan(0);
    }
  });
});
