import { describe, expect, it } from "vitest";
import {
  BRANCHING_CONFIG_KEYS,
  BRANCHING_CONFIG_KEYS_TEXT,
  BRANCHING_MODE_VALUES,
  BRANCHING_MODES,
  BRANCHING_PRESET_MODES,
  BRANCHING_PRESETS,
  BRANCHING_UNITS,
  type BranchingMode,
  branchingAfter,
  branchingChangesOf,
  branchingModeWith,
  branchingStartsOf,
  branchingValuesOf,
  DEFAULT_BRANCHING,
  presetValuesOf,
  readBranchingMode,
  unusedModeValues,
} from "./branching.js";
import { configSchema } from "./config.js";

describe("モードを選んで書くときの入れ始めの中の値と、書く前後の値", () => {
  it("入れ始めの値は、今のモードによらず今の config の base と unit。unit を書いていなければ epic", () => {
    for (const mode of BRANCHING_MODES) {
      const git = { base_branch: "trunk", branching: { mode, unit: "iteration" } } as const;
      const starts = branchingStartsOf({ git });
      expect(starts).toEqual({
        "github-flow": { mode: "github-flow", base: "trunk" },
        feature: { mode: "feature", base: "trunk", unit: "iteration" },
      });
      expect(Object.keys(starts)).toEqual([...BRANCHING_MODES]);
    }
    expect(branchingStartsOf({ git: { base_branch: "main" } }).feature).toEqual({
      mode: "feature",
      base: "main",
      unit: "epic",
    });
  });

  it("モードが使わない値は、渡したものだけを挙げる", () => {
    expect(unusedModeValues("github-flow", { base: "main", unit: "epic" })).toEqual(["unit"]);
    expect(unusedModeValues("github-flow", { base: "main", unit: undefined })).toEqual([]);
    expect(unusedModeValues("feature", { base: "main", unit: "epic" })).toEqual([]);
  });

  it("渡した中の値を入れ始めの値に重ね、config に書く形にそろえる（前後の空白）", () => {
    const start = BRANCHING_PRESET_MODES["github-flow"];
    expect(branchingModeWith(start, { base: " trunk " })).toEqual({
      mode: "github-flow",
      base: "trunk",
    });
    expect(branchingModeWith(start, {})).toEqual(start);
    const feature = BRANCHING_PRESET_MODES.feature;
    expect(branchingModeWith(feature, { unit: "iteration" })).toEqual({
      mode: "feature",
      base: "main",
      unit: "iteration",
    });
    expect(branchingModeWith(feature, {})).toEqual(feature);
  });

  it("モードごとの中の値の名前は、BranchingMode の項目と同じ", () => {
    for (const mode of Object.values(BRANCHING_PRESET_MODES))
      expect([...BRANCHING_MODE_VALUES[mode.mode]]).toEqual(
        Object.keys(mode).filter((key) => key !== "mode"),
      );
  });

  it("ブランチ戦略の値の前後をどのキーも返し、同じ値は変わらないとする", () => {
    const before = { git: { base_branch: "develop" } };
    const after = branchingAfter(before, { mode: "feature", base: "main", unit: "epic" });
    expect(branchingChangesOf(before, after)).toEqual([
      { key: "git.base_branch", before: "develop", after: "main", changed: true },
      { key: "git.branching.mode", before: "github-flow", after: "feature", changed: true },
      { key: "git.branching.unit", before: "epic", after: "epic", changed: false },
    ]);
    expect(branchingChangesOf(after, after).every((c) => !c.changed)).toBe(true);
  });
});

describe("config の値からモードを読み取る（readBranchingMode）", () => {
  const read = (git: Record<string, unknown>) => readBranchingMode(configSchema.parse({ git }));

  it("モードは git.branching.mode で決まり、書いていなければ github-flow", () => {
    expect(BRANCHING_MODES).toEqual(["github-flow", "feature"]);
    expect(BRANCHING_UNITS).toEqual(["epic", "iteration"]);
    expect(read({})).toEqual({ mode: "github-flow", base: "main" });
    expect(read({ base_branch: "trunk", branching: { mode: "github-flow" } })).toEqual({
      mode: "github-flow",
      base: "trunk",
    });
  });

  it("feature は unit を中の値に持ち、unit を書いていなければ epic", () => {
    expect(read({ branching: { mode: "feature" } })).toEqual({
      mode: "feature",
      base: "main",
      unit: "epic",
    });
    expect(read({ base_branch: "dev", branching: { mode: "feature", unit: "iteration" } })).toEqual(
      { mode: "feature", base: "dev", unit: "iteration" },
    );
  });

  it("github-flow は unit を読まない（unit だけを書いた config も github-flow で、中の値に unit を持たない）", () => {
    expect(read({ branching: { unit: "iteration" } })).toEqual({
      mode: "github-flow",
      base: "main",
    });
  });

  it("知らないモードと単位は config の検査が拒む", () => {
    expect(configSchema.safeParse({ git: { branching: { mode: "git-flow" } } }).success).toBe(
      false,
    );
    expect(configSchema.safeParse({ git: { branching: { unit: "ticket" } } }).success).toBe(false);
  });

  it("モードを読み取り、モードを選んで書くキーは、base とモードと単位", () => {
    expect([...BRANCHING_CONFIG_KEYS]).toEqual([
      "git.base_branch",
      "git.branching.mode",
      "git.branching.unit",
    ]);
    expect(BRANCHING_CONFIG_KEYS_TEXT).toBe(
      "git.base_branch, git.branching.mode, and git.branching.unit",
    );
  });
});

/** プリセットとは違う中の値（決め打ちの値でしか行き来できない、という誤りを見つける） */
const MODES: BranchingMode[] = [
  { mode: "github-flow", base: "main" },
  { mode: "github-flow", base: "trunk" },
  { mode: "feature", base: "main", unit: "epic" },
  { mode: "feature", base: "trunk", unit: "iteration" },
];

describe("モードと config の値の行き来", () => {
  it("試すモードは、すべてのモードを含む", () => {
    expect([...new Set(MODES.map((m) => m.mode))]).toEqual([...BRANCHING_MODES]);
  });

  it.each(MODES.map((m) => [JSON.stringify(m), m] as const))(
    "%s で作った値を読み取ると、同じモードと中の値に戻る",
    (_name, mode) => {
      expect(readBranchingMode(branchingValuesOf(mode))).toEqual(mode);
    },
  );

  it.each(MODES.map((m) => [JSON.stringify(m), m] as const))(
    "%s で作った値は config の検査を通り、config が読んだ値からも同じに読める",
    (_name, mode) => {
      const parsed = configSchema.safeParse(branchingValuesOf(mode));
      expect(parsed.success, parsed.success ? "" : parsed.error.message).toBe(true);
      if (parsed.success) expect(readBranchingMode(parsed.data)).toEqual(mode);
    },
  );

  it.each(BRANCHING_PRESETS)("プリセット %s の値は、プリセットのモードと中の値に戻る", (preset) => {
    expect(readBranchingMode(presetValuesOf(preset))).toEqual(BRANCHING_PRESET_MODES[preset]);
  });

  it.each(BRANCHING_PRESETS)(
    "base を渡したプリセット %s の値は、base を替えた同じプリセットのモードと読む",
    (preset) => {
      const values = presetValuesOf(preset, { base: "trunk" });
      expect(values.git.base_branch).toBe("trunk");
      expect(readBranchingMode(values)).toEqual({
        ...BRANCHING_PRESET_MODES[preset],
        base: "trunk",
      });
      expect(configSchema.safeParse(values).success).toBe(true);
    },
  );

  it("中の値を渡さないプリセットの値は、プリセットのモードから作る値のまま。feature は unit だけも替えられる", () => {
    for (const preset of BRANCHING_PRESETS)
      expect(presetValuesOf(preset)).toEqual(branchingValuesOf(BRANCHING_PRESET_MODES[preset]));
    expect(presetValuesOf("feature", { unit: "iteration" })).toEqual({
      git: { base_branch: "main", branching: { mode: "feature", unit: "iteration" } },
    });
  });
});

describe("ブランチ戦略のプリセット", () => {
  // dg init --branching が受ける名前と書く値（キーの並びも config のファイルに出る）
  it("受ける名前と、それぞれが書く値", () => {
    expect([...BRANCHING_PRESETS]).toEqual(["github-flow", "feature"]);
    const written = {
      "github-flow": { git: { base_branch: "main" } },
      feature: { git: { base_branch: "main", branching: { mode: "feature", unit: "epic" } } },
    };
    const values = Object.fromEntries(BRANCHING_PRESETS.map((p) => [p, presetValuesOf(p)]));
    expect(values).toEqual(written);
    expect(JSON.stringify(values)).toBe(JSON.stringify(written));
  });

  it.each(BRANCHING_PRESETS)("%s の値は config の検査を通り、書いた値のまま読める", (preset) => {
    const values = presetValuesOf(preset);
    const parsed = configSchema.safeParse(values);
    expect(parsed.success, parsed.success ? "" : parsed.error.message).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.git).toMatchObject(values.git);
  });

  it("既定は github-flow で、base を main にするだけ（省いたときの今までの init と同じ）", () => {
    expect(DEFAULT_BRANCHING).toBe("github-flow");
    expect(presetValuesOf("github-flow")).toEqual({ git: { base_branch: "main" } });
  });
});
