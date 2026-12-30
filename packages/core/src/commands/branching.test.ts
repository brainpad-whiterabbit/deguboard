// config.branching がカンバンから事実を集める経路の代表（今の config の値と、終わっていない Epic・Iteration の base）。
// 結果の組み合わせは、git もファイルも読まない model/branching-graph.test.ts が網羅する

import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
} from "../../test/helpers/commands-context.js";
import { git } from "../../test/helpers/git-fixture.js";
import { configBranching, configBranchingSet } from "./branching.js";
import { openContext } from "./context.js";
import { runCommand } from "./define.js";
import { epicClose, epicCreate, epicUpdate } from "./epic.js";
import { iterationClose, iterationCreate, iterationUpdate } from "./iteration.js";
import { configSet } from "./config.js";
import { commit } from "./setup.js";
import { ticketCreate, ticketMove, ticketShow } from "./ticket.js";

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
            epics: [],
            iterations: [],
            example: null,
          },
          {
            name: "<id>-<value>",
            kind: "work",
            base: "main",
            default: false,
            epics: [],
            iterations: [],
            example: null,
          },
        ],
        forks: [{ from: "main", to: "<id>-<value>", kind: "work", created: null }],
        merges: [{ from: "<id>-<value>", to: "main", kind: "work", method: "squash" }],
      },
      // 設定画面がブランチ戦略の節に集める項目（web は core の定数を取り込めないので、結果から受け取る）
      keys: ["git.base_branch", "git.branching.mode", "git.branching.unit"],
      // モードを選んで書くときの、モードごとの入れ始めの中の値（今の config の値）
      starts: {
        "github-flow": { mode: "github-flow", base: "main" },
        feature: { mode: "feature", base: "main", unit: "epic" },
      },
      // 中の値の名前から config.branching.set の入力の名前（設定画面は名前を変換せずにこれで引く）
      inputs: { base: "base", unit: "unit" },
      // 決まった選択肢から選ぶ中の値の選択肢（設定画面はこれで選択欄を出す）
      choices: { unit: ["epic", "iteration"] },
    });
    // 返す入力の名前は、どれも config.branching.set が受け付ける
    const accepted = Object.keys(configBranchingSet.input.shape);
    for (const name of Object.values(result.data.inputs)) expect(accepted).toContain(name);
  });

  it("同じ文脈で書いた今の config の値と、開いている Epic・閉じていない Iteration の base を読み、何も書かない", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    for (const [key, value] of [
      ["git.base_branch", "develop"],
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

    expect(result.data.mode).toEqual({ mode: "github-flow", base: "develop" });
    expect(
      result.data.graph.lanes
        .filter((l) => l.kind !== "work")
        .map((l) => [l.name, l.epics, l.iterations]),
    ).toEqual([
      ["develop", [], []],
      ["feature/x", ["e1"], []],
      ["release/1.x", [], ["s1"]],
    ]);
    // どの base もまだ dg が作っていないので、統合の合流はない
    expect(result.data.graph.merges.filter((m) => m.kind === "promote")).toEqual([]);
    expect(result.write).toBeUndefined();
    expect(await head()).toBe(before);
  });

  it("feature モードの config は feature と読み、base のない開いている Epic を名前の形（e1-<value>）で並べる。github-flow に戻すと並べない", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(configBranchingSet, ctx, { mode: "feature" });
    await runCommand(epicCreate, ctx, { title: "開いている" });
    await runCommand(epicCreate, ctx, { title: "閉じた" });
    await runCommand(epicClose, ctx, { epic: "e2" });
    await runCommand(iterationCreate, ctx, { name: "S" });

    const result = await runCommand(configBranching, ctx, {});
    expect(result.data.mode).toEqual({ mode: "feature", base: "main", unit: "epic" });
    expect(
      result.data.graph.lanes
        .filter((l) => l.kind !== "work")
        .map((l) => [l.name, l.epics, l.iterations]),
    ).toEqual([
      ["main", [], []],
      ["e1-<value>", ["e1"], []],
    ]);

    await runCommand(configBranchingSet, ctx, { mode: "github-flow" });
    const back = (await runCommand(configBranching, ctx, {})).data;
    expect(back.mode).toEqual({ mode: "github-flow", base: "main" });
    expect(back.graph.lanes.filter((l) => l.kind !== "work").map((l) => l.name)).toEqual(["main"]);
  });
});

// config.branching.set がチームの config.yaml に書く経路の代表。書く値と前後・断る決定の組み合わせは、git もファイルも読まない
// branching-set-judge.test.ts（決定の連なり）と model/branching.test.ts（値の行き来）が網羅する
describe("config.branching.set", () => {
  const DEVELOP = { mode: "github-flow", base: "develop" } as const;

  /** 書き込みごとにコミットするカンバン（文脈は開いたときの commit.mode を使うので開き直す） */
  async function board() {
    const f = await initializedLocalFixture();
    const first = await reopenInitialized(f);
    await runCommand(configSet, first, { key: "commit.mode", value: "each" });
    await runCommand(commit, first, {});
    const ctx = await reopenInitialized(f);
    const head = async () => (await git(ctx.repo.dataDir, ["rev-parse", "HEAD"])).stdout.trim();
    const subject = async () =>
      (await git(ctx.repo.dataDir, ["log", "-1", "--format=%s"])).stdout.trim();
    const file = () => readFile(path.join(ctx.store.root, "config.yaml"), "utf8");
    return { f, ctx, head, subject, file };
  }

  it("--dry-run はブランチ戦略の値の前後を返すだけで書かず、書くと 1 つのコミットでそれらの値を置き換える", async () => {
    const { ctx, head, subject, file } = await board();
    const before = await head();
    const changes = [
      { key: "git.base_branch", before: "main", after: "develop", changed: true },
      { key: "git.branching.mode", before: "github-flow", after: "github-flow", changed: false },
      { key: "git.branching.unit", before: "epic", after: "epic", changed: false },
    ];

    const dry = await runCommand(configBranchingSet, ctx, {
      mode: "github-flow",
      base: "develop",
      dry_run: true,
    });
    expect(dry.data).toEqual({
      mode: DEVELOP,
      previous: { mode: "github-flow", base: "main" },
      changes,
      graph: {
        lanes: expect.arrayContaining([
          expect.objectContaining({ name: "develop", default: true }),
        ]),
        forks: [{ from: "develop", to: "<id>-<value>", kind: "work", created: null }],
        merges: [{ from: "<id>-<value>", to: "develop", kind: "work", method: "squash" }],
      },
      dry_run: true,
    });
    expect(dry.write).toBeUndefined();
    expect(await head()).toBe(before);
    expect(ctx.store.teamConfig.git.base_branch).toBe("main");

    const written = await runCommand(configBranchingSet, ctx, {
      mode: "github-flow",
      base: "develop",
    });
    expect(written.data).toEqual({ ...dry.data, dry_run: false });
    expect(written.write?.committed).toBe(true);
    expect((await git(ctx.repo.dataDir, ["rev-parse", "HEAD~1"])).stdout.trim()).toBe(before);
    expect(
      (await git(ctx.repo.dataDir, ["show", "--name-only", "--format=", "HEAD"])).stdout.trim(),
    ).toBe("config.yaml");
    // 書いた値から同じモードを読み取る。ほかの項目は残る
    expect((await runCommand(configBranching, ctx, {})).data.mode).toEqual(DEVELOP);
    const yaml = await file();
    expect(yaml).toContain("base_branch: develop");
    expect(yaml).toContain("mode: each");
    // 変わらないモードと単位は config に書き足さない
    expect(yaml).not.toContain("branching");
    expect(await subject()).toBe("Change config git.base_branch");
  });

  it("feature は mode と unit を 1 つのコミットで書き（--dry-run は書かない）、github-flow に戻しても unit は残る", async () => {
    const { ctx, head, subject, file } = await board();
    const before = await head();
    const input = { mode: "feature", unit: "iteration" } as const;
    const changes = [
      { key: "git.base_branch", before: "main", after: "main", changed: false },
      { key: "git.branching.mode", before: "github-flow", after: "feature", changed: true },
      { key: "git.branching.unit", before: "epic", after: "iteration", changed: true },
    ];
    const dry = await runCommand(configBranchingSet, ctx, { ...input, dry_run: true });
    expect(dry.data).toEqual({
      mode: { mode: "feature", base: "main", unit: "iteration" },
      previous: { mode: "github-flow", base: "main" },
      changes,
      graph: expect.anything(),
      dry_run: true,
    });
    expect(await head()).toBe(before);

    const written = await runCommand(configBranchingSet, ctx, input);
    expect(written.data).toEqual({ ...dry.data, dry_run: false });
    expect((await git(ctx.repo.dataDir, ["rev-parse", "HEAD~1"])).stdout.trim()).toBe(before);
    expect(await subject()).toBe("Change config git.branching.mode, git.branching.unit");
    expect(await file()).toMatch(/branching:\n\s+mode: feature\n\s+unit: iteration\n/);
    expect((await runCommand(configBranching, ctx, {})).data.mode).toEqual(dry.data.mode);

    await runCommand(configBranchingSet, ctx, { mode: "github-flow" });
    expect(await subject()).toBe("Change config git.branching.mode");
    expect(await file()).toMatch(/branching:\n\s+mode: github-flow\n\s+unit: iteration\n/);
  });

  it("--dry-run の graph は、書いた後の config.branching の graph と同じで、今の Epic・Iteration を読む。開いている Epic がなければ例を出す", async () => {
    const { ctx, head } = await board();
    const graphs = async (input: { mode: "feature"; unit: "epic" | "iteration"; base: string }) => {
      const before = await head();
      const dry = await runCommand(configBranchingSet, ctx, { ...input, dry_run: true });
      expect(dry.write).toBeUndefined();
      expect(await head()).toBe(before);
      await runCommand(configBranchingSet, ctx, input);
      expect((await runCommand(configBranching, ctx, {})).data.graph).toEqual(dry.data.graph);
      await runCommand(configBranchingSet, ctx, { mode: "github-flow", base: "main" });
      return dry.data.graph.merges.filter((m) => m.kind === "promote");
    };
    await runCommand(iterationCreate, ctx, { name: "S" });
    const promote = (from: string) => ({ from, to: "dev", kind: "promote", method: "merge" });
    const input = { mode: "feature", base: "dev" } as const;
    expect(await graphs({ ...input, unit: "epic" })).toEqual([promote("<ID>-<value>")]);
    expect(await graphs({ ...input, unit: "iteration" })).toEqual([promote("s1-<value>")]);
  });

  it("書いた後のチームの値から決め直し、同じ値をもう一度書いても何も書かない", async () => {
    const { ctx, head } = await board();
    await runCommand(configBranchingSet, ctx, { mode: "github-flow", base: "trunk" });
    expect(ctx.store.teamConfig.git.base_branch).toBe("trunk");

    const before = await head();
    const same = await runCommand(configBranchingSet, ctx, { mode: "github-flow" });
    expect(same.data.previous).toEqual({ mode: "github-flow", base: "trunk" });
    expect(same.data.changes.every((c) => !c.changed)).toBe(true);
    expect(same.write).toBeUndefined();
    expect(await head()).toBe(before);
  });

  // 断る決定の組み合わせは branching-set-judge.test.ts が網羅する
  it("断る決定は、--dry-run でも書くときも、何も書かずに VALIDATION_FAILED で断る", async () => {
    const { ctx, head } = await board();
    const before = await head();
    for (const dry_run of [true, false])
      await expect(
        runCommand(configBranchingSet, ctx, { mode: "github-flow", base: "  ", dry_run }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        message: "The values of the mode github-flow do not make valid settings",
      });
    expect(await head()).toBe(before);
    expect(ctx.store.teamConfig.git.base_branch).toBe("main");
  });

  it("書く権限は config.set と同じ（governance.config）で、承認者をコミットに残す。--dry-run は判定しない", async () => {
    const { f, ctx, subject } = await board();
    const opened = await openContext({ cwd: f.cloneA, actor: { kind: "agent", user: "claude" } });
    const agent = { ...ctx, actor: opened.actor };
    const input = { mode: "github-flow", base: "trunk" } as const;

    expect((await runCommand(configBranchingSet, agent, { ...input, dry_run: true })).data).toEqual(
      expect.objectContaining({ dry_run: true }),
    );
    await expect(runCommand(configBranchingSet, agent, input)).rejects.toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "The Workflow asks for a person's approval for changing the team's settings git.base_branch (governance.config: always_ask)",
    });
    expect(ctx.store.teamConfig.git.base_branch).toBe("main");

    await runCommand(configBranchingSet, agent, { ...input, approved_by: "human" });
    expect(ctx.store.teamConfig.git.base_branch).toBe("trunk");
    expect(await subject()).toBe("Change config git.base_branch (approved by claude)");

    // モードを替える書き込みも同じ判定で、変わるキーを挙げて断る
    await expect(
      runCommand(configBranchingSet, agent, { mode: "feature", unit: "iteration" }),
    ).rejects.toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "The Workflow asks for a person's approval for changing the team's settings git.branching.mode, git.branching.unit (governance.config: always_ask)",
    });
    expect(ctx.store.teamConfig.git.branching.mode).toBe("github-flow");
  });

  it("git.base_branch を変えるときは、base の記録がない作業中のチケットに前の値を同じコミットで書き込む", async () => {
    const { ctx } = await board();
    const ticket = (await runCommand(ticketCreate, ctx, { title: "A" })).data.id;
    // base を記録する前の版の claim と同じ形（base のない in_progress）
    await runCommand(ticketMove, ctx, { ticket, status: "in_progress", override: "test" });

    const result = await runCommand(configBranchingSet, ctx, {
      mode: "github-flow",
      base: "develop",
    });

    const shown = (await runCommand(ticketShow, ctx, { ticket })).data;
    expect({ base: shown.base, base_from: shown.base_from }).toEqual({
      base: "main",
      base_from: "default",
    });
    expect(result.warnings.join("\n")).toContain(
      `Recorded the previous git.base_branch (main) as the base of the tickets in progress or in review that had none: ${ticket}`,
    );
    const files = (await git(ctx.repo.dataDir, ["show", "--name-only", "--format=", "HEAD"])).stdout
      .trim()
      .split("\n")
      .sort();
    expect(files).toEqual(["config.yaml", `tickets/${ticket}.md`]);
  });
});
