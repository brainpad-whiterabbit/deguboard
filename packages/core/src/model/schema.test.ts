import { describe, expect, it } from "vitest";
import { agentNames, detectableAgentNames } from "../agents/index.js";
import { findCommand } from "../commands/registry.js";
import {
  configFields,
  configSchema,
  defaultConfig,
  flattenConfig,
  nestedConfigValue,
  overlayLocalConfig,
  retroGradeProblem,
} from "./config.js";
import { LABEL_AXIS_CANDIDATES, labelAxesState } from "./label-axes.js";
import { planSchema } from "./plan.js";
import {
  RECOMMENDED_RETRO_METRICS,
  recommendedRetroMetricsTable,
  retroGradeText,
} from "./retro-recommended.js";
import { emptyUsage, isRunId, newRunId, runSchema } from "./run.js";
import { ticketSchema } from "./ticket.js";
import { workflowDefinitionSchema } from "./workflow.js";

/** 日本語の文字（かな・漢字・全角の記号）。英語で持つ既定の文に混ざっていないかを確かめる */
const JAPANESE = /[　-ヿ一-鿿＀-￯]/;

/** agent ごとのモデル名の項目（models.<agent>.<tier>）。呼んだ agent を判定できる Adapter の一覧の順 */
const AGENT_MODEL_KEYS = ["claude-code", "codex"].flatMap((agent) =>
  ["light", "standard", "heavy"].map((tier) => `models.${agent}.${tier}`),
);

describe("スキーマ", () => {
  it("チケットの必須項目が揃えば読め、既定値が入る", () => {
    const t = ticketSchema.parse({
      id: "t1",
      title: "x",
      status: "todo",
      created_at: "2026-10-31T04:00:00Z",
      updated_at: "2026-10-31T04:00:00Z",
    });
    expect(t.priority).toBe("medium");
    expect(t.labels).toEqual([]);
    expect(t.depends_on).toEqual([]);
  });

  it("スキーマにないキーは残り、やめた project は読めて値に出ない（DT-2）", () => {
    const t = ticketSchema.parse({
      id: "t1",
      project: "default",
      title: "x",
      status: "todo",
      estimate: 3,
      created_at: "2026-10-31T04:00:00Z",
      updated_at: "2026-10-31T04:00:00Z",
    });
    expect(t["estimate"]).toBe(3);
    expect(t).not.toHaveProperty("project");
  });

  it("日時は文字列のまま保つ", () => {
    const t = ticketSchema.parse({
      id: "t1",
      title: "x",
      status: "todo",
      created_at: "2026-10-31T13:00:00+09:00",
      updated_at: "2026-10-31T04:00:00Z",
    });
    expect(t.created_at).toBe("2026-10-31T13:00:00+09:00");
  });

  it("config は入れ子の既定値を持つ", () => {
    const c = defaultConfig();
    expect(c.git.remote).toBe("origin");
    expect(c.commit.mode).toBe("batch");
    const partial = configSchema.parse({ git: { base_branch: "develop" } });
    expect(partial.git.remote).toBe("origin");
    expect(partial.git.base_branch).toBe("develop");
  });

  it("configFields は項目ごとの範囲（scope）を持ち、個人で上書きできるのは人ごとに違ってよい項目だけ", () => {
    const local = configFields()
      .filter((f) => f.scope === "local")
      .map((f) => f.key);
    expect(local).toEqual([
      "git.remote",
      "git.data_remote",
      "git.data_branch",
      "worktree.root",
      "commit.mode",
      "push.mode",
      "notify.approvals",
      "work.parallel",
      // 自分の clone のローカルの base を進めるかは人ごとに違ってよい（t1315）
      "merge.update_base",
      "models.light",
      "models.standard",
      "models.heavy",
      ...AGENT_MODEL_KEYS,
    ]);
    for (const key of [
      "git.base_branch",
      // ブランチ戦略のモードと単位は、チームで 1 つに揃える（人ごとに違うと、同じ Epic のチケットの base が分かれる）
      "git.branching.mode",
      "git.branching.unit",
      "metrics.read_transcripts",
      "merge.delete_branch",
      "review.mode",
      "review.heavy_categories",
    ])
      expect(configFields().find((f) => f.key === key)?.scope).toBe("team");
  });

  it("review.mode は pr と local だけを受け、既定は pr で、個人の設定では上書きできない（t1238）", () => {
    expect(defaultConfig().review.mode).toBe("pr");
    expect(configSchema.parse({ review: { mode: "local" } }).review.mode).toBe("local");
    // gh が使えるかから決める値（auto）は持たない
    for (const bad of ["auto", "github", ""])
      expect(configSchema.safeParse({ review: { mode: bad } }).success, bad).toBe(false);
    const field = configFields().find((f) => f.key === "review.mode");
    expect(field).toMatchObject({ type: "enum", options: ["pr", "local"], default: "pr" });
    const personal = overlayLocalConfig(defaultConfig(), { review: { mode: "local" } });
    expect(personal.config.review.mode).toBe("pr");
    expect(personal.ignored.map((i) => i.key)).toEqual(["review.mode"]);
  });

  it("work.parallel は既定 3 で 1〜10 の整数だけを受け、個人の設定で上書きできる", () => {
    expect(defaultConfig().work.parallel).toBe(3);
    for (const n of [1, 5, 10])
      expect(configSchema.parse({ work: { parallel: n } }).work.parallel).toBe(n);
    for (const bad of [0, 11, 2.5, -1, "3"])
      expect(configSchema.safeParse({ work: { parallel: bad } }).success, String(bad)).toBe(false);
    const team = configSchema.parse({ work: { parallel: 4 } });
    expect(overlayLocalConfig(team, { work: { parallel: 2 } }).config.work.parallel).toBe(2);
    const invalid = overlayLocalConfig(team, { work: { parallel: 20 } });
    expect(invalid.config.work.parallel).toBe(4);
    expect(invalid.ignored[0]?.reason).toContain("Invalid value");
  });

  it("auto.merge・auto.decisions・flow.skip は config の項目でなく、前の版の config.yaml に残った値は未知の項目として読み飛ばす", () => {
    // 聞かずに進める場面は Workflow の ask_unless_auto が、流れから外す段階は workflow.yaml の flow の skip が決める
    const keys = configFields().map((f) => f.key);
    for (const key of ["auto.merge", "auto.decisions", "flow.skip"])
      expect(keys, key).not.toContain(key);
    expect(Object.keys(defaultConfig())).not.toContain("auto");
    expect(Object.keys(defaultConfig())).not.toContain("flow");
    // 前のスキーマでは拒んだ値（人が決める判断・stop）が残っていても、読み込みを止めない
    const stale = configSchema.safeParse({
      auto: { merge: true, decisions: ["assign", "release"] },
      flow: { skip: ["audit", "stop"] },
    });
    expect(stale.success).toBe(true);
  });

  it("flattenConfig と nestedConfigValue は入れ子とドット区切りを行き来し、空になった入れ子は消す", () => {
    expect(
      flattenConfig({ commit: { mode: "each" }, actions: { test: ["a", "b"] }, x: 1 }),
    ).toEqual({
      "commit.mode": "each",
      "actions.test": ["a", "b"],
      x: 1,
    });
    expect(nestedConfigValue({ mode: "batch", extra: 1 }, ["mode"], "each")).toEqual({
      mode: "each",
      extra: 1,
    });
    expect(nestedConfigValue(undefined, ["light"], "sonnet")).toEqual({ light: "sonnet" });
    expect(nestedConfigValue({ mode: "each" }, ["mode"], undefined)).toBeUndefined();
    expect(nestedConfigValue({ mode: "each", extra: 1 }, ["mode"], undefined)).toEqual({
      extra: 1,
    });
    expect(nestedConfigValue("x", [], "y")).toBe("y");
  });

  it("overlayLocalConfig は上書きできる項目でスキーマに合う値だけを重ね、チーム専用・未知・不正な値は理由つきで無視する", () => {
    const team = configSchema.parse({ commit: { mode: "batch" }, models: { light: "haiku" } });
    const { config, local, ignored } = overlayLocalConfig(team, {
      commit: { mode: "each" },
      models: { heavy: "opus" },
      push: { mode: "なし" },
      merge: { delete_branch: true },
      metrics: { read_transcripts: false },
      nope: { x: 1 },
    });
    expect(config.commit.mode).toBe("each");
    expect(config.models).toMatchObject({ light: "haiku", standard: "", heavy: "opus" });
    expect(config.push.mode).toBe("auto");
    expect(config.merge.delete_branch).toBe(false);
    // チーム専用なので、個人の false は既定の true を外せない
    expect(config.metrics.read_transcripts).toBe(true);
    expect(local).toEqual({ "commit.mode": "each", "models.heavy": "opus" });
    expect(ignored.map((i) => i.key)).toEqual([
      "push.mode",
      "merge.delete_branch",
      "metrics.read_transcripts",
      "nope.x",
    ]);
    expect(ignored.find((i) => i.key === "merge.delete_branch")?.reason).toContain("Team-only");
    expect(ignored.find((i) => i.key === "nope.x")?.reason).toContain("Not in the schema");
    expect(ignored.find((i) => i.key === "push.mode")?.reason).toContain("Invalid value");
    // 個人のファイルがなければ（undefined）チームの値のまま
    expect(overlayLocalConfig(team, undefined)).toEqual({ config: team, local: {}, ignored: [] });
  });

  it("models.<agent>.<tier> は呼んだ agent を判定できる Adapter ごとの項目で、既定は空。個人の設定で上書きでき、判定できない agent（copilot）と Adapter のない agent の鍵は項目にせず無視する（t898）", () => {
    const byKey = new Map(configFields().map((f) => [f.key, f]));
    // 判定できる agent の名前は、Adapter の一覧から detect を持つものだけ
    expect(detectableAgentNames()).toEqual(["claude-code", "codex"]);
    expect(agentNames()).toContain("copilot");
    // copilot は判定できず dg next が決して引かないので、効かない項目を出さない
    expect([...byKey.keys()].filter((key) => key.startsWith("models.copilot."))).toEqual([]);
    for (const key of AGENT_MODEL_KEYS) {
      expect(byKey.get(key), key).toMatchObject({ type: "string", default: "", scope: "local" });
      // 空のときは models.<tier> を使うと説明する
      const tier = key.split(".")[2];
      expect(byKey.get(key)?.empty, key).toBe(`models.${tier} is used`);
      expect(byKey.get(key)?.description, key).toContain(`models.${tier}`);
    }
    expect(defaultConfig().models).toEqual({
      light: "",
      standard: "",
      heavy: "",
      "claude-code": { light: "", standard: "", heavy: "" },
      codex: { light: "", standard: "", heavy: "" },
    });
    const team = configSchema.parse({
      models: { heavy: "opus", codex: { heavy: "gpt-team", light: "gpt-mini" } },
    });
    expect(team.models.heavy).toBe("opus");
    const { config, local, ignored } = overlayLocalConfig(team, {
      models: {
        codex: { heavy: "gpt-mine" },
        "claude-code": { standard: "sonnet" },
        copilot: { heavy: "y" },
        other: { heavy: "x" },
      },
    });
    expect(config.models).toMatchObject({
      heavy: "opus",
      codex: { light: "gpt-mini", standard: "", heavy: "gpt-mine" },
      "claude-code": { light: "", standard: "sonnet", heavy: "" },
    });
    expect(local).toEqual({
      "models.codex.heavy": "gpt-mine",
      "models.claude-code.standard": "sonnet",
    });
    expect(ignored).toEqual([
      { key: "models.copilot.heavy", reason: "Not in the schema" },
      { key: "models.other.heavy", reason: "Not in the schema" },
    ]);
    // 文字列でない値は弾く
    expect(configSchema.safeParse({ models: { codex: { heavy: 1 } } }).success).toBe(false);
  });

  it("振り返りの観点の既定は Agentic-Agile の評価の枠組みにもとづく 7 つと規模（scale）の 8 つで、どれも名前と問いを持ち、指標の定義は空（t847・t1286）", () => {
    const perspectives = defaultConfig().retro.perspectives;
    expect(Object.entries(perspectives).map(([id, p]) => [id, p.name])).toEqual([
      // 規模は、ほかの観点の評価を読む前提なので先頭
      ["scale", "Scale"],
      ["outcome", "Outcome"],
      ["review", "Review effectiveness"],
      ["spec", "Spec quality"],
      ["slicing", "Slicing"],
      ["stability", "Agent stability"],
      ["cost", "Cost"],
      ["improvement", "Improvement tracking"],
    ]);
    for (const [id, p] of Object.entries(perspectives)) {
      // 名前と問いは英語で持つ（画面が既定のままの観点を表示言語に訳す。t939）
      expect(p.name, id).not.toMatch(JAPANESE);
      expect(p.question, id).toMatch(/^[\x20-\x7e]+\?$/);
      expect(p.metrics, id).toEqual({});
    }
    // 既定は呼ぶたびに別の実体（片方を書き換えても既定は変わらない）
    perspectives["outcome"]!.name = "x";
    expect(defaultConfig().retro.perspectives["outcome"]?.name).toBe("Outcome");
  });

  it("優先度の判断基準の既定は 3 つとも空でない英語の文で持つ（画面が既定のままの値を表示言語に訳す。t941）", () => {
    const { priority } = defaultConfig();
    for (const level of ["high", "medium", "low"] as const) {
      expect(priority[level], level).toMatch(/^[\x20-\x7e]+$/);
    }
  });

  it("推薦の指標は既定の観点ごとの 14 指標で、承認した定義と同じ形（数え方・出どころ・測れないもの）を英語で持ち、既定の観点の定義には入れない（t939）。値が回ごとに動く指標だけを置く（t1281）。規模の 4 指標は評価の基準を持たない（t1286）", () => {
    expect(
      Object.entries(RECOMMENDED_RETRO_METRICS).map(([id, metrics]) => [id, Object.keys(metrics)]),
    ).toEqual([
      ["scale", ["tokens-total", "tickets-and-lines", "lead-time", "label-breakdown"]],
      ["outcome", ["added-after-start-rate"]],
      ["review", ["heavy-per-reviewed", "escaped-defect-rate"]],
      ["spec", ["escaped-spec-cause-rate"]],
      ["slicing", ["oversized-ticket-rate", "concurrent-overlap-rate"]],
      ["stability", ["retries-per-ticket", "tool-errors-per-ticket"]],
      ["cost", ["tokens-per-line"]],
      ["improvement", ["prev-try-moved-rate"]],
    ]);
    const perspectives = defaultConfig().retro.perspectives;
    for (const [id, metrics] of Object.entries(RECOMMENDED_RETRO_METRICS)) {
      // 推薦は既定の観点にだけ持ち、既定の観点そのものは指標を持たない
      expect(perspectives[id]?.metrics, id).toEqual({});
      // 承認されたらそのまま dg retro metric で書ける形（スキーマに合い、ID は slug）
      expect(
        configSchema.safeParse({
          retro: { perspectives: { [id]: { name: "n", question: "q", metrics } } },
        }).success,
        id,
      ).toBe(true);
      for (const [metric, m] of Object.entries(metrics)) {
        expect(m.unmeasured, metric).toBeTruthy();
        for (const text of [m.definition, m.unmeasured!, ...m.sources])
          expect(text, metric).not.toMatch(JAPANESE);
        // 出どころは dg か gh のコマンド
        for (const source of m.sources) expect(source, metric).toMatch(/^(dg|gh) /);
        // 規模の指標は良い向きがないので評価の基準を持たない（t1286）。ほかの推薦はどれも評価の基準の
        // 出発点の値を持つ（向きと境目の矛盾はスキーマの検査が上で弾く。t1281）
        if (id === "scale") expect(m.grade, metric).toBeUndefined();
        else expect(m.grade, metric).toBeDefined();
      }
    }
    // 観点の並びは既定の観点と同じ（推薦のない既定の観点はない）
    expect(Object.keys(RECOMMENDED_RETRO_METRICS)).toEqual(Object.keys(perspectives));
    // 表は 1 指標 1 行で、出どころはコードの書式
    const table = recommendedRetroMetricsTable().split("\n");
    expect(table[0]).toBe(
      "| Perspective | Metric ID | How to count | Sources | Unmeasured part | Grade |",
    );
    expect(table).toHaveLength(2 + 14);
    // 評価の基準のない指標の評価の列は「—」（評価しない）
    for (const row of table.filter((row) => row.startsWith("| `scale` |")))
      expect(row, row).toMatch(/ \| — \|$/);
    expect(table.filter((row) => row.endsWith(" | — |"))).toHaveLength(4);
    // 評価の列は、良い向きと A・B の境目を 1 行の文にする
    expect(table.find((row) => row.startsWith("| `review` | `heavy-per-reviewed` "))).toBe(
      "| `review` | `heavy-per-reviewed` | The number of heavy findings per ticket that has one or more review records (the sum of reviews.heavy ÷ the number of tickets whose reviews.recorded is 1 or more) | `dg metrics show --iteration <S> --by ticket (reviews.heavy, reviews.recorded)` | Defects found after the merge | lower is better: A ≤ 0.2, B ≤ 0.5, otherwise C |",
    );
    expect(table.find((row) => row.startsWith("| `improvement` | `prev-try-moved-rate` "))).toMatch(
      / \| higher is better: A ≥ 0\.7, B ≥ 0\.4, otherwise C \|$/,
    );
    expect(
      table.find((row) => row.startsWith("| `slicing` | `concurrent-overlap-rate` ")),
    ).toContain(
      "`dg metrics sources --iteration <S> (tickets[].files, files_unknown)`; `dg ticket list --iteration <S> --include-abandoned (branch_at, pr, merged.at)`; `gh pr view <PR> --json mergedAt`",
    );
  });

  it("推薦の指標の出どころの dg のコマンドとオプションは、コマンドの定義にある（t954）", () => {
    const dgSources = Object.values(RECOMMENDED_RETRO_METRICS)
      .flatMap((metrics) => Object.values(metrics))
      .flatMap((m) => m.sources)
      .filter((source) => source.startsWith("dg "));
    expect(dgSources.length).toBeGreaterThan(0);
    for (const source of dgSources) {
      // 括弧の前がコマンドの行。<S> などの置き場所は位置引数かオプションの値なので見ない。
      // オプションの値（--by ticket の ticket）を名前に混ぜないよう、名前は最初のオプションより前の語だけにする
      const words = source.split(" (")[0]!.split(" ").slice(1);
      const firstOption = words.findIndex((w) => w.startsWith("--"));
      const commandName = (firstOption === -1 ? words : words.slice(0, firstOption))
        .filter((w) => !w.startsWith("<"))
        .join(".");
      const command = findCommand(commandName);
      expect(command, source).toBeDefined();
      // CLI のオプションは入力のキーの _ を - にしたもの（packages/cli/src/options.ts の toFlag）
      const keys = Object.keys((command!.input as unknown as { shape: object }).shape);
      for (const option of words.filter((w) => w.startsWith("--")))
        expect(keys, `${source}: ${option}`).toContain(option.slice(2).replace(/-/g, "_"));
    }
  });

  it("推薦の指標は、動かなかった指標と同じ動きの指標を外し、やり直しとツールの失敗・始めた後に足したチケット・Try がねらった指標の動きを読む（t1281）", () => {
    const all = Object.values(RECOMMENDED_RETRO_METRICS).flatMap((metrics) => Object.keys(metrics));
    for (const gone of [
      "done-rate",
      "first-pass-rate",
      "rounds-per-reviewed",
      "ticket-caused-rework-rate",
      "size-spread",
      "failed-run-rate",
      "prev-try-done-rate",
    ])
      expect(all, gone).not.toContain(gone);
    // outcome：Iteration に入れた時刻は dg history、始めた時刻は dg iteration show から読む
    const added = RECOMMENDED_RETRO_METRICS["outcome"]?.["added-after-start-rate"];
    expect(added?.sources).toEqual([
      "dg history --iteration <S> (events[].id, at, changes[].field, to; shallow, incomplete)",
      "dg iteration show <S> (started_at)",
    ]);
    expect(added?.definition).toContain("later than the started_at of <S>");
    expect(added?.definition).toContain("shallow or incomplete, as unmeasured");
    // spec：漏れた不具合のうち、原因がチケットか計画のもの
    const spec = RECOMMENDED_RETRO_METRICS["spec"]?.["escaped-spec-cause-rate"];
    expect(spec?.definition).toContain("the share whose origin_cause is ticket or plan");
    expect(spec?.definition).toContain("as unmeasured, not 0");
    // slicing：決めた行数を超えたチケットの割合とその ID
    const oversized = RECOMMENDED_RETRO_METRICS["slicing"]?.["oversized-ticket-rate"];
    expect(oversized?.definition).toContain("more than 500");
    expect(oversized?.definition).toContain("Give the IDs of those tickets");
    // stability：チケット 1 件あたりの retries と tools.errors。数えのない Run は 0 にしない
    const stability = RECOMMENDED_RETRO_METRICS["stability"];
    expect(stability?.["retries-per-ticket"]?.sources.join()).toContain("total.retries");
    const errors = stability?.["tool-errors-per-ticket"];
    expect(errors?.sources.join()).toContain("total.tools.errors, total.missing.tool_errors");
    expect(errors?.definition).toContain("total.tools.errors is null as unmeasured");
    // cost：トークンに、変更行あたりの active_seconds と check_ratio を添える。評価は output で読む
    const cost = RECOMMENDED_RETRO_METRICS["cost"]?.["tokens-per-line"];
    for (const word of [
      "do not add them together",
      "the grade reads output",
      "the active seconds per changed line",
      "check_ratio",
    ])
      expect(cost?.definition, word).toContain(word);
    // improvement：Try のチケットの本文の「Target metric:」の行を読み、ねらった向きに動いたかを数える
    const moved = RECOMMENDED_RETRO_METRICS["improvement"]?.["prev-try-moved-rate"];
    expect(moved?.definition).toContain("`Target metric: <perspective> <metric ID>, <direction>`");
    expect(moved?.definition).toContain("moved in the direction aimed at");
    expect(moved?.definition).toContain("name no target metric (left out of the share)");
  });

  it("規模の推薦は、トークンの合計・チケット数と変更行・リードタイム・ラベルの内訳を今の dg と gh の出力から読み、読めない部分（PR のない形の変更行など）を測れないものに書く（t1286）", () => {
    const scale = RECOMMENDED_RETRO_METRICS["scale"];
    // トークンは output と input_cache を分け、足さない。数えのない Run は 0 にしない
    const tokens = scale?.["tokens-total"];
    expect(tokens?.sources).toEqual([
      "dg metrics show --iteration <S> (total.output, total.input, total.cache_read, total.cache_write, total.runs, total.missing, total.estimated_runs)",
    ]);
    for (const word of [
      "input_cache (total.input + total.cache_read + total.cache_write)",
      "do not add them together",
      "as unmeasured, not 0",
    ])
      expect(tokens?.definition, word).toContain(word);
    // チケット数は done・abandoned・持ち越し。持ち越しは閉じたときに Iteration から外れるので iteration show から読む
    const tickets = scale?.["tickets-and-lines"];
    expect(tickets?.sources).toEqual([
      "dg iteration show <S> (progress.by_status.done, progress.by_status.abandoned, carried_over)",
      "dg ticket list --iteration <S> --include-abandoned (status, lines.additions, lines.deletions)",
    ]);
    expect(tickets?.definition).toContain("done, abandoned, and carried over");
    // 変更行はマージされた PR からだけ記録するので、PR を使わない形では測れない
    expect(tickets?.unmeasured).toContain("when config's review.mode is local");
    // リードタイムは branch_at からマージまで。マージの時刻は PR の mergedAt、PR を使わない形ではチケットの merged.at
    const lead = scale?.["lead-time"];
    expect(lead?.sources).toEqual([
      "dg ticket list --iteration <S> --include-abandoned (id, status, branch_at, pr, merged.at)",
      "gh pr view <PR> --json mergedAt",
    ]);
    for (const word of [
      "from branch_at to the merge",
      "merged.at of the ticket",
      "the median and the maximum, the ID of the ticket with the maximum",
      "the number of done tickets left out",
    ])
      expect(lead?.definition, word).toContain(word);
    // ラベルの内訳は軸ごと。軸のないボードではラベルごと
    const labels = scale?.["label-breakdown"];
    expect(labels?.sources).toEqual([
      "dg label list (state, axes[].name, axes[].labels[].name)",
      "dg ticket list --iteration <S> --include-abandoned (id, labels, lines.additions, lines.deletions)",
      "dg metrics show --iteration <S> --by ticket (groups[].key, groups[].output, groups[].input, groups[].cache_read, groups[].cache_write)",
    ]);
    for (const word of [
      "For each axis of the labels",
      "When the board has no axes (state is undecided or off), make one breakdown by each label",
    ])
      expect(labels?.definition, word).toContain(word);
  });

  it("すり抜けた不具合の割合は、記録した origin と origin_cause で数え、refs と本文からは数えず、記録のない古い Iteration は測れないものにする（t946）", () => {
    const m = RECOMMENDED_RETRO_METRICS["review"]?.["escaped-defect-rate"];
    expect(m?.sources).toEqual([
      "dg metrics sources --limit 1 (tickets[].origin, origin_cause, iteration; files is not read)",
      "dg metrics show --iteration <S> --by ticket (reviews.recorded)",
    ]);
    expect(m?.definition).toContain("recorded origin");
    expect(m?.definition).toContain("origin_cause");
    expect(m?.definition).toContain("Do not count from refs or the bodies");
    expect(m?.definition).toContain("as unmeasured, not 0");
    expect(m?.unmeasured).toContain("fixes whose origin was not recorded");
    // 本文を読む出どころ（ticket show）と refs の出どころは残さない
    for (const source of m?.sources ?? []) {
      expect(source).not.toContain("refs");
      expect(source).not.toContain("ticket show");
    }
  });

  it("振り返りの観点は、名前・問い・指標の定義（数え方の文と出どころのコマンド）をスキーマが検査する（t847）", () => {
    const metric = { definition: "done の数 ÷ 入れた数", sources: ["dg iteration show <S>"] };
    const parsed = configSchema.parse({
      retro: {
        perspectives: {
          outcome: {
            name: "成果",
            question: "目標は達成できたか",
            metrics: { "done-rate": metric },
          },
          flow: { name: "流れ", question: "どこで止まったか" },
        },
      },
    });
    // チームが書いた一覧がそのまま全体になる（既定の 8 つは混ざらない）
    expect(Object.keys(parsed.retro.perspectives)).toEqual(["outcome", "flow"]);
    expect(parsed.retro.perspectives["outcome"]?.metrics["done-rate"]).toEqual(metric);
    expect(parsed.retro.perspectives["flow"]?.metrics).toEqual({});
    const withMetric = (m: unknown) => ({
      retro: { perspectives: { outcome: { name: "成果", question: "q", metrics: { m } } } },
    });
    for (const bad of [
      { retro: { perspectives: { outcome: { name: "成果" } } } },
      { retro: { perspectives: { outcome: { name: "", question: "q" } } } },
      { retro: { perspectives: { "Out Come": { name: "成果", question: "q" } } } },
      { retro: { perspectives: [] } },
      withMetric({ definition: "d" }),
      withMetric({ definition: "d", sources: [] }),
      withMetric({ definition: "", sources: ["dg metrics show"] }),
      withMetric({ sources: ["dg metrics show"] }),
      {
        retro: {
          perspectives: { outcome: { name: "成果", question: "q", metrics: { "A b": metric } } },
        },
      },
    ])
      expect(configSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    // 入れ子の観点は葉の項目でないので、設定画面と config.set の項目には出さず、個人の設定では上書きできない
    expect(configFields().some((f) => f.key.startsWith("retro"))).toBe(false);
    const team = configSchema.parse({});
    const { config, ignored } = overlayLocalConfig(team, {
      retro: { perspectives: { outcome: { name: "自分の成果" } } },
    });
    expect(config.retro.perspectives["outcome"]?.name).toBe("Outcome");
    expect(ignored.map((i) => i.key)).toEqual(["retro.perspectives.outcome.name"]);
  });

  it("指標の定義は評価の基準（良い向きと A・B の境目）を任意で持て、向きと境目の矛盾をスキーマが弾く（t1280）", () => {
    const withGrade = (grade: unknown) => ({
      retro: {
        perspectives: {
          review: {
            name: "n",
            question: "q",
            metrics: { m: { definition: "d", sources: ["dg metrics show"], grade } },
          },
        },
      },
    });
    for (const grade of [
      { better: "higher", a: 0.8, b: 0.6 },
      { better: "lower", a: 0.5, b: 1.5 },
      // 負の値と 0 も境目にできる
      { better: "higher", a: 0, b: -1 },
    ]) {
      const parsed = configSchema.parse(withGrade(grade));
      expect(parsed.retro.perspectives["review"]?.metrics["m"]?.grade).toEqual(grade);
    }
    // 基準のない定義は今までどおり書け、grade を足さない
    const plain = configSchema.parse(withGrade(undefined));
    expect(plain.retro.perspectives["review"]?.metrics["m"]).toEqual({
      definition: "d",
      sources: ["dg metrics show"],
    });
    for (const bad of [
      // 向きと境目の矛盾（同じ値は B の幅がないので弾く）
      { better: "higher", a: 0.6, b: 0.8 },
      { better: "lower", a: 1.5, b: 0.5 },
      { better: "higher", a: 1, b: 1 },
      { better: "lower", a: 1, b: 1 },
      // 3 つが揃わない・形が違う
      { better: "higher", a: 0.8 },
      { a: 0.8, b: 0.6 },
      { better: "up", a: 0.8, b: 0.6 },
      { better: "higher", a: "0.8", b: 0.6 },
      { better: "higher", a: Number.NaN, b: 0.6 },
    ])
      expect(configSchema.safeParse(withGrade(bad)).success, JSON.stringify(bad)).toBe(false);
    expect(retroGradeProblem({ better: "higher", a: 0.8, b: 0.6 })).toBeUndefined();
    expect(retroGradeProblem({ better: "lower", a: 1.5, b: 0.5 })).toContain(
      "With better: lower, the boundary of A (1.5) must be less than the boundary of B (0.5)",
    );
    // 表の評価の列：基準は 1 行の文、ない指標は「—」
    expect(retroGradeText({ better: "higher", a: 0.8, b: 0.6 })).toBe(
      "higher is better: A ≥ 0.8, B ≥ 0.6, otherwise C",
    );
    expect(retroGradeText({ better: "lower", a: 0.5, b: 1.5 })).toBe(
      "lower is better: A ≤ 0.5, B ≤ 1.5, otherwise C",
    );
    expect(retroGradeText(undefined)).toBe("—");
  });

  it("ラベルの軸（labels.axes）は名前と説明の一覧をスキーマが検査し、書いていない・[]・一覧の 3 つの状態を読み分ける。個人の設定では上書きできない（t1181）", () => {
    const area = { name: "area", description: "どこを触るか" };
    const kind = { name: "kind", description: "何をする変更か" };
    // 書いていない：既定を補わない（既定の軸を効かせない）
    expect(defaultConfig().labels).toEqual({});
    expect(labelAxesState(configSchema.parse({}).labels.axes)).toBe("undecided");
    expect(labelAxesState(configSchema.parse({ labels: {} }).labels.axes)).toBe("undecided");
    // []：使わないと決めた。書いていないのと混ざらない
    const off = configSchema.parse({ labels: { axes: [] } });
    expect(off.labels.axes).toEqual([]);
    expect(labelAxesState(off.labels.axes)).toBe("off");
    // 一覧：書いた順のまま読む
    const on = configSchema.parse({ labels: { axes: [kind, area] } });
    expect(on.labels.axes).toEqual([kind, area]);
    expect(labelAxesState(on.labels.axes)).toBe("on");
    for (const bad of [
      { labels: { axes: [{ name: "area" }] } },
      { labels: { axes: [{ name: "area", description: "" }] } },
      { labels: { axes: [{ name: "Area Of", description: "d" }] } },
      { labels: { axes: [{ description: "d" }] } },
      { labels: { axes: ["area"] } },
      { labels: { axes: { area } } },
      { labels: { axes: null } },
      // 同じ名前の軸は 1 つだけ
      { labels: { axes: [area, { ...area, description: "別の説明" }] } },
    ])
      expect(configSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    // 軸の一覧は葉の項目でないので、設定画面と config.set の項目には出さず、個人の設定では上書きできない
    expect(configFields().some((f) => f.key.startsWith("labels"))).toBe(false);
    for (const team of [configSchema.parse({}), on]) {
      for (const axes of [[], [area]]) {
        const { config, local, ignored } = overlayLocalConfig(team, { labels: { axes } });
        expect(config.labels).toEqual(team.labels);
        expect(local).toEqual({});
        expect(ignored.map((i) => i.key)).toEqual(["labels.axes"]);
      }
    }
  });

  it("軸の候補は既定の候補の area・kind と推薦の impact・platform・audience で、kind は推薦の語彙 feature・bug・refactor を持つ。どれも英語で、書く軸と同じ形（t1181）", () => {
    expect(LABEL_AXIS_CANDIDATES.map((c) => [c.name, c.group])).toEqual([
      ["area", "default"],
      ["kind", "default"],
      ["impact", "recommended"],
      ["platform", "recommended"],
      ["audience", "recommended"],
    ]);
    expect(
      LABEL_AXIS_CANDIDATES.map((c) => [c.name, c.recommended_labels?.map((l) => l.name)]).filter(
        ([, labels]) => labels !== undefined,
      ),
    ).toEqual([["kind", ["feature", "bug", "refactor"]]]);
    for (const c of LABEL_AXIS_CANDIDATES) {
      expect(JAPANESE.test(c.description), c.name).toBe(false);
      for (const l of c.recommended_labels ?? []) {
        expect(l.description.length, l.name).toBeGreaterThan(0);
        expect(JAPANESE.test(l.description), l.name).toBe(false);
      }
    }
    // 選ばれたらそのまま dg label axis set で書ける形（スキーマに合い、名前は slug で重ならない）
    const axes = LABEL_AXIS_CANDIDATES.map(({ name, description }) => ({ name, description }));
    expect(configSchema.parse({ labels: { axes } }).labels.axes).toEqual(axes);
  });

  it("configFields は config の葉の項目を既定値・型・説明つきで出す", () => {
    const fields = configFields();
    expect(fields.map((f) => f.key)).toEqual([
      "git.remote",
      "git.data_remote",
      "git.data_branch",
      "git.base_branch",
      "git.branching.mode",
      "git.branching.unit",
      "worktree.root",
      "worktree.setup",
      "commit.mode",
      "push.mode",
      "metrics.read_transcripts",
      "metrics.check_commands",
      "notify.approvals",
      "actions.test",
      "actions.light_test",
      "actions.light_paths",
      "actions.pre_review_test",
      "work.parallel",
      "merge.method",
      "merge.delete_branch",
      "merge.update_base",
      "review.mode",
      "review.heavy_categories",
      "lint.require_iteration",
      "models.light",
      "models.standard",
      "models.heavy",
      ...AGENT_MODEL_KEYS,
      "guide.notes.overview",
      "guide.notes.import",
      "guide.notes.assign",
      "guide.notes.check",
      "guide.notes.plan",
      "guide.notes.work",
      "guide.notes.run",
      "guide.notes.parallel",
      "guide.notes.review",
      "guide.notes.audit",
      "guide.notes.release",
      "guide.notes.done",
      "guide.notes.change",
      "guide.notes.discuss",
      "guide.notes.status",
      "guide.notes.explain",
      "guide.notes.retro",
      "guide.notes.config",
      "guide.notes.all",
      "priority.high",
      "priority.medium",
      "priority.low",
    ]);
    const byKey = new Map(fields.map((f) => [f.key, f]));
    expect(byKey.get("commit.mode")).toMatchObject({
      type: "enum",
      options: ["each", "batch", "manual"],
      default: "batch",
    });
    expect(byKey.get("merge.delete_branch")).toMatchObject({ type: "boolean", default: false });
    // マージを見た後のローカルの base の早送りは既定で行い、個人の設定で止められる（t1315）
    expect(byKey.get("merge.update_base")).toMatchObject({
      type: "boolean",
      default: true,
      scope: "local",
    });
    expect(byKey.get("notify.approvals")).toMatchObject({ type: "boolean", default: true });
    expect(byKey.get("actions.test")).toMatchObject({ type: "list", default: [] });
    // 軽い検査とその対象のパスは既定で空（空ならいつも actions.test を回す。t632）
    expect(byKey.get("actions.light_test")).toMatchObject({ type: "list", default: [] });
    expect(byKey.get("actions.light_paths")).toMatchObject({ type: "list", default: [] });
    // 見直しの前の検査は既定で空（空なら dg gate --only check も actions.test を回す。t1154）
    expect(byKey.get("actions.pre_review_test")).toMatchObject({ type: "list", default: [] });
    expect(byKey.get("git.remote")).toMatchObject({ type: "string", default: "origin" });
    // 誰がどの操作をしてよいかは config に持たない（Workflow の governance と Core の固定が決める）。
    // 前の版の config.yaml に残った値は、未知の項目として読み飛ばす（読み込みを止めない）
    expect(byKey.has("merge.approval_overrides")).toBe(false);
    expect(byKey.has("actor.human_only")).toBe(false);
    // 任意のシェルの Action をなくしたので actions.shell も持たない（t1061）
    expect(byKey.has("actions.shell")).toBe(false);
    const stale = configSchema.safeParse({
      merge: { approval_overrides: ["pr"] },
      actor: { human_only: ["epic.close"] },
      actions: { shell: true },
    });
    expect(stale.success).toBe(true);
    // 並列の上限は数の項目で、既定 3・個人で上書きできる（t685）
    expect(byKey.get("work.parallel")).toMatchObject({
      type: "number",
      default: 3,
      scope: "local",
      clears_to_default: false,
    });
    for (const tier of ["light", "standard", "heavy"])
      expect(byKey.get(`models.${tier}`)).toMatchObject({ type: "string", default: "" });
    for (const f of fields) expect(f.description, f.key).not.toBe("");
  });

  it("configFields はどの項目にも 1 行の要約（summary）を持ち、要約は詳しい説明（description）より長くない（t812）", () => {
    for (const f of configFields()) {
      expect(f.summary, f.key).not.toBe("");
      expect(f.summary, f.key).not.toContain("\n");
      expect(f.summary.length, f.key).toBeLessThanOrEqual(100);
      expect(f.summary.length, f.key).toBeLessThanOrEqual(f.description.length);
    }
  });

  it("configFields は、例のある項目に example、空にできる項目に empty、選択肢のある項目に選択肢ごとの説明を持つ（t812）", () => {
    const fields = configFields();
    const byKey = new Map(fields.map((f) => [f.key, f]));
    // 例は値と同じ形（配列の項目は配列）
    expect(byKey.get("actions.test")).toMatchObject({
      example: ["mise", "run", "check"],
      empty: "The gate's check does not judge",
    });
    expect(byKey.get("models.light")).toMatchObject({
      example: "haiku",
      empty: "The parent's model",
    });
    expect(byKey.get("commit.mode")?.example).toBeUndefined();
    // 空にできるのは配列と文字列の項目。選択肢・真偽値・数は空にできないので empty を持たない
    for (const f of fields) {
      if (f.type === "list" || f.type === "string") expect(f.empty, f.key).toBeTruthy();
      else expect(f.empty, f.key).toBeUndefined();
    }
    // 既定が空でない文字列の項目は、空にすると既定に戻る
    for (const f of fields.filter((x) => x.clears_to_default))
      expect(f.empty, f.key).toBe(
        "Returns to the default (in personal settings, to the team's value)",
      );
    // 選択肢ごとの説明は、選択肢と過不足なく揃う（選択肢の配列の項目は、スキーマの選択肢と揃う）
    for (const f of fields.filter((x) => x.type === "enum"))
      expect(Object.keys(f.option_descriptions ?? {}), f.key).toEqual(f.options);
    expect(
      fields.filter((f) => f.option_descriptions).map((f) => f.key),
      "選択肢ごとの説明を持つ項目",
    ).toEqual([
      "git.branching.mode",
      "git.branching.unit",
      "commit.mode",
      "push.mode",
      "merge.method",
      "review.mode",
    ]);
    expect(byKey.get("git.branching.mode")).toMatchObject({
      type: "enum",
      options: ["github-flow", "feature"],
      default: "github-flow",
    });
    expect(byKey.get("git.branching.unit")).toMatchObject({
      type: "enum",
      options: ["epic", "iteration"],
      default: "epic",
    });
    expect(byKey.get("push.mode")?.option_descriptions).toEqual({
      auto: "Push on every commit",
      manual: "dg sync pushes (immediate operations push even in manual)",
    });
  });

  it("guide.notes.* は要約・詳しい説明・例・空のときの動きを 1 つの定義で共有する（t812）", () => {
    const notes = configFields().filter((f) => f.key.startsWith("guide.notes."));
    expect(notes.length).toBeGreaterThan(1);
    const texts = notes.map(({ summary, description, example, empty }) => ({
      summary,
      description,
      example,
      empty,
    }));
    for (const t of texts) expect(t).toEqual(texts[0]);
    expect(texts[0]).toMatchObject({ example: "docs/notes.md", empty: "Inserts nothing" });
    expect(texts[0]?.summary).not.toBe(texts[0]?.description);
  });

  it("configFields の clears_to_default は、既定が空でない文字列の項目だけ true（config.set と設定画面が空の値の扱いをこれで決める）", () => {
    const fields = configFields();
    expect(fields.filter((f) => f.clears_to_default).map((f) => f.key)).toEqual([
      "git.remote",
      "git.data_branch",
      "git.base_branch",
      "worktree.root",
      "priority.high",
      "priority.medium",
      "priority.low",
    ]);
    const byKey = new Map(fields.map((f) => [f.key, f]));
    // 既定が空の文字列・選択肢・真偽値・配列は false
    for (const key of ["models.light", "commit.mode", "merge.delete_branch", "actions.test"])
      expect(byKey.get(key)?.clears_to_default, key).toBe(false);
  });

  it("Plan の details.<ticket>.tier は light / standard / heavy だけを受け、それ以外は読む側でも拒否する（PL-1）", () => {
    const base = { id: "p1", tickets: ["t1"] };
    for (const tier of ["light", "standard", "heavy"]) {
      const p = planSchema.parse({ ...base, details: { t1: { tier } } });
      expect(p.details["t1"]?.tier).toBe(tier);
    }
    // tier を省いた details も読め、details 自体がなければ空になる
    expect(planSchema.parse({ ...base, details: { t1: { scope: "範囲" } } }).details).toEqual({
      t1: { scope: "範囲" },
    });
    expect(planSchema.parse(base).details).toEqual({});
    expect(() => planSchema.parse({ ...base, details: { t1: { tier: "huge" } } })).toThrow();
    expect(() => planSchema.parse({ ...base, details: { t1: { tier: "" } } })).toThrow();
    expect(() => planSchema.parse({ ...base, details: { t1: { tier: 1 } } })).toThrow();
  });

  it("Workflow は形だけを検証し、条件の名前は見ない", () => {
    const w = workflowDefinitionSchema.parse({
      boundaries: [{ from: "review", to: "done", requires: ["unknown_fact"] }],
    });
    expect(w.boundaries?.[0]?.requires).toEqual(["unknown_fact"]);
    expect(() => workflowDefinitionSchema.parse({ exceptions: { abandon: "nope" } })).toThrow();
  });

  it("Run の ID は開始日時と乱数で作り、辞書順が開始の順になる", () => {
    const a = newRunId(new Date("2026-10-31T04:15:00.123Z"), new Uint8Array([0x3f, 0xa2]));
    expect(a).toBe("r20261031-041500-3fa2");
    expect(isRunId(a)).toBe(true);
    const b = newRunId(new Date("2026-10-31T13:00:00Z"));
    expect(isRunId(b)).toBe(true);
    expect([b, a].sort()).toEqual([a, b]);
    expect(isRunId("r1")).toBe(false);
  });

  it("Run は取れなかった値の null と推定の印を保ち、スキーマにないキーを残す", () => {
    const base = {
      id: "r20261031-041500-3fa2",
      ticket: "t12",
      step: "implement",
      agent: "claude-code",
      model: null,
      started_at: "2026-10-31T04:15:00Z",
      finished_at: null,
      result: null,
      error: null,
      retries: 0,
      usage: { ...emptyUsage(), input: 1200, estimated: true, reasoning: 5 },
      files: ["src/a.ts"],
    };
    const r = runSchema.parse(base);
    expect(r.model).toBeNull();
    expect(r.usage.output).toBeNull();
    expect(r.usage.estimated).toBe(true);
    expect(r.usage["reasoning"]).toBe(5);
    expect(r["files"]).toEqual(["src/a.ts"]);
    // retry_reasons より前に書いた Run（キーがない）は空の配列にそろえる
    expect(r.retry_reasons).toEqual([]);
    expect(runSchema.parse({ ...base, retry_reasons: ["検査が落ちた"] }).retry_reasons).toEqual([
      "検査が落ちた",
    ]);
    // tools より前に書いた Run（キーがない）は null にそろえ、ある Run は回数を読む
    expect(r.tools).toBeNull();
    const tools = {
      read: 3,
      search: 2,
      write: 1,
      bash: 4,
      other: 0,
      read_before_write: 2,
      search_before_write: 2,
    };
    expect(runSchema.parse({ ...base, tools }).tools).toEqual(tools);
    expect(runSchema.safeParse({ ...base, tools: { ...tools, read: -1 } }).success).toBe(false);
    // 失敗した呼び出しの数（errors）は省ける。この項目より前の Run はキーのないまま読み、0 や null で補わない
    expect(runSchema.parse({ ...base, tools }).tools).not.toHaveProperty("errors");
    expect(runSchema.parse({ ...base, tools: { ...tools, errors: 2 } }).tools?.errors).toBe(2);
    expect(runSchema.safeParse({ ...base, tools: { ...tools, errors: -1 } }).success).toBe(false);
    expect(runSchema.safeParse({ ...base, tools: { ...tools, errors: null } }).success).toBe(false);
    // null を省いたり、0 未満や知らない結果を書いたりはできない
    const { model: _model, ...noModel } = base;
    expect(runSchema.safeParse(noModel).success).toBe(false);
    expect(runSchema.safeParse({ ...base, result: "done" }).success).toBe(false);
    expect(runSchema.safeParse({ ...base, usage: { ...base.usage, input: -1 } }).success).toBe(
      false,
    );
  });
});
