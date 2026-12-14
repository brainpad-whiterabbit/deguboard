// config.branching がカンバンから事実を集める経路の代表（今の config の値と、終わっていない Epic・Iteration の base）。
// 結果の組み合わせは、git もファイルも読まない model/branching-graph.test.ts が網羅する

import { afterEach, describe, expect, it } from "vitest";
import {
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { git } from "../../test/helpers/git-fixture.js";
import { configBranching } from "./branching.js";
import { runCommand } from "./define.js";
import { epicClose, epicCreate, epicUpdate } from "./epic.js";
import { iterationClose, iterationCreate, iterationUpdate } from "./iteration.js";
import { configSet } from "./setup.js";

afterEach(runCleanups);

describe("config.branching", () => {
  it("新しいボードは github-flow で、既定の base と作業ブランチだけのグラフを返す", async () => {
    const ctx = await reopenInitialized(await initializedLocalFixture());
    const result = await runCommand(configBranching, ctx, {});
    expect(result.data).toEqual({
      mode: { mode: "github-flow", base: "main" },
      graph: {
        lanes: [
          {
            name: "main",
            kind: "branch",
            base: null,
            default: true,
            labels: [],
            epics: [],
            iterations: [],
          },
          {
            name: "<id>-<value>",
            kind: "work",
            base: "main",
            default: false,
            labels: [],
            epics: [],
            iterations: [],
          },
        ],
        forks: [{ from: "main", to: "<id>-<value>", kind: "work", created: null }],
        merges: [
          { from: "<id>-<value>", to: "main", kind: "work", method: "squash", refused: false },
        ],
      },
      // 設定画面がブランチ戦略の節に集める項目（web は core の定数を取り込めないので、結果から受け取る）
      keys: [
        "git.base_branch",
        "git.label_bases",
        "git.label_prefixes",
        "git.promotions",
        "merge.base_methods",
      ],
    });
  });

  it("同じ文脈で書いた今の config の値と、開いている Epic・閉じていない Iteration の base を読み、何も書かない", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    for (const [key, value] of [
      ["git.base_branch", "develop"],
      ["git.label_bases", "hotfix=main"],
      ["git.label_prefixes", "hotfix=hotfix"],
      ["git.promotions", "develop=main"],
      ["review.mode", "local"],
    ] as const)
      await runCommand(configSet, ctx, { key, value });
    // e1 は開いている、e2 は閉じた。s1 は閉じていない、s2 は閉じた
    for (const base of ["feature/x", "feature/old"]) {
      const epic = await runCommand(epicCreate, ctx, { title: base });
      await runCommand(epicUpdate, ctx, { epic: epic.data.id, base });
    }
    await runCommand(epicClose, ctx, { epic: "e2" });
    for (const base of ["release/1.x", "release/0.x"]) {
      const iteration = await runCommand(iterationCreate, ctx, { name: base });
      await runCommand(iterationUpdate, ctx, { iteration: iteration.data.id, base });
    }
    await runCommand(iterationClose, ctx, { iteration: "s2" });

    const head = async () => (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout;
    const before = await head();
    const result = await runCommand(configBranching, ctx, {});

    expect(result.data.mode).toEqual({
      mode: "git-flow",
      develop: "develop",
      main: "main",
      hotfixLabel: "hotfix",
      hotfixPrefix: "hotfix",
    });
    expect(
      result.data.graph.lanes
        .filter((l) => l.kind !== "work")
        .map((l) => [l.name, l.epics, l.iterations]),
    ).toEqual([
      ["develop", [], []],
      ["main", [], []],
      ["feature/x", ["e1"], []],
      ["release/1.x", [], ["s1"]],
    ]);
    // review.mode が local なので、develop から main への統合も dg merge の squash
    expect(result.data.graph.merges.filter((m) => m.kind === "promote")).toEqual([
      { from: "develop", to: "main", kind: "promote", method: "squash", refused: false },
    ]);
    expect(result.write).toBeUndefined();
    expect(await head()).toBe(before);
  });
});
