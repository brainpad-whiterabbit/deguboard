import { describe, expect, it } from "vitest";
import {
  BRANCHING_CONFIG_KEYS,
  BRANCHING_MODE_VALUES,
  BRANCHING_MODES,
  BRANCHING_PRESET_MODES,
  BRANCHING_PRESETS,
  BRANCHING_VALUES,
  type BranchingMode,
  type BranchingPreset,
  type BranchingValues,
  branchingChangesOf,
  branchingModeWith,
  branchingStartOf,
  branchingStartsOf,
  branchingValuesOf,
  unusedModeValues,
  DEFAULT_BRANCHING,
  presetBaseClash,
  presetValuesOf,
  readBranchingMode,
} from "./branching.js";
import { configSchema } from "./config.js";
import { decideMergeMethod } from "./merge-method.js";

describe("モードを選んで書くときの入れ始めの中の値と、書く前後の値", () => {
  const GIT_FLOW = BRANCHING_PRESET_MODES["git-flow"];

  it("読み取ったモードと同じモードはその中の値、ほかのモードは既定で base を今の base にする", () => {
    const reading: BranchingMode = { mode: "long-lived", base: "trunk", branches: ["lts/*"] };
    expect(branchingStartsOf(reading, "trunk")).toEqual({
      "github-flow": { mode: "github-flow", base: "trunk" },
      "long-lived": reading,
      "git-flow": { ...GIT_FLOW, develop: "trunk" },
      env: { mode: "env", base: "trunk", envs: ["staging", "production"] },
    });
  });

  it("カンバンの値がカスタムなら、どのモードも既定で base を今の base にする", () => {
    const starts = branchingStartsOf({ mode: "custom" }, "develop");
    expect(Object.keys(starts)).toEqual([...BRANCHING_MODES]);
    expect(starts["long-lived"]).toEqual({
      mode: "long-lived",
      base: "develop",
      branches: ["feature/*"],
    });
    expect(starts["git-flow"]).toEqual(GIT_FLOW);
  });

  it("今の base が既定のほかのブランチと同じ名前なら、base を替えずに既定のままにする（入れ元と入れ先を同じにしない）", () => {
    // git-flow の main、env の staging・production
    expect(branchingStartOf("git-flow", { mode: "custom" }, "main")).toEqual(GIT_FLOW);
    expect(branchingStartOf("env", { mode: "custom" }, "staging")).toEqual(
      BRANCHING_PRESET_MODES.env,
    );
    for (const name of BRANCHING_MODES)
      for (const base of ["main", "develop", "staging", "production", "trunk"]) {
        const values = branchingValuesOf(branchingStartOf(name, { mode: "custom" }, base));
        expect(configSchema.safeParse(values).success, `${name} ${base}`).toBe(true);
        expect(readBranchingMode(values).mode, `${name} ${base}`).toBe(name);
      }
  });

  it("渡した中の値を入れ始めの値に重ね、config に書く形にそろえる（前後の空白・ラベルの小文字）", () => {
    expect(
      branchingModeWith(GIT_FLOW, { main: " release ", hotfixLabel: " Urgent ", envs: ["x"] }),
    ).toEqual({ ...GIT_FLOW, main: "release", hotfixLabel: "urgent" });
    expect(
      branchingModeWith(BRANCHING_PRESET_MODES.env, { base: "trunk", envs: [" qa ", "prod"] }),
    ).toEqual({ mode: "env", base: "trunk", envs: ["qa", "prod"] });
    expect(branchingModeWith(BRANCHING_PRESET_MODES.feature, {})).toEqual(
      BRANCHING_PRESET_MODES.feature,
    );
  });

  it("モードが使わない中の値の名前を返す（省いた値は数えない）", () => {
    expect(unusedModeValues("github-flow", { base: "main", envs: ["x"], develop: "d" })).toEqual([
      "envs",
      "develop",
    ]);
    expect(unusedModeValues("git-flow", { base: "main" })).toEqual(["base"]);
    expect(unusedModeValues("env", { base: "main", envs: ["x"], main: undefined })).toEqual([]);
    // どのモードの値の名前も、BranchingMode の項目と同じ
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
    const changes = branchingChangesOf(before, branchingValuesOf(BRANCHING_PRESET_MODES.env));
    expect(changes).toEqual([
      { key: "git.base_branch", before: "develop", after: "main", changed: true },
      { key: "git.label_bases", before: ["hotfix=main", "core=lts"], after: [], changed: true },
      { key: "git.label_prefixes", before: ["hotfix=hotfix"], after: [], changed: true },
      {
        key: "git.promotions",
        before: ["develop=main"],
        after: ["main=staging", "staging=production"],
        changed: true,
      },
      {
        key: "merge.base_methods",
        before: [],
        after: ["staging=merge", "production=merge"],
        changed: true,
      },
    ]);
    expect(changes.map((c) => c.key)).toEqual([...BRANCHING_CONFIG_KEYS]);
    // 同じ値は変わらない（書いていない一覧と空の一覧は同じ）
    expect(
      branchingChangesOf({ git: { base_branch: "main", promotions: [] } }, BRANCHING_VALUES.env)
        .filter((c) => !c.changed)
        .map((c) => c.key),
    ).toEqual(["git.base_branch", "git.label_bases", "git.label_prefixes"]);
  });
});

/** プリセットとは違う名前の中の値（決め打ちの名前でしか行き来できない、という誤りを見つける） */
const MODES: BranchingMode[] = [
  { mode: "github-flow", base: "main" },
  { mode: "github-flow", base: "trunk" },
  { mode: "long-lived", base: "main", branches: ["feature/*"] },
  { mode: "long-lived", base: "trunk", branches: ["release/*", "feature/*", "lts"] },
  {
    mode: "git-flow",
    develop: "develop",
    main: "main",
    hotfixLabel: "hotfix",
    hotfixPrefix: "hotfix",
  },
  { mode: "git-flow", develop: "dev", main: "master", hotfixLabel: "urgent", hotfixPrefix: "fix" },
  { mode: "env", base: "main", envs: ["production"] },
  { mode: "env", base: "trunk", envs: ["dev", "staging", "production"] },
];

describe("ブランチ戦略のモードと config の値の行き来", () => {
  it("試すモードは 4 つをすべて含む", () => {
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

  // dg init --branching <プリセット> --base-branch trunk が書く値。base だけを替え、統合の流れも trunk から始まる
  const PRESETS_ON_TRUNK: Record<BranchingPreset, BranchingMode> = {
    "github-flow": { mode: "github-flow", base: "trunk" },
    feature: { mode: "long-lived", base: "trunk", branches: ["feature/*"] },
    "git-flow": {
      mode: "git-flow",
      develop: "trunk",
      main: "main",
      hotfixLabel: "hotfix",
      hotfixPrefix: "hotfix",
    },
    env: { mode: "env", base: "trunk", envs: ["staging", "production"] },
    "trunk-release": { mode: "long-lived", base: "trunk", branches: ["release/*"] },
  };

  it.each(BRANCHING_PRESETS)(
    "base を渡したプリセット %s の値は、base を替えた同じプリセットのモードと読む",
    (preset) => {
      const values = presetValuesOf(preset, "trunk");
      expect(values.git.base_branch).toBe("trunk");
      expect(readBranchingMode(values)).toEqual(PRESETS_ON_TRUNK[preset]);
      expect(configSchema.safeParse(values).success).toBe(true);
    },
  );

  it("base を渡さないプリセットの値は、プリセットの値のまま", () => {
    for (const preset of BRANCHING_PRESETS)
      expect(presetValuesOf(preset)).toEqual(BRANCHING_VALUES[preset]);
  });

  it("env と git-flow の統合の流れは、渡した base から始まる", () => {
    expect(presetValuesOf("env", "trunk").git.promotions).toEqual([
      "trunk=staging",
      "staging=production",
    ]);
    expect(presetValuesOf("git-flow", "trunk").git.promotions).toEqual(["trunk=main"]);
  });

  it("プリセットのほかのブランチと同じ base は、ぶつかる名前を返す（git-flow + main、env + staging）", () => {
    expect(presetBaseClash("git-flow", "main")).toBe("main");
    expect(presetBaseClash("env", "staging")).toBe("staging");
    expect(presetBaseClash("env", "production")).toBe("production");
    for (const preset of BRANCHING_PRESETS) expect(presetBaseClash(preset, "trunk")).toBeNull();
    // ぶつからない base は、プリセットのほかのブランチと違うので統合の流れの入れ元と入れ先が分かれる
    expect(presetBaseClash("env", "main")).toBeNull();
    expect(presetBaseClash("github-flow", "main")).toBeNull();
  });

  it("feature と trunk-release は同じモード（長く続くブランチの名前だけが違う）", () => {
    expect(BRANCHING_PRESET_MODES.feature).toEqual({
      mode: "long-lived",
      base: "main",
      branches: ["feature/*"],
    });
    expect(BRANCHING_PRESET_MODES["trunk-release"]).toEqual({
      mode: "long-lived",
      base: "main",
      branches: ["release/*"],
    });
  });

  it("作る値は 5 つの値だけで、モードの名前も使い方も書かない", () => {
    for (const mode of MODES) {
      const values = branchingValuesOf(mode);
      const extra = (object: object, keys: string[]) =>
        Object.keys(object).filter((key) => !keys.includes(key));
      expect(extra(values, ["git", "merge"])).toEqual([]);
      expect(
        extra(values.git, ["base_branch", "label_bases", "label_prefixes", "promotions"]),
      ).toEqual([]);
      expect(extra(values.merge ?? {}, ["base_methods"])).toEqual([]);
    }
  });

  it("空の一覧を書かない（既定と同じ値をファイルに足さない）", () => {
    for (const mode of MODES) {
      const { git, merge } = branchingValuesOf(mode);
      for (const list of [git.label_bases, git.label_prefixes, git.promotions, merge?.base_methods])
        if (list !== undefined) expect(list.length, mode.mode).toBeGreaterThan(0);
      if (merge !== undefined) expect(merge.base_methods).toBeDefined();
    }
  });

  it("config が読む形にそろえて比べる（前後の空白・ラベルの大文字・一覧の並びは同じとみなす）", () => {
    expect(
      readBranchingMode({
        git: {
          base_branch: "develop",
          label_bases: [" Hotfix = main "],
          label_prefixes: ["HOTFIX=hotfix"],
          promotions: ["develop = main"],
        },
      }),
    ).toEqual(BRANCHING_PRESET_MODES["git-flow"]);
    expect(
      readBranchingMode({
        git: { base_branch: "main", promotions: ["staging=production", "main=staging"] },
        merge: { base_methods: ["production=merge", "staging=merge"] },
      }),
    ).toEqual(BRANCHING_PRESET_MODES.env);
  });

  it("一覧が空の long-lived と env は、型と branchingValuesOf が受け付けない", () => {
    // @ts-expect-error 長く続くブランチの一覧は 1 つ以上
    const longLived: BranchingMode = { mode: "long-lived", base: "main", branches: [] };
    // @ts-expect-error 環境のブランチの一覧は 1 つ以上
    const env: BranchingMode = { mode: "env", base: "main", envs: [] };
    for (const mode of [longLived, env])
      expect(() => branchingValuesOf(mode), mode.mode).toThrow(/at least one branch/);
  });

  it("空の一覧の値は github-flow と読み、一覧が空の long-lived や env とは読まない", () => {
    expect(
      readBranchingMode({
        git: { base_branch: "main", label_bases: [], label_prefixes: [], promotions: [] },
        merge: { base_methods: [] },
      }),
    ).toEqual({ mode: "github-flow", base: "main" });
  });

  it.each<[string, BranchingValues]>([
    [
      "長く続くブランチに squash でない方法がある",
      { git: { base_branch: "main" }, merge: { base_methods: ["feature/*=squash", "main=merge"] } },
    ],
    [
      "長く続くブランチの決まりに、統合の流れを足した",
      {
        git: { base_branch: "main", promotions: ["feature/x=main"] },
        merge: { base_methods: ["feature/*=squash"] },
      },
    ],
    [
      "git-flow から統合の流れを外した",
      {
        git: {
          base_branch: "develop",
          label_bases: ["hotfix=main"],
          label_prefixes: ["hotfix=hotfix"],
        },
      },
    ],
    [
      "git-flow の base と接頭辞のラベルが違う",
      {
        git: {
          base_branch: "develop",
          label_bases: ["hotfix=main"],
          label_prefixes: ["urgent=hotfix"],
          promotions: ["develop=main"],
        },
      },
    ],
    [
      "git-flow の統合の先が hotfix の base と違う",
      {
        git: {
          base_branch: "develop",
          label_bases: ["hotfix=main"],
          label_prefixes: ["hotfix=hotfix"],
          promotions: ["develop=release"],
        },
      },
    ],
    [
      "git-flow にラベルの決まりを足した",
      {
        git: {
          base_branch: "develop",
          label_bases: ["hotfix=main", "lts=release/1.x"],
          label_prefixes: ["hotfix=hotfix"],
          promotions: ["develop=main"],
        },
      },
    ],
    [
      "git-flow にマージの方法を足した",
      {
        git: {
          base_branch: "develop",
          label_bases: ["hotfix=main"],
          label_prefixes: ["hotfix=hotfix"],
          promotions: ["develop=main"],
        },
        merge: { base_methods: ["main=merge"] },
      },
    ],
    [
      "env の環境のブランチに merge がない",
      { git: { base_branch: "main", promotions: ["main=staging", "staging=production"] } },
    ],
    [
      "env の merge が環境の 1 つにしかない",
      {
        git: { base_branch: "main", promotions: ["main=staging", "staging=production"] },
        merge: { base_methods: ["production=merge"] },
      },
    ],
    [
      "env の base を変えて、統合の流れが base から始まらない（dg init --branching env --base-branch trunk の値）",
      {
        git: { base_branch: "trunk", promotions: ["main=staging", "staging=production"] },
        merge: { base_methods: ["staging=merge", "production=merge"] },
      },
    ],
    [
      "統合の流れが枝分かれしている",
      {
        git: { base_branch: "main", promotions: ["main=staging", "main=qa"] },
        merge: { base_methods: ["staging=merge", "qa=merge"] },
      },
    ],
    [
      "統合の流れが輪になっている",
      {
        git: { base_branch: "main", promotions: ["main=staging", "staging=main"] },
        merge: { base_methods: ["staging=merge", "main=merge"] },
      },
    ],
    [
      "ラベルの決まりだけがある",
      { git: { base_branch: "main", label_bases: ["hotfix=release/1.x"] } },
    ],
    [
      "形に合わない項目がある",
      { git: { base_branch: "main" }, merge: { base_methods: ["feature/*"] } },
    ],
  ])("どのモードでも作れない値はカスタム：%s", (_name, values) => {
    expect(readBranchingMode(values)).toEqual({ mode: "custom" });
  });
});

describe("ブランチ戦略のプリセット", () => {
  // dg init --branching が受ける名前と書く値は、モードから作るようにしても変えない（キーの並びも config のファイルに出る）
  it("受ける 5 つの名前と、それぞれが書く値", () => {
    expect([...BRANCHING_PRESETS]).toEqual([
      "github-flow",
      "feature",
      "git-flow",
      "env",
      "trunk-release",
    ]);
    const written = {
      "github-flow": { git: { base_branch: "main" } },
      feature: {
        git: { base_branch: "main" },
        merge: { base_methods: ["feature/*=squash"] },
      },
      "git-flow": {
        git: {
          base_branch: "develop",
          label_bases: ["hotfix=main"],
          label_prefixes: ["hotfix=hotfix"],
          promotions: ["develop=main"],
        },
      },
      env: {
        git: { base_branch: "main", promotions: ["main=staging", "staging=production"] },
        merge: { base_methods: ["staging=merge", "production=merge"] },
      },
      "trunk-release": {
        git: { base_branch: "main" },
        merge: { base_methods: ["release/*=squash"] },
      },
    };
    expect(BRANCHING_VALUES).toEqual(written);
    expect(JSON.stringify(BRANCHING_VALUES)).toBe(JSON.stringify(written));
  });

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
});
