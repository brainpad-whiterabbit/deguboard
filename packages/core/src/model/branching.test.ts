import { describe, expect, it } from "vitest";
import {
  BRANCHING_CONFIG_KEYS,
  BRANCHING_CONFIG_KEYS_TEXT,
  BRANCHING_MODE_VALUES,
  BRANCHING_MODES,
  BRANCHING_PRESET_MODES,
  BRANCHING_PRESETS,
  BRANCHING_UNITS,
  BRANCHING_VALUES,
  BRANCHING_WRITTEN_KEYS,
  WRITABLE_BRANCHING_MODES,
  type BranchingMode,
  type WritableMode,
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
    expect(Object.keys(branchingStartsOf(reading, "trunk"))).toEqual([...WRITABLE_BRANCHING_MODES]);
  });

  it("feature と読み取ったときも、入れ始めの値は書けるモードの分だけで、base を今の git.base_branch にした既定になる", () => {
    const reading: BranchingMode = { mode: "feature", base: "trunk", unit: "iteration" };
    expect(branchingStartsOf(reading, "trunk")).toEqual({
      "github-flow": { mode: "github-flow", base: "trunk" },
    });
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
    expect(changes.map((c) => c.key)).toEqual([...BRANCHING_WRITTEN_KEYS]);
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

  it("モードを読み取るキーは、base とモードと単位。モードを選んで書くのは base だけ", () => {
    expect([...BRANCHING_CONFIG_KEYS]).toEqual([
      "git.base_branch",
      "git.branching.mode",
      "git.branching.unit",
    ]);
    expect(BRANCHING_CONFIG_KEYS_TEXT).toBe(
      "git.base_branch, git.branching.mode, and git.branching.unit",
    );
    expect([...BRANCHING_WRITTEN_KEYS]).toEqual(["git.base_branch"]);
  });
});

/** プリセットとは違う名前の中の値（決め打ちの名前でしか行き来できない、という誤りを見つける） */
const MODES: WritableMode[] = [
  { mode: "github-flow", base: "main" },
  { mode: "github-flow", base: "trunk" },
];

describe("書けるモードと config の値の行き来", () => {
  it("試すモードは、書けるすべてのモードを含む", () => {
    expect([...new Set(MODES.map((m) => m.mode))]).toEqual([...WRITABLE_BRANCHING_MODES]);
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

  it("作る値は base だけで、git.branching を書かない", () => {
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
