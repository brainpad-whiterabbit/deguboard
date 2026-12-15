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
  type BranchingValues,
} from "./branching.js";
import { configSchema } from "./config.js";

const facts = (values: BranchingValues, over: Partial<BranchingFacts> = {}): BranchingFacts => ({
  values,
  mergeMethod: "squash",
  reviewMode: "pr",
  epics: [],
  iterations: [],
  ...over,
});

const graph = (values: BranchingValues, over: Partial<BranchingFacts> = {}) =>
  branchingGraphOf(facts(values, over));

const long = (name: string, over: Partial<BranchingLane> = {}): BranchingLane => ({
  name,
  kind: "branch",
  base: null,
  default: false,
  epics: [],
  iterations: [],
  ...over,
});

const work = (base: string, over: Partial<BranchingLane> = {}): BranchingLane => ({
  name: "<id>-<value>",
  kind: "work",
  base,
  default: false,
  epics: [],
  iterations: [],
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

// モードでは作れないが、config の決まりで書ける値（グラフは値から作るので、どの決まりも描く）
/** develop に集めて main へ統合する */
const GIT_FLOW: BranchingValues = {
  git: { base_branch: "develop", promotions: ["develop=main"] },
};
/** main → staging → production と統合する */
const ENV: BranchingValues = {
  git: { base_branch: "main", promotions: ["main=staging", "staging=production"] },
};

describe("プリセットと決まりの値のグラフ", () => {
  it("github-flow：既定の base と、そこから切ってそこへ squash する作業ブランチ", () => {
    expect(graph(BRANCHING_VALUES["github-flow"])).toEqual({
      lanes: [long("main", { default: true }), work("main")],
      forks: [workFork("main")],
      merges: [workMerge("main")],
    });
  });

  it("develop に集める決まり：develop の作業と、develop から main への統合", () => {
    expect(graph(GIT_FLOW)).toEqual({
      lanes: [long("develop", { default: true }), long("main"), work("develop")],
      forks: [workFork("develop")],
      merges: [workMerge("develop"), promote("develop", "main")],
    });
  });

  it("環境のブランチへの統合：環境のブランチへは統合だけが向かい、作業ブランチのレーンを置かない", () => {
    expect(graph(ENV)).toEqual({
      lanes: [long("main", { default: true }), long("staging"), long("production"), work("main")],
      forks: [workFork("main")],
      merges: [workMerge("main"), promote("main", "staging"), promote("staging", "production")],
    });
  });

  it.each(BRANCHING_PRESETS)(
    "プリセット %s：config が読んだ値（空の一覧が入る）でも同じグラフで、モードはプリセットのもの",
    (preset) => {
      const parsed = configSchema.parse(BRANCHING_VALUES[preset]);
      const view = branchingViewOf(facts(parsed));
      expect(view.mode).toEqual(BRANCHING_PRESET_MODES[preset]);
      expect(view.graph).toEqual(graph(BRANCHING_VALUES[preset]));
    },
  );
});

describe("読み取ったモード", () => {
  it("どのモードでも作れない値はカスタムで、グラフは値から同じに作る", () => {
    const values: BranchingValues = {
      git: { base_branch: "main", promotions: ["main=pages"] },
    };
    const view = branchingViewOf(facts(values));
    expect(view.mode).toEqual({ mode: "custom" });
    expect(view.graph.lanes).toEqual([
      long("main", { default: true }),
      long("pages"),
      work("main"),
    ]);
  });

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

  it("dg が作った Epic の base に統合の流れの宣言があれば、宣言の to へ 1 つだけ統合する", () => {
    const g = graph(
      { git: { base_branch: "main", promotions: ["feature/x=develop"] } },
      { epics: [{ id: "e3", base: "feature/x", baseCreated: "feature/x" }] },
    );
    expect(g.merges.filter((m) => m.kind === "promote")).toEqual([promote("feature/x", "develop")]);
  });

  it("base_created が前の base を指す Epic（base を変えた後）は、作ったと数えない", () => {
    const g = graph(BRANCHING_VALUES["github-flow"], {
      epics: [{ id: "e3", base: "feature/y", baseCreated: "feature/x" }],
    });
    expect(g.forks[0]).toEqual({ from: "main", to: "feature/y", kind: "base", created: false });
    expect(g.merges.filter((m) => m.kind === "promote")).toEqual([]);
  });

  it("Iteration の base は分かれ目と作業ブランチを持ち、dg が作っていても統合の合流は宣言がなければない", () => {
    const g = graph(BRANCHING_VALUES["github-flow"], {
      iterations: [{ id: "s4", base: "release/1.x", baseCreated: "release/1.x" }],
    });
    expect(g.lanes).toEqual([
      long("main", { default: true }),
      long("release/1.x", { iterations: ["s4"] }),
      work("main"),
      work("release/1.x"),
    ]);
    expect(g.forks[0]).toEqual({ from: "main", to: "release/1.x", kind: "base", created: true });
    expect(g.merges).toEqual([workMerge("main"), workMerge("release/1.x")]);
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

describe("合流の方法", () => {
  const epics = [{ id: "e1", base: "feature/x", baseCreated: "feature/x" }];

  it("review.mode が pr：作業はどの base へも merge.method、統合は merge.method に関わらずマージコミット", () => {
    expect(graph(GIT_FLOW, { mergeMethod: "rebase", epics }).merges).toEqual([
      workMerge("develop", "rebase"),
      workMerge("feature/x", "rebase"),
      promote("develop", "main", "merge"),
      promote("feature/x", "develop", "merge"),
    ]);
  });

  it("review.mode が local：merge.method を見ず、統合も含めて squash", () => {
    expect(graph(GIT_FLOW, { mergeMethod: "rebase", reviewMode: "local", epics }).merges).toEqual([
      workMerge("develop", "squash"),
      workMerge("feature/x", "squash"),
      promote("develop", "main", "squash"),
      promote("feature/x", "develop", "squash"),
    ]);
  });

  it("統合の流れの to でも、Epic が base にしていれば作業ブランチのレーンを持つ", () => {
    const g = graph(
      { git: { base_branch: "main", promotions: ["main=staging"] } },
      { epics: [{ id: "e1", base: "staging" }] },
    );
    expect(g.lanes.filter((l) => l.kind === "work")).toEqual([work("main"), work("staging")]);
  });
});

describe("形に合わない決まり", () => {
  it("読み飛ばして、残りの決まりでグラフを作る", () => {
    const g = graph({ git: { base_branch: "main", promotions: ["main=main", "main=staging"] } });
    expect(g).toEqual({
      lanes: [long("main", { default: true }), long("staging"), work("main")],
      forks: [workFork("main")],
      merges: [workMerge("main"), promote("main", "staging")],
    });
  });
});
