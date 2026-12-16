import { describe, expect, it } from "vitest";
import {
  BRANCHING_CONFIG_KEYS,
  BRANCHING_MODE_VALUES,
  BRANCHING_MODES,
  BRANCHING_PRESET_MODES,
  BRANCHING_PRESETS,
  BRANCHING_VALUES,
  type BranchingMode,
  branchingChangesOf,
  branchingModeWith,
  branchingStartsOf,
  branchingValuesOf,
  DEFAULT_BRANCHING,
  presetValuesOf,
  readBranchingMode,
} from "./branching.js";
import { configSchema } from "./config.js";

describe("モードを選んで書くときの入れ始めの中の値と、書く前後の値", () => {
  it("読み取ったモードと同じモードはその中の値にする", () => {
    const reading: BranchingMode = { mode: "github-flow", base: "trunk" };
    expect(branchingStartsOf(reading, "trunk")).toEqual({ "github-flow": reading });
    expect(Object.keys(branchingStartsOf(reading, "trunk"))).toEqual([...BRANCHING_MODES]);
  });

  it("渡した中の値を入れ始めの値に重ね、config に書く形にそろえる（前後の空白）", () => {
    const start = BRANCHING_PRESET_MODES["github-flow"];
    expect(branchingModeWith(start, { base: " trunk " })).toEqual({
      mode: "github-flow",
      base: "trunk",
    });
    expect(branchingModeWith(start, {})).toEqual(start);
  });

  it("モードごとの中の値の名前は、BranchingMode の項目と同じ", () => {
    for (const mode of Object.values(BRANCHING_PRESET_MODES))
      expect([...BRANCHING_MODE_VALUES[mode.mode]]).toEqual(
        Object.keys(mode).filter((key) => key !== "mode"),
      );
  });

  it("ブランチ戦略の値の前後を返し、同じ値は変わらないとする", () => {
    const after = BRANCHING_VALUES["github-flow"];
    const changes = branchingChangesOf({ git: { base_branch: "develop" } }, after);
    expect(changes).toEqual([
      { key: "git.base_branch", before: "develop", after: "main", changed: true },
    ]);
    expect(changes.map((c) => c.key)).toEqual([...BRANCHING_CONFIG_KEYS]);
    expect(branchingChangesOf(after, after).every((c) => !c.changed)).toBe(true);
  });
});

/** プリセットとは違う名前の中の値（決め打ちの名前でしか行き来できない、という誤りを見つける） */
const MODES: BranchingMode[] = [
  { mode: "github-flow", base: "main" },
  { mode: "github-flow", base: "trunk" },
];

describe("ブランチ戦略のモードと config の値の行き来", () => {
  it("試すモードはすべてのモードを含む", () => {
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
    expect(readBranchingMode(BRANCHING_VALUES[preset])).toEqual(BRANCHING_PRESET_MODES[preset]);
  });

  it.each(BRANCHING_PRESETS)(
    "base を渡したプリセット %s の値は、base を替えた同じプリセットのモードと読む",
    (preset) => {
      const values = presetValuesOf(preset, "trunk");
      expect(values.git.base_branch).toBe("trunk");
      expect(readBranchingMode(values)).toEqual({
        ...BRANCHING_PRESET_MODES[preset],
        base: "trunk",
      });
      expect(configSchema.safeParse(values).success).toBe(true);
    },
  );

  it("base を渡さないプリセットの値は、プリセットの値のまま", () => {
    for (const preset of BRANCHING_PRESETS)
      expect(presetValuesOf(preset)).toEqual(BRANCHING_VALUES[preset]);
  });

  it("作る値はブランチ戦略の値だけで、モードの名前を書かない", () => {
    for (const mode of MODES) {
      const values = branchingValuesOf(mode);
      expect(values).toEqual({ git: { base_branch: mode.base } });
    }
  });
});

describe("ブランチ戦略のプリセット", () => {
  // dg init --branching が受ける名前と書く値（キーの並びも config のファイルに出る）
  it("受ける名前と、それぞれが書く値", () => {
    expect([...BRANCHING_PRESETS]).toEqual(["github-flow"]);
    const written = { "github-flow": { git: { base_branch: "main" } } };
    expect(BRANCHING_VALUES).toEqual(written);
    expect(JSON.stringify(BRANCHING_VALUES)).toBe(JSON.stringify(written));
  });

  it.each(BRANCHING_PRESETS)("%s の値は config の検査を通り、書いた値のまま読める", (preset) => {
    const values = BRANCHING_VALUES[preset];
    const parsed = configSchema.safeParse(values);
    expect(parsed.success, parsed.success ? "" : parsed.error.message).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.git).toMatchObject(values.git);
  });

  it("既定は github-flow で、base を main にするだけ（省いたときの今までの init と同じ）", () => {
    expect(DEFAULT_BRANCHING).toBe("github-flow");
    expect(BRANCHING_VALUES["github-flow"]).toEqual({ git: { base_branch: "main" } });
  });
});
