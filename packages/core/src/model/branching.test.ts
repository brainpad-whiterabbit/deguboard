import { describe, expect, it } from "vitest";
import {
  BRANCHING_CONFIG_KEYS,
  BRANCHING_MODE_VALUES,
  BRANCHING_MODES,
  BRANCHING_PRESET_MODES,
  BRANCHING_PRESETS,
  BRANCHING_VALUES,
  type BranchingMode,
  type BranchingValues,
  branchingChangesOf,
  branchingModeWith,
  branchingStartOf,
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
  });

  it("カンバンの値がカスタムなら、どのモードも既定で base を今の base にする", () => {
    const starts = branchingStartsOf({ mode: "custom" }, "develop");
    expect(Object.keys(starts)).toEqual([...BRANCHING_MODES]);
    expect(starts["github-flow"]).toEqual({ mode: "github-flow", base: "develop" });
    for (const name of BRANCHING_MODES)
      for (const base of ["main", "develop", "trunk"]) {
        const values = branchingValuesOf(branchingStartOf(name, { mode: "custom" }, base));
        expect(configSchema.safeParse(values).success, `${name} ${base}`).toBe(true);
        expect(readBranchingMode(values).mode, `${name} ${base}`).toBe(name);
      }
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

  it("5 つの値の前後を決まった順に返し、モードが使わないキーは後が空になる", () => {
    const before: BranchingValues = {
      git: {
        base_branch: "develop",
        label_bases: ["hotfix=main", "core=lts"],
        label_prefixes: ["hotfix=hotfix"],
        promotions: ["develop=main"],
      },
      merge: { base_methods: [] },
    };
    const changes = branchingChangesOf(before, BRANCHING_VALUES["github-flow"]);
    expect(changes).toEqual([
      { key: "git.base_branch", before: "develop", after: "main", changed: true },
      { key: "git.label_bases", before: ["hotfix=main", "core=lts"], after: [], changed: true },
      { key: "git.label_prefixes", before: ["hotfix=hotfix"], after: [], changed: true },
      { key: "git.promotions", before: ["develop=main"], after: [], changed: true },
      { key: "merge.base_methods", before: [], after: [], changed: false },
    ]);
    expect(changes.map((c) => c.key)).toEqual([...BRANCHING_CONFIG_KEYS]);
    // 同じ値は変わらない（書いていない一覧と空の一覧は同じ）
    expect(
      branchingChangesOf(
        { git: { base_branch: "main", promotions: [] } },
        BRANCHING_VALUES["github-flow"],
      ).every((c) => !c.changed),
    ).toBe(true);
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
    "%s で作った値は config の検査を通り、config が読んだ値（空の一覧が入る）からも同じに読める",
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

  it("作る値は 5 つの値だけで、モードの名前を書かず、空の一覧も書かない", () => {
    for (const mode of MODES) {
      const values = branchingValuesOf(mode);
      expect(values).toEqual({ git: { base_branch: mode.base } });
    }
  });

  it("空の一覧の値は github-flow と読む", () => {
    expect(
      readBranchingMode({
        git: { base_branch: "main", label_bases: [], label_prefixes: [], promotions: [] },
        merge: { base_methods: [] },
      }),
    ).toEqual({ mode: "github-flow", base: "main" });
  });

  // 外したモード（git-flow・env・長く続くブランチ）の値や、手で入れた決まりは、github-flow では作れないのでカスタムと読む
  it.each<[string, BranchingValues]>([
    [
      "長く続くブランチへ squash で入れる決まり（前の long-lived の値）",
      { git: { base_branch: "main" }, merge: { base_methods: ["feature/*=squash"] } },
    ],
    [
      "develop に集めて main へ統合する決まり（前の git-flow の値）",
      {
        git: {
          base_branch: "develop",
          label_bases: ["hotfix=main"],
          label_prefixes: ["hotfix=hotfix"],
          promotions: ["develop=main"],
        },
      },
    ],
    [
      "環境のブランチへ統合する決まり（前の env の値）",
      {
        git: { base_branch: "main", promotions: ["main=staging", "staging=production"] },
        merge: { base_methods: ["staging=merge", "production=merge"] },
      },
    ],
    [
      "ラベルの決まりだけがある",
      { git: { base_branch: "main", label_bases: ["hotfix=release/1.x"] } },
    ],
    [
      "接頭辞の決まりだけがある",
      { git: { base_branch: "main", label_prefixes: ["hotfix=hotfix"] } },
    ],
    [
      "形に合わない項目がある",
      { git: { base_branch: "main" }, merge: { base_methods: ["feature/*"] } },
    ],
  ])("github-flow で作れない値はカスタム：%s", (_name, values) => {
    expect(readBranchingMode(values)).toEqual({ mode: "custom" });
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
