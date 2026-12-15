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
  labels: [],
  epics: [],
  iterations: [],
  ...over,
});

const work = (base: string, over: Partial<BranchingLane> = {}): BranchingLane => ({
  name: "<id>-<value>",
  kind: "work",
  base,
  default: false,
  labels: [],
  epics: [],
  iterations: [],
  ...over,
});

const workFork = (base: string, name = "<id>-<value>") =>
  ({ from: base, to: name, kind: "work", created: null }) as const;
const workMerge = (base: string, method = "squash", name = "<id>-<value>", refused = false) => ({
  from: name,
  to: base,
  kind: "work",
  method,
  refused,
});
const promote = (from: string, to: string, method = "merge", refused = false) => ({
  from,
  to,
  kind: "promote",
  method,
  refused,
});

// モードでは作れないが、config の決まりで書ける値（グラフは値から作るので、どの決まりも描く）
/** 長く続くブランチ feature/* へ squash で入れる */
const FEATURE: BranchingValues = {
  git: { base_branch: "main" },
  merge: { base_methods: ["feature/*=squash"] },
};
/** develop に集めて main へ統合し、hotfix のラベルのチケットは main から hotfix/ で切る */
const GIT_FLOW: BranchingValues = {
  git: {
    base_branch: "develop",
    label_bases: ["hotfix=main"],
    label_prefixes: ["hotfix=hotfix"],
    promotions: ["develop=main"],
  },
};
/** main → staging → production と統合する */
const ENV: BranchingValues = {
  git: { base_branch: "main", promotions: ["main=staging", "staging=production"] },
  merge: { base_methods: ["staging=merge", "production=merge"] },
};
/** release/* へ squash で入れる */
const TRUNK_RELEASE: BranchingValues = {
  git: { base_branch: "main" },
  merge: { base_methods: ["release/*=squash"] },
};

describe("プリセットと決まりの値のグラフ", () => {
  it("github-flow：既定の base と、そこから切ってそこへ squash する作業ブランチ", () => {
    expect(graph(BRANCHING_VALUES["github-flow"])).toEqual({
      lanes: [long("main", { default: true }), work("main")],
      forks: [workFork("main")],
      merges: [workMerge("main")],
    });
  });

  it("長く続くブランチのパターン：パターンのレーンと、そこへ squash する作業ブランチ（統合の合流は Epic の base ができるまでない）", () => {
    expect(graph(FEATURE)).toEqual({
      lanes: [
        long("main", { default: true }),
        long("feature/*", { kind: "pattern" }),
        work("main"),
        work("feature/*"),
      ],
      forks: [workFork("main"), workFork("feature/*")],
      merges: [workMerge("main"), workMerge("feature/*")],
    });
  });

  it("develop に集める決まり：develop の作業、main から接頭辞付きで切る hotfix、develop から main への統合", () => {
    expect(graph(GIT_FLOW)).toEqual({
      lanes: [
        long("develop", { default: true }),
        long("main", { labels: ["hotfix"] }),
        work("develop"),
        work("main", { name: "hotfix/<id>-<value>", labels: ["hotfix"] }),
      ],
      forks: [workFork("develop"), workFork("main", "hotfix/<id>-<value>")],
      merges: [
        workMerge("develop"),
        workMerge("main", "squash", "hotfix/<id>-<value>"),
        promote("develop", "main"),
      ],
    });
  });

  it("環境のブランチへの統合：環境のブランチへは統合だけが向かい、作業ブランチのレーンを置かない", () => {
    expect(graph(ENV)).toEqual({
      lanes: [long("main", { default: true }), long("staging"), long("production"), work("main")],
      forks: [workFork("main")],
      merges: [workMerge("main"), promote("main", "staging"), promote("staging", "production")],
    });
  });

  it("release/* のパターンも feature/* と同じ形で、パターンだけが違う", () => {
    const g = graph(TRUNK_RELEASE);
    expect(g.lanes.map((l) => `${l.kind}:${l.base ?? ""}:${l.name}`)).toEqual([
      "branch::main",
      "pattern::release/*",
      "work:main:<id>-<value>",
      "work:release/*:<id>-<value>",
    ]);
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
      git: { base_branch: "main", label_bases: ["docs=pages"] },
    };
    const view = branchingViewOf(facts(values));
    expect(view.mode).toEqual({ mode: "custom" });
    expect(view.graph.lanes).toEqual([
      long("main", { default: true }),
      long("pages", { labels: ["docs"] }),
      work("main"),
      work("pages", { labels: ["docs"] }),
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

describe("ラベルの決まり", () => {
  it("同じ base へ導くラベルは、名前の形が同じなら 1 本の作業ブランチのレーンにまとめる", () => {
    const g = graph({
      git: { base_branch: "main", label_bases: ["hotfix=release/1.x", "security=release/1.x"] },
    });
    expect(g.lanes).toEqual([
      long("main", { default: true }),
      long("release/1.x", { labels: ["hotfix", "security"] }),
      work("main"),
      work("release/1.x", { labels: ["hotfix", "security"] }),
    ]);
    expect(g.forks).toEqual([workFork("main"), workFork("release/1.x")]);
  });

  it("同じ base でも接頭辞が違えば別のレーンで、name と base の組で見分ける", () => {
    const g = graph({
      git: {
        base_branch: "main",
        label_bases: ["hotfix=release/1.x", "security=release/1.x"],
        label_prefixes: ["hotfix=hotfix"],
      },
    });
    expect(g.lanes.filter((l) => l.kind === "work")).toEqual([
      work("main"),
      work("release/1.x", { name: "hotfix/<id>-<value>", labels: ["hotfix"] }),
      work("release/1.x", { labels: ["security"] }),
    ]);
    expect(g.merges).toEqual([
      workMerge("main"),
      workMerge("release/1.x", "squash", "hotfix/<id>-<value>"),
      workMerge("release/1.x"),
    ]);
  });

  it("base の決まりのないラベルの接頭辞は、既定の base の上に描く", () => {
    const g = graph({ git: { base_branch: "main", label_prefixes: ["feature=feat"] } });
    expect(g.lanes).toEqual([
      long("main", { default: true }),
      work("main"),
      work("main", { name: "feat/<id>-<value>", labels: ["feature"] }),
    ]);
    expect(g.forks).toEqual([workFork("main"), workFork("main", "feat/<id>-<value>")]);
  });

  it("既定の base へ導くラベルの決まり（接頭辞なし）は、既定の作業ブランチのレーンにラベルを足すだけ", () => {
    const g = graph({ git: { base_branch: "main", label_bases: ["docs=main"] } });
    expect(g.lanes).toEqual([
      long("main", { default: true, labels: ["docs"] }),
      work("main", { labels: ["docs"] }),
    ]);
  });

  it("ラベルは config が読む形（小文字）で比べ、base と接頭辞の決まりを結ぶ", () => {
    const g = graph({
      git: { base_branch: "main", label_bases: ["Hotfix=rel"], label_prefixes: ["HOTFIX=hf"] },
    });
    expect(g.lanes.filter((l) => l.kind === "work")).toEqual([
      work("main"),
      work("rel", { name: "hf/<id>-<value>", labels: ["hotfix"] }),
    ]);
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
    const g = graph(FEATURE, {
      epics: [{ id: "e3", base: "feature/x", baseCreated: "feature/x" }],
    });
    expect(g.forks[0]).toEqual({ from: "main", to: "feature/x", kind: "base", created: true });
    expect(g.merges).toEqual([
      workMerge("main"),
      workMerge("feature/x"),
      workMerge("feature/*"),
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

  it("パターンに当たる Epic の base も、パターンのレーンとは別のレーンに置く", () => {
    const g = graph(FEATURE, { epics: [{ id: "e3", base: "feature/x" }] });
    expect(g.lanes.map((l) => `${l.kind}:${l.base ?? ""}:${l.name}`)).toEqual([
      "branch::main",
      "pattern::feature/*",
      "branch::feature/x",
      "work:main:<id>-<value>",
      "work:feature/x:<id>-<value>",
      "work:feature/*:<id>-<value>",
    ]);
  });
});

describe("合流の方法", () => {
  it("review.mode が pr：作業は決まりに最初に当たった方法、なければ merge.method。統合は決まりに関わらずマージコミット", () => {
    const g = graph(
      {
        git: { base_branch: "main", promotions: ["main=staging"] },
        merge: { base_methods: ["feature/x=rebase", "feature/*=merge", "staging=squash"] },
      },
      {
        mergeMethod: "rebase",
        epics: [
          { id: "e1", base: "feature/x" },
          { id: "e2", base: "feature/y" },
          { id: "e3", base: "other" },
        ],
      },
    );
    expect(g.merges).toEqual([
      workMerge("main", "rebase"),
      workMerge("feature/x", "rebase"),
      workMerge("feature/y", "merge"),
      workMerge("other", "rebase"),
      workMerge("feature/*", "merge"),
      promote("main", "staging", "merge"),
    ]);
  });

  it("review.mode が local：merge.method を見ずに squash で、決まりが squash 以外を言う base は refused", () => {
    const g = graph(
      { git: { base_branch: "main" }, merge: { base_methods: ["feature/*=merge", "lts=squash"] } },
      { mergeMethod: "rebase", reviewMode: "local" },
    );
    expect(g.merges).toEqual([
      workMerge("main", "squash"),
      workMerge("feature/*", "merge", "<id>-<value>", true),
      workMerge("lts", "squash"),
    ]);
  });

  it("review.mode が local の統合：to に決まりがなければ squash、env のように merge と書いてあれば refused", () => {
    expect(
      graph(GIT_FLOW, { reviewMode: "local" }).merges.filter((m) => m.kind === "promote"),
    ).toEqual([promote("develop", "main", "squash")]);
    expect(graph(ENV, { reviewMode: "local" }).merges.filter((m) => m.kind === "promote")).toEqual([
      promote("main", "staging", "merge", true),
      promote("staging", "production", "merge", true),
    ]);
  });

  it("マージの方法の決まりが名指しするブランチは、統合の流れの to でなければ作業ブランチのレーンを持つ", () => {
    const g = graph({
      git: { base_branch: "main", promotions: ["main=staging"] },
      merge: { base_methods: ["staging=merge", "lts=rebase", "main=merge"] },
    });
    expect(g.lanes).toEqual([
      long("main", { default: true }),
      long("staging"),
      long("lts"),
      work("main"),
      work("lts"),
    ]);
    expect(g.merges).toEqual([
      workMerge("main", "merge"),
      workMerge("lts", "rebase"),
      promote("main", "staging"),
    ]);
  });

  it("統合の流れの to でも、ラベルの決まりか Epic が base にしていれば作業ブランチのレーンを持つ", () => {
    const g = graph(
      { git: { base_branch: "main", promotions: ["main=staging"] } },
      { epics: [{ id: "e1", base: "staging" }] },
    );
    expect(g.lanes.filter((l) => l.kind === "work")).toEqual([work("main"), work("staging")]);
  });
});

describe("形に合わない決まり", () => {
  it("読み飛ばして、残りの決まりでグラフを作る", () => {
    const g = graph({
      git: {
        base_branch: "main",
        label_bases: ["no-equal", "hotfix=rel"],
        label_prefixes: ["hotfix=Has/Slash"],
        promotions: ["main=main", "main=staging"],
      },
      merge: { base_methods: ["rel=fast", "rel=rebase"] },
    });
    expect(g).toEqual({
      lanes: [
        long("main", { default: true }),
        long("rel", { labels: ["hotfix"] }),
        long("staging"),
        work("main"),
        work("rel", { labels: ["hotfix"] }),
      ],
      forks: [workFork("main"), workFork("rel")],
      merges: [workMerge("main"), workMerge("rel", "rebase"), promote("main", "staging")],
    });
  });
});
