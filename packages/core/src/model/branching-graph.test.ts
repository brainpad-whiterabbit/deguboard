// ブランチ戦略のグラフのデータと読み取ったモードを決める判定（branching-graph.ts）。git もファイルも読まない。
// コマンドを通す経路の代表は commands/branching.test.ts

import { describe, expect, it } from "vitest";
import {
  branchingGraphOf,
  branchingViewOf,
  type BranchingFacts,
  type BranchingLane,
} from "./branching-graph.js";
import {
  BRANCHING_PRESET_MODES,
  BRANCHING_PRESETS,
  BRANCHING_VALUES,
  type BranchingReadValues,
} from "./branching.js";
import { configSchema } from "./config.js";

const facts = (
  values: BranchingReadValues,
  over: Partial<BranchingFacts> = {},
): BranchingFacts => ({
  values,
  mergeMethod: "squash",
  reviewMode: "pr",
  epics: [],
  iterations: [],
  ...over,
});

const graph = (values: BranchingReadValues, over: Partial<BranchingFacts> = {}) =>
  branchingGraphOf(facts(values, over));

const long = (name: string, over: Partial<BranchingLane> = {}): BranchingLane => ({
  name,
  kind: "branch",
  base: null,
  default: false,
  epics: [],
  iterations: [],
  example: null,
  ...over,
});

const work = (base: string, over: Partial<BranchingLane> = {}): BranchingLane => ({
  name: "<id>-<value>",
  kind: "work",
  base,
  default: false,
  epics: [],
  iterations: [],
  example: null,
  ...over,
});

const workFork = (base: string) =>
  ({ from: base, to: "<id>-<value>", kind: "work", created: null }) as const;
const workMerge = (base: string, method = "squash") => ({
  from: "<id>-<value>",
  to: base,
  kind: "work",
  method,
});
const promote = (from: string, to: string, method = "merge") => ({
  from,
  to,
  kind: "promote",
  method,
});

describe("プリセットの値のグラフ", () => {
  it("github-flow：既定の base と、そこから切ってそこへ squash する作業ブランチ", () => {
    expect(graph(BRANCHING_VALUES["github-flow"])).toEqual({
      lanes: [long("main", { default: true }), work("main")],
      forks: [workFork("main")],
      merges: [workMerge("main")],
    });
  });

  it.each(BRANCHING_PRESETS)(
    "プリセット %s：config が読んだ値でも同じグラフで、モードはプリセットのもの",
    (preset) => {
      const parsed = configSchema.parse(BRANCHING_VALUES[preset]);
      const view = branchingViewOf(facts(parsed));
      expect(view.mode).toEqual(BRANCHING_PRESET_MODES[preset]);
      expect(view.graph).toEqual(graph(BRANCHING_VALUES[preset]));
    },
  );
});

describe("読み取ったモード", () => {
  it("Epic・Iteration の base と merge.method・review.mode は、モードの読み取りを変えない", () => {
    const view = branchingViewOf(
      facts(BRANCHING_VALUES["github-flow"], {
        mergeMethod: "rebase",
        reviewMode: "local",
        epics: [{ id: "e1", base: "feature/x" }],
        iterations: [{ id: "s1", base: "release/1.x" }],
      }),
    );
    expect(view.mode).toEqual(BRANCHING_PRESET_MODES["github-flow"]);
  });
});

describe("Epic・Iteration の base", () => {
  it("まだ作っていない Epic の base：既定の base からの分かれ目（created は false）と作業ブランチを持ち、統合の合流はない", () => {
    const g = graph(BRANCHING_VALUES["github-flow"], { epics: [{ id: "e3", base: "feature/x" }] });
    expect(g).toEqual({
      lanes: [
        long("main", { default: true }),
        long("feature/x", { epics: ["e3"] }),
        work("main"),
        work("feature/x"),
      ],
      forks: [
        { from: "main", to: "feature/x", kind: "base", created: false },
        workFork("main"),
        workFork("feature/x"),
      ],
      merges: [workMerge("main"), workMerge("feature/x")],
    });
  });

  it("dg が作った Epic の base は、既定の base へ統合する（方法はマージコミット）", () => {
    const g = graph(BRANCHING_VALUES["github-flow"], {
      epics: [{ id: "e3", base: "feature/x", baseCreated: "feature/x" }],
    });
    expect(g.forks[0]).toEqual({ from: "main", to: "feature/x", kind: "base", created: true });
    expect(g.merges).toEqual([
      workMerge("main"),
      workMerge("feature/x"),
      promote("feature/x", "main"),
    ]);
  });

  it("base_created が前の base を指す Epic（base を変えた後）は、作ったと数えない", () => {
    const g = graph(BRANCHING_VALUES["github-flow"], {
      epics: [{ id: "e3", base: "feature/y", baseCreated: "feature/x" }],
    });
    expect(g.forks[0]).toEqual({ from: "main", to: "feature/y", kind: "base", created: false });
    expect(g.merges.filter((m) => m.kind === "promote")).toEqual([]);
  });

  it("Iteration の base は分かれ目と作業ブランチを持ち、dg が作ったものは Epic と同じに既定の base へ統合する。人が用意したものに統合の合流はない", () => {
    const g = graph(BRANCHING_VALUES["github-flow"], {
      iterations: [{ id: "s4", base: "feature/s4", baseCreated: "feature/s4" }],
    });
    expect(g.lanes).toEqual([
      long("main", { default: true }),
      long("feature/s4", { iterations: ["s4"] }),
      work("main"),
      work("feature/s4"),
    ]);
    expect(g.forks[0]).toEqual({ from: "main", to: "feature/s4", kind: "base", created: true });
    expect(g.merges).toEqual([
      workMerge("main"),
      workMerge("feature/s4"),
      promote("feature/s4", "main"),
    ]);
    const byPerson = graph(BRANCHING_VALUES["github-flow"], {
      iterations: [{ id: "s4", base: "release/1.x" }],
    });
    expect(byPerson.merges).toEqual([workMerge("main"), workMerge("release/1.x")]);
  });

  it("同じ base の Epic と Iteration は 1 本のレーンにまとめ、分かれ目も 1 つ（どれかが作っていれば created）", () => {
    const g = graph(BRANCHING_VALUES["github-flow"], {
      epics: [
        { id: "e1", base: "next" },
        { id: "e2", base: "next", baseCreated: "next" },
      ],
      iterations: [{ id: "s1", base: "next" }],
    });
    expect(g.lanes).toEqual([
      long("main", { default: true }),
      long("next", { epics: ["e1", "e2"], iterations: ["s1"] }),
      work("main"),
      work("next"),
    ]);
    expect(g.forks.filter((f) => f.kind === "base")).toEqual([
      { from: "main", to: "next", kind: "base", created: true },
    ]);
    expect(g.merges.filter((m) => m.kind === "promote")).toEqual([promote("next", "main")]);
  });

  it("base が既定の base と同じ Epic と、base のない Epic・Iteration は、レーンも分かれ目も合流も足さない", () => {
    const g = graph(BRANCHING_VALUES["github-flow"], {
      epics: [{ id: "e1", base: "main", baseCreated: "main" }, { id: "e2" }],
      iterations: [{ id: "s1" }],
    });
    expect(g).toEqual({
      lanes: [long("main", { default: true, epics: ["e1"] }), work("main")],
      forks: [workFork("main")],
      merges: [workMerge("main")],
    });
  });
});

describe("feature モードのグラフ", () => {
  const feature = (unit: "epic" | "iteration"): BranchingReadValues => ({
    git: { base_branch: "main", branching: { mode: "feature", unit } },
  });

  it("読み取ったモードは feature で、base と unit を中の値に持つ。入れ始めの値はどのモードの分も今の値で返す", () => {
    const view = branchingViewOf(facts(feature("iteration")));
    expect(view.mode).toEqual({ mode: "feature", base: "main", unit: "iteration" });
    expect(view.keys).toEqual(["git.base_branch", "git.branching.mode", "git.branching.unit"]);
    expect(view.starts).toEqual({
      "github-flow": { mode: "github-flow", base: "main" },
      feature: { mode: "feature", base: "main", unit: "iteration" },
    });
  });

  // 名前は最初の claim が付けるので、まだ決まっていない。実在のブランチ名でなく、形（e3-<value>）で並べる
  it("単位が epic：base のない開いている Epic は、名前の形（e3-<value>）を base として並べ、Iteration は並べない", () => {
    const g = graph(feature("epic"), { epics: [{ id: "e3" }], iterations: [{ id: "s5" }] });
    expect(g).toEqual({
      lanes: [
        long("main", { default: true }),
        long("e3-<value>", { epics: ["e3"] }),
        work("main"),
        work("e3-<value>"),
      ],
      forks: [
        { from: "main", to: "e3-<value>", kind: "base", created: false },
        workFork("main"),
        workFork("e3-<value>"),
      ],
      // まだ作っていなくても、最初の claim が作って記録するので、統合の合流を持つ
      merges: [workMerge("main"), workMerge("e3-<value>"), promote("e3-<value>", "main")],
    });
  });

  it("base を外した Epic に dg が作った記録が残っていれば、次の claim が戻るその記録のブランチを base として並べる（形では表さない）", () => {
    const g = graph(feature("epic"), { epics: [{ id: "e3", baseCreated: "e3-login" }] });
    expect(g.lanes.map((lane) => lane.name)).toEqual([
      "main",
      "e3-login",
      "<id>-<value>",
      "<id>-<value>",
    ]);
    expect(g.forks[0]).toEqual({ from: "main", to: "e3-login", kind: "base", created: true });
  });

  it("単位が iteration：base のない Iteration は、名前の形（s5-<value>）を base として並べ、Epic は並べない", () => {
    const g = graph(feature("iteration"), { epics: [{ id: "e3" }], iterations: [{ id: "s5" }] });
    expect(g.lanes).toEqual([
      long("main", { default: true }),
      long("s5-<value>", { iterations: ["s5"] }),
      work("main"),
      work("s5-<value>"),
    ]);
    expect(g.forks[0]).toEqual({ from: "main", to: "s5-<value>", kind: "base", created: false });
  });

  it("base のない Epic がいくつあっても、名前の形は ID ごとに別のレーンになる", () => {
    const g = graph(feature("epic"), { epics: [{ id: "e3" }, { id: "e4" }] });
    expect(g.lanes.filter((l) => l.kind === "branch").map((l) => [l.name, l.epics])).toEqual([
      ["main", []],
      ["e3-<value>", ["e3"]],
      ["e4-<value>", ["e4"]],
    ]);
  });

  it("人が書いた base はそのまま並べ、claim が名前を付けて作った feature ブランチ（e2-login）は、その名前で並べて既定の base へ統合する", () => {
    const g = graph(feature("epic"), {
      epics: [
        { id: "e1", base: "release/2" },
        { id: "e2", base: "e2-login", baseCreated: "e2-login" },
      ],
    });
    expect(g.lanes.filter((l) => l.kind === "branch").map((l) => l.name)).toEqual([
      "main",
      "release/2",
      "e2-login",
    ]);
    expect(g.merges.filter((m) => m.kind === "promote")).toEqual([promote("e2-login", "main")]);
  });

  it.each([
    ["epic", { iterations: [{ id: "s5" }] }],
    ["iteration", { epics: [{ id: "e3" }] }],
  ] as const)(
    "単位が %s：単位のまとまりが開いていなければ、例のレーンと、そこから既定の base への統合の合流を足す。単位でないほうは例の代わりにならない",
    (unit, over) => {
      const form = "<ID>-<value>";
      const expected = {
        lanes: [
          long("main", { default: true }),
          long(form, { example: unit }),
          work("main"),
          work(form),
        ],
        forks: [
          { from: "main", to: form, kind: "base", created: false },
          workFork("main"),
          workFork(form),
        ],
        merges: [workMerge("main"), workMerge(form), promote(form, "main")],
      };
      expect(graph(feature(unit))).toEqual(expected);
      expect(graph(feature(unit), over)).toEqual(expected);
      // review.mode が local なら、例の統合も squash
      expect(graph(feature(unit), { reviewMode: "local" }).merges.at(-1)).toEqual(
        promote(form, "main", "squash"),
      );
    },
  );

  it("例のレーンは、dg が作るブランチを持つ単位のまとまりがあれば出さず、どれも人が書いた base（既定の base を含む）なら出す", () => {
    const examples = (epics: BranchingFacts["epics"]) =>
      graph(feature("epic"), { epics }).lanes.filter((l) => l.example !== null);
    expect(examples([{ id: "e3" }])).toEqual([]);
    expect(examples([{ id: "e3", base: "e3-login", baseCreated: "e3-login" }])).toEqual([]);
    expect(examples([{ id: "e3", baseCreated: "e3-login" }])).toEqual([]);
    expect(examples([{ id: "e1", base: "release/2" }, { id: "e3" }])).toEqual([]);
    expect(examples([{ id: "e1", base: "release/2" }])).toHaveLength(1);
    expect(examples([{ id: "e1", base: "main" }])).toHaveLength(1);
  });

  it("github-flow は unit を書いていても、base のない Epic・Iteration を並べない", () => {
    const values: BranchingReadValues = {
      git: { base_branch: "main", branching: { mode: "github-flow", unit: "iteration" } },
    };
    expect(graph(values, { epics: [{ id: "e3" }], iterations: [{ id: "s5" }] })).toEqual(
      graph(BRANCHING_VALUES["github-flow"]),
    );
  });
});

describe("合流の方法", () => {
  const values: BranchingReadValues = { git: { base_branch: "develop" } };
  const epics = [{ id: "e1", base: "feature/x", baseCreated: "feature/x" }];

  it("review.mode が pr：作業はどの base へも merge.method、統合は merge.method に関わらずマージコミット", () => {
    expect(graph(values, { mergeMethod: "rebase", epics }).merges).toEqual([
      workMerge("develop", "rebase"),
      workMerge("feature/x", "rebase"),
      promote("feature/x", "develop", "merge"),
    ]);
  });

  it("review.mode が local：merge.method を見ず、統合も含めて squash", () => {
    expect(graph(values, { mergeMethod: "rebase", reviewMode: "local", epics }).merges).toEqual([
      workMerge("develop", "squash"),
      workMerge("feature/x", "squash"),
      promote("feature/x", "develop", "squash"),
    ]);
  });
});
