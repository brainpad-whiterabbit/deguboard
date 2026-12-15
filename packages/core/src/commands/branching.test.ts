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
import { commit, configSet } from "./setup.js";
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
      // モードを選んで書くときの入れ始めの中の値：読み取ったモードはその値、ほかは既定で base を今の base にする
      starts: {
        "github-flow": { mode: "github-flow", base: "main" },
        "long-lived": { mode: "long-lived", base: "main", branches: ["feature/*"] },
        "git-flow": {
          mode: "git-flow",
          develop: "develop",
          main: "main",
          hotfixLabel: "hotfix",
          hotfixPrefix: "hotfix",
        },
        env: { mode: "env", base: "main", envs: ["staging", "production"] },
      },
      // 中の値の名前から config.branching.set の入力の名前（設定画面は名前を変換せずにこれで引く）
      inputs: {
        base: "base",
        branches: "branches",
        develop: "develop",
        main: "main",
        hotfixLabel: "hotfix_label",
        hotfixPrefix: "hotfix_prefix",
        envs: "envs",
      },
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

// config.branching.set がチームの config.yaml に書く経路の代表。書く値と前後・断る決定の組み合わせは、git もファイルも読まない
// branching-set-judge.test.ts（決定の連なり）と model/branching.test.ts（値の行き来）が網羅する
describe("config.branching.set", () => {
  const GIT_FLOW = {
    mode: "git-flow",
    develop: "develop",
    main: "main",
    hotfixLabel: "hotfix",
    hotfixPrefix: "hotfix",
  } as const;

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

  it("--dry-run は 5 つの値の前後を返すだけで書かず、書くと 1 つのコミットで 5 つの値を置き換える。モードの名前はどこにも書かない", async () => {
    const { ctx, head, subject, file } = await board();
    // 手で入れた決まり（どのモードでも作れないカスタム）。git-flow が使わない merge.base_methods は空にする
    await runCommand(configSet, ctx, { key: "git.label_bases", value: "core=lts" });
    await runCommand(configSet, ctx, { key: "merge.base_methods", value: "lts=rebase" });
    const before = await head();
    const changes = [
      { key: "git.base_branch", before: "main", after: "develop", changed: true },
      { key: "git.label_bases", before: ["core=lts"], after: ["hotfix=main"], changed: true },
      { key: "git.label_prefixes", before: [], after: ["hotfix=hotfix"], changed: true },
      { key: "git.promotions", before: [], after: ["develop=main"], changed: true },
      { key: "merge.base_methods", before: ["lts=rebase"], after: [], changed: true },
    ];

    const dry = await runCommand(configBranchingSet, ctx, {
      mode: "git-flow",
      develop: "develop",
      dry_run: true,
    });
    expect(dry.data).toEqual({
      mode: GIT_FLOW,
      previous: { mode: "custom" },
      changes,
      dry_run: true,
    });
    expect(dry.write).toBeUndefined();
    expect(await head()).toBe(before);
    expect(ctx.store.teamConfig.git.base_branch).toBe("main");

    const written = await runCommand(configBranchingSet, ctx, {
      mode: "git-flow",
      develop: "develop",
    });
    expect(written.data).toEqual({ ...dry.data, dry_run: false });
    expect(written.write?.committed).toBe(true);
    expect((await git(ctx.repo.dataDir, ["rev-parse", "HEAD~1"])).stdout.trim()).toBe(before);
    expect(
      (await git(ctx.repo.dataDir, ["show", "--name-only", "--format=", "HEAD"])).stdout.trim(),
    ).toBe("config.yaml");
    // 書いた値から同じモードを読み取る。使わないキーはファイルから消え、ほかの項目は残る
    expect((await runCommand(configBranching, ctx, {})).data.mode).toEqual(GIT_FLOW);
    const yaml = await file();
    expect(yaml).toContain("base_branch: develop");
    expect(yaml).toMatch(/promotions:\n\s+- develop=main\n/);
    expect(yaml).not.toContain("base_methods");
    expect(yaml).toContain("mode: each");
    // モードの名前は、config にもコミットメッセージにも残さない
    expect(yaml).not.toContain("git-flow");
    expect(await subject()).toBe(
      "Change config git.base_branch, git.label_bases, git.label_prefixes, git.promotions, merge.base_methods",
    );
  });

  it("書いた後のチームの値から決め直し、同じ値をもう一度書いても何も書かない", async () => {
    const { ctx, head } = await board();
    await runCommand(configBranchingSet, ctx, { mode: "env", envs: ["qa", "prod"] });
    expect(ctx.store.teamConfig.git.promotions).toEqual(["main=qa", "qa=prod"]);

    const before = await head();
    const same = await runCommand(configBranchingSet, ctx, { mode: "env" });
    expect(same.data.previous).toEqual({ mode: "env", base: "main", envs: ["qa", "prod"] });
    expect(same.data.changes.every((c) => !c.changed)).toBe(true);
    expect(same.write).toBeUndefined();
    expect(await head()).toBe(before);
  });

  // 断る決定の組み合わせ（使わない値・空の一覧・config の検査・読み戻し）は branching-set-judge.test.ts が網羅する
  it("断る決定と接頭辞と同じ名前のブランチは、--dry-run でも書くときも、何も書かずに VALIDATION_FAILED で断る", async () => {
    const { f, ctx, head } = await board();
    const before = await head();
    for (const dry_run of [true, false])
      await expect(
        runCommand(configBranchingSet, ctx, { mode: "env", envs: ["x", "main"], dry_run }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        message: "The values of the mode env would not read back as env",
        detail:
          "Check --base, --env (dg config branching set --dry-run shows the values a mode writes)",
      });
    // 接頭辞と同じ名前のブランチがあると、その決まりのチケットの作業ブランチを作れない（config.set と同じ検査）
    await git(f.cloneA, ["branch", "hotfix"]);
    for (const dry_run of [true, false])
      await expect(
        runCommand(configBranchingSet, ctx, { mode: "git-flow", dry_run }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        message: expect.stringContaining("git.label_prefixes cannot use the prefix hotfix"),
      });
    expect(await head()).toBe(before);
    expect(ctx.store.teamConfig.git.base_branch).toBe("main");
  });

  it("書く権限は config.set と同じ（governance.config）で、承認者をコミットに残す。--dry-run は判定しない", async () => {
    const { f, ctx, subject } = await board();
    const opened = await openContext({ cwd: f.cloneA, actor: { kind: "agent", user: "claude" } });
    const agent = { ...ctx, actor: opened.actor };
    const input = { mode: "long-lived", branches: ["release/*"] } as const;

    expect((await runCommand(configBranchingSet, agent, { ...input, dry_run: true })).data).toEqual(
      expect.objectContaining({ dry_run: true }),
    );
    await expect(runCommand(configBranchingSet, agent, input)).rejects.toMatchObject({
      code: "TRANSITION_REJECTED",
      message:
        "The Workflow asks for a person's approval for changing the team's settings merge.base_methods (governance.config: always_ask)",
    });
    expect(ctx.store.teamConfig.merge.base_methods).toEqual([]);

    await runCommand(configBranchingSet, agent, { ...input, approved_by: "human" });
    expect(ctx.store.teamConfig.merge.base_methods).toEqual(["release/*=squash"]);
    expect(await subject()).toBe("Change config merge.base_methods (approved by claude)");
  });

  it("git.base_branch を変えるときは、base の記録がない作業中のチケットに前の値を同じコミットで書き込む", async () => {
    const { ctx } = await board();
    const ticket = (await runCommand(ticketCreate, ctx, { title: "A" })).data.id;
    // base を記録する前の版の claim と同じ形（base のない in_progress）
    await runCommand(ticketMove, ctx, { ticket, status: "in_progress", override: "test" });

    const result = await runCommand(configBranchingSet, ctx, { mode: "git-flow" });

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
