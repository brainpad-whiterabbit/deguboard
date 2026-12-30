// 振り返りの観点と指標の定義を書くコマンド（retro.perspective・retro.metric・retro.remove。ADR-035）
// 同期を確かめないので、すべてデータのリモートのない initializedLocalFixture で回す

import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { git } from "../../test/helpers/git-fixture.js";
import {
  initializedLocalFixture,
  reopenInitialized,
  runCleanups,
  writeWorkflowYaml,
} from "../../test/helpers/commands-context.js";
import { openContext } from "./context.js";
import { runCommand } from "./define.js";
import { gradeOf, retroMetric, retroPerspective, retroRemove } from "./retro.js";
import { configSet, configShow, configUnset, type ConfigShowView } from "./config.js";

afterEach(runCleanups);

const DEFAULT_IDS = [
  "scale",
  "outcome",
  "review",
  "spec",
  "slicing",
  "stability",
  "cost",
  "improvement",
];

const metric = {
  perspective: "spec",
  id: "first-pass-rate",
  definition: "手直しも重い指摘もなかったチケットの数 ÷ 実装の Run があるチケットの数",
  sources: [
    "dg metrics show --iteration <S> --by ticket (retries, reviews.heavy)",
    "dg ticket list --iteration <S>, status done",
  ],
  unmeasured: "着手の後に受け入れ条件を書き直した回数",
};

describe("振り返りの観点と指標の定義", () => {
  it("retro.metric は承認した定義をチームの config.yaml に書き、config show で読め、同じ ID は丸ごと置き換える", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    const written = await runCommand(retroMetric, ctx, metric);
    // config.set と同じ書き込み（コミットは commit.mode に従う）
    expect(written.write).toBeDefined();
    // 既定の 8 観点の並びのまま、書いた観点にだけ定義が入る
    expect(Object.keys(written.data.perspectives)).toEqual(DEFAULT_IDS);
    expect(written.data.perspectives["spec"]?.metrics).toEqual({
      "first-pass-rate": {
        definition: metric.definition,
        sources: metric.sources,
        unmeasured: metric.unmeasured,
      },
    });
    expect(written.data.perspectives["cost"]?.metrics).toEqual({});
    // ファイルにも入っている（最初の書き込みで既定の観点ごと写る）
    const file = parse(await readFile(path.join(ctx.repo.dataDir, "config.yaml"), "utf8")) as {
      retro: { perspectives: Record<string, { name: string; metrics: Record<string, unknown> }> };
    };
    expect(Object.keys(file.retro.perspectives)).toEqual(DEFAULT_IDS);
    expect(file.retro.perspectives["spec"]?.metrics["first-pass-rate"]).toMatchObject({
      sources: metric.sources,
    });
    const shown = (await runCommand(configShow, ctx, {})).data as ConfigShowView["config"];
    expect(shown.retro.perspectives["spec"]?.metrics["first-pass-rate"]?.definition).toBe(
      metric.definition,
    );
    // 同じ ID は丸ごと置き換える（前の unmeasured を残さない）
    const replaced = await runCommand(retroMetric, ctx, {
      perspective: "spec",
      id: "first-pass-rate",
      definition: "別の数え方",
      sources: ["dg run list --iteration <S>"],
    });
    expect(replaced.data.perspectives["spec"]?.metrics["first-pass-rate"]).toEqual({
      definition: "別の数え方",
      sources: ["dg run list --iteration <S>"],
    });
  });

  it("retro.metric は、ない観点と、数え方か出どころの欠けた定義を弾き、何も書かない", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    await expect(
      runCommand(retroMetric, ctx, { ...metric, perspective: "nope" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const bad of [
      { ...metric, definition: "" },
      { ...metric, sources: [] },
      { ...metric, id: "First Pass" },
    ])
      await expect(runCommand(retroMetric, ctx, bad)).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
    const shown = (await runCommand(configShow, ctx, {})).data as ConfigShowView["config"];
    expect(shown.retro.perspectives["spec"]?.metrics).toEqual({});
  });

  it("retro.metric は評価の基準つきの定義と基準なしの定義の両方を書き、基準なしで書き直すと基準を残さない（t1280）", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    const graded = await runCommand(retroMetric, ctx, {
      ...metric,
      better: "higher",
      grade_a: 0.8,
      grade_b: 0.6,
    });
    expect(graded.data.perspectives["spec"]?.metrics["first-pass-rate"]).toEqual({
      definition: metric.definition,
      sources: metric.sources,
      unmeasured: metric.unmeasured,
      grade: { better: "higher", a: 0.8, b: 0.6 },
    });
    // 基準なしの定義は同じ観点に並べて書ける
    const both = await runCommand(retroMetric, ctx, {
      perspective: "spec",
      id: "rework-count",
      definition: "手直しの数",
      sources: ["dg metrics show --iteration <S>"],
    });
    expect(both.data.perspectives["spec"]?.metrics["rework-count"]).toEqual({
      definition: "手直しの数",
      sources: ["dg metrics show --iteration <S>"],
    });
    // ファイルに書いた形を読み直しても、スキーマの検査を通る
    const reopened = await reopenInitialized(f);
    const shown = (await runCommand(configShow, reopened, {})).data as ConfigShowView["config"];
    expect(shown.retro.perspectives["spec"]?.metrics["first-pass-rate"]?.grade).toEqual({
      better: "higher",
      a: 0.8,
      b: 0.6,
    });
    expect(shown.retro.perspectives["spec"]?.metrics["rework-count"]?.grade).toBeUndefined();
    // 同じ ID は丸ごと置き換えるので、基準なしで書き直すと前の基準は残らない
    const replaced = await runCommand(retroMetric, reopened, metric);
    expect(replaced.data.perspectives["spec"]?.metrics["first-pass-rate"]).not.toHaveProperty(
      "grade",
    );
  });

  it("gradeOf は 3 つ揃った基準だけを作り、一部だけと、向きと境目の矛盾を弾く（t1280）", () => {
    expect(gradeOf({})).toBeUndefined();
    expect(gradeOf({ better: "higher", grade_a: 0.8, grade_b: 0.6 })).toEqual({
      better: "higher",
      a: 0.8,
      b: 0.6,
    });
    expect(gradeOf({ better: "lower", grade_a: 0, grade_b: 2 })).toEqual({
      better: "lower",
      a: 0,
      b: 2,
    });
    for (const partial of [
      { better: "higher" as const },
      { grade_a: 0.8, grade_b: 0.6 },
      { better: "lower" as const, grade_a: 1 },
      { better: "lower" as const, grade_b: 1 },
    ])
      expect(() => gradeOf(partial), JSON.stringify(partial)).toThrow(
        "A grade criterion needs all of --better, --grade-a, and --grade-b",
      );
    for (const [contradiction, message] of [
      [
        { better: "lower", grade_a: 1.5, grade_b: 0.5 },
        "With better: lower, the boundary of A (1.5) must be less than the boundary of B (0.5)",
      ],
      [
        { better: "higher", grade_a: 0.6, grade_b: 0.8 },
        "With better: higher, the boundary of A (0.6) must be greater than the boundary of B (0.8)",
      ],
      [
        { better: "higher", grade_a: 1, grade_b: 1 },
        "With better: higher, the boundary of A (1) must be greater than the boundary of B (1)",
      ],
    ] as const)
      expect(() => gradeOf(contradiction), message).toThrow(message);
  });

  it("retro.metric は向きと境目の矛盾した基準と、揃っていない基準を弾き、何も書かない（t1280）", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    for (const bad of [
      { ...metric, better: "lower" as const, grade_a: 1.5, grade_b: 0.5 },
      { ...metric, better: "higher" as const, grade_a: 0.8 },
    ])
      await expect(runCommand(retroMetric, ctx, bad)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    await expect(
      runCommand(retroMetric, ctx, { ...metric, better: "up", grade_a: 1, grade_b: 0 } as never),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const shown = (await runCommand(configShow, ctx, {})).data as ConfigShowView["config"];
    expect(shown.retro.perspectives["spec"]?.metrics).toEqual({});
  });

  it("retro.perspective は観点を足し、ある観点の名前か問いだけを変えて定義を残す。新しい観点は名前と問いの両方が要る", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(retroMetric, ctx, metric);
    const renamed = await runCommand(retroPerspective, ctx, { id: "spec", name: "チケットの質" });
    expect(renamed.data.perspectives["spec"]).toMatchObject({
      name: "チケットの質",
      question:
        "Did the tickets (acceptance criteria and scope) draw out a deliverable that passes without rework?",
    });
    expect(Object.keys(renamed.data.perspectives["spec"]?.metrics ?? {})).toEqual([
      "first-pass-rate",
    ]);
    await expect(
      runCommand(retroPerspective, ctx, { id: "security", name: "安全" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(runCommand(retroPerspective, ctx, { id: "spec" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    const added = await runCommand(retroPerspective, ctx, {
      id: "security",
      name: "安全",
      question: "脆弱性を入れずに済んだか",
    });
    expect(Object.keys(added.data.perspectives)).toEqual([...DEFAULT_IDS, "security"]);
    expect(added.data.perspectives["security"]).toEqual({
      name: "安全",
      question: "脆弱性を入れずに済んだか",
      metrics: {},
    });
  });

  it("retro.remove は指標の定義か観点を消し、config.unset retro.perspectives は既定の観点に戻す。config.set では書けない", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    await runCommand(retroMetric, ctx, metric);
    await expect(
      runCommand(retroRemove, ctx, { perspective: "spec", metric: "nope" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const noMetric = await runCommand(retroRemove, ctx, {
      perspective: "spec",
      metric: "first-pass-rate",
    });
    expect(noMetric.data.perspectives["spec"]?.metrics).toEqual({});
    const removed = await runCommand(retroRemove, ctx, { perspective: "slicing" });
    expect(Object.keys(removed.data.perspectives)).toEqual(
      DEFAULT_IDS.filter((id) => id !== "slicing"),
    );
    await expect(runCommand(retroRemove, ctx, { perspective: "slicing" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      runCommand(configSet, ctx, { key: "retro.perspectives.spec.name", value: "x" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const reset = await runCommand(configUnset, ctx, { key: "retro.perspectives" });
    expect(Object.keys(reset.data.retro.perspectives)).toEqual(DEFAULT_IDS);
  });

  it("config.set --local retro.* も dg retro のコマンドを案内して弾き、個人の設定に何も書かない", async () => {
    const f = await initializedLocalFixture();
    const ctx = await reopenInitialized(f);
    for (const key of ["retro", "retro.perspectives", "retro.perspectives.spec.name"])
      await expect(
        runCommand(configSet, ctx, { key, value: "x", local: true }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        message: `${key} cannot be set with config set`,
        detail: expect.stringContaining(
          "dg retro perspective, dg retro metric, and dg retro remove",
        ),
      });
    expect(ctx.store.localConfig).toEqual({});
  });

  it("観点と定義を書く操作は Workflow の governance.config で判定する：エージェントは人の承認が要り、承認者が履歴に残る（t1452）", async () => {
    const f = await initializedLocalFixture();
    const human = await reopenInitialized(f);
    const opened = await openContext({ cwd: f.cloneA, actor: { kind: "agent", user: "claude" } });
    const agent = { ...human, actor: opened.actor };
    const governance = (value: string) =>
      writeWorkflowYaml(human, ["governance:", `  config: ${value}`]);
    const subject = async () =>
      (await git(human.repo.dataDir, ["log", "-1", "--format=%s"])).stdout.trim();
    const perspectives = () => human.store.teamConfig.retro.perspectives;
    // [判定の文の句, コミットメッセージ, 実行]
    const writes: Array<
      [string, string, (approval: { approved_by?: string }) => Promise<unknown>]
    > = [
      [
        "changing the retro perspective spec",
        "Change retro perspective spec",
        (a) => runCommand(retroPerspective, agent, { id: "spec", name: "チケットの質", ...a }),
      ],
      [
        "defining the retro metric spec.first-pass-rate",
        "Define retro metric spec.first-pass-rate",
        (a) => runCommand(retroMetric, agent, { ...metric, definition: "別の数え方", ...a }),
      ],
      [
        "removing the retro metric spec.first-pass-rate",
        "Remove retro metric spec.first-pass-rate",
        (a) => runCommand(retroRemove, agent, { perspective: "spec", metric: metric.id, ...a }),
      ],
      [
        "removing the retro perspective slicing",
        "Remove retro perspective slicing",
        (a) => runCommand(retroRemove, agent, { perspective: "slicing", ...a }),
      ],
    ];

    await governance("human_only");
    // 人は聞かずに書ける
    await runCommand(retroMetric, human, metric);
    const before = perspectives();
    // human_only は承認者を渡しても通らない
    for (const [doing, , write] of writes)
      await expect(write({ approved_by: "human" }), doing).rejects.toMatchObject({
        code: "TRANSITION_REJECTED",
        message: `The Workflow limits ${doing} to a person (governance.config: human_only)`,
      });

    await governance("always_ask");
    for (const [doing, , write] of writes)
      await expect(write({}), doing).rejects.toMatchObject({
        code: "TRANSITION_REJECTED",
        message: `The Workflow asks for a person's approval for ${doing} (governance.config: always_ask)`,
      });
    expect(perspectives()).toEqual(before);
    for (const [, message, write] of writes) {
      await write({ approved_by: "human" });
      expect(await subject()).toBe(`${message} (approved by claude)`);
    }
    expect(perspectives()["spec"]).toMatchObject({ name: "チケットの質", metrics: {} });
    expect(perspectives()).not.toHaveProperty("slicing");

    await governance("anyone");
    await runCommand(retroMetric, agent, metric);
    expect(Object.keys(perspectives()["spec"]?.metrics ?? {})).toEqual([metric.id]);
  });
});
