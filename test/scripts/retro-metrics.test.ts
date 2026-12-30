// scripts/lib/retro-metrics.mjs（振り返りの定義済みの指標の計算・評価・参考の印と観点の評価と、スクリプト対象外の判定）を確かめる（t1275・t1282・t1293）

import { describe, expect, it } from "vitest";
import { RECOMMENDED_RETRO_METRICS } from "../../packages/core/src/model/retro-recommended.js";
import type { IterationFacts, RetroGrade, RetroInput } from "../../scripts/lib/retro-metrics.d.mts";
import {
  CALCULATED_METRICS,
  computeRetroMetrics,
  expectedDefinitions,
  ghUsability,
  gradeLetter,
  outOfScopeReason,
  perspectiveGrades,
  selectIterations,
  TEAM_METRICS,
  valueMarks,
} from "../../scripts/lib/retro-metrics.mjs";

/** スクリプトが想定する定義の文（入口がビルド済みの core から読むものを、テストは src から作る） */
const EXPECTED = expectedDefinitions(RECOMMENDED_RETRO_METRICS);

/** スクリプトが想定する定義の文 */
function def(id: string): string {
  const text = EXPECTED[id];
  if (text === undefined) throw new Error(`想定の定義がない：${id}`);
  return text;
}

/** チームの定義の文 */
function teamDef(id: string): string {
  const team = TEAM_METRICS[id];
  if (team === undefined) throw new Error(`チームの定義がない：${id}`);
  return team.definition;
}

/** 指標 1 つだけを持つ perspectives（定義の文はスクリプトの想定どおり） */
function only(id: string, grade?: RetroGrade) {
  return { p: { metrics: { [id]: { definition: def(id), ...(grade ? { grade } : {}) } } } };
}

function group(
  key: string,
  reviews: Record<string, unknown>,
  lines: Record<string, number | null> = { additions: 0, deletions: 0 },
  over: Record<string, unknown> = {},
) {
  return {
    key,
    reviews: { recorded: 0, passed: 0, heavy: 0, causes: null, ...reviews },
    lines,
    ...over,
  };
}

function facts(over: Partial<IterationFacts> = {}): IterationFacts {
  return {
    id: "s2",
    iteration: { id: "s2", status: "closed", completed: 3, carried_over: 1 },
    show: null,
    total: null,
    byTicket: null,
    sources: null,
    tickets: null,
    mergedAt: null,
    history: null,
    prevId: "s1",
    prevTry: null,
    ...over,
  };
}

function input(id: string, it: IterationFacts, over: Partial<RetroInput> = {}): RetroInput {
  return {
    target: it.id,
    perspectives: over.perspectives ?? only(id),
    expected: EXPECTED,
    iterations: [it],
    allSources: null,
    order: ["s1", "s2", "s3"],
    gh: { usable: true, reason: "" },
    ...over,
  };
}

/** 指標 1 つ・回 1 つの値 */
function value(id: string, it: IterationFacts, over: Partial<RetroInput> = {}) {
  const result = computeRetroMetrics(input(id, it, over));
  return result.metrics[0]?.values?.[it.id] as Record<string, any>;
}

describe("回の選び方", () => {
  const list = [
    { id: "s1", status: "closed", closed_at: "2026-01-01T00:00:00Z" },
    { id: "s2", status: "closed", closed_at: "2026-02-01T00:00:00Z" },
    { id: "s3", status: "closed", closed_at: "2026-03-01T00:00:00Z" },
    { id: "s4", status: "closed", closed_at: "2026-04-01T00:00:00Z" },
    { id: "s5", status: "closed", closed_at: "2026-05-01T00:00:00Z" },
    { id: "s6", status: "active", closed_at: null },
  ];

  it("対象の回と、その前に閉じた回を最大 3 回、閉じた順に返し、前の回を添える", () => {
    expect(selectIterations(list, "s5")).toEqual({
      ids: ["s2", "s3", "s4", "s5"],
      prev: { s2: "s1", s3: "s2", s4: "s3", s5: "s4" },
    });
  });

  it("前に閉じた回が 3 回に満たなければあるだけ返し、最初に閉じた回の前の回は null", () => {
    expect(selectIterations(list, "s2")).toEqual({
      ids: ["s1", "s2"],
      prev: { s1: null, s2: "s1" },
    });
  });

  it("閉じていない回も対象にでき（閉じたすべてから選ぶ）、ない回は投げる", () => {
    expect(selectIterations(list, "s6").ids).toEqual(["s3", "s4", "s5", "s6"]);
    expect(() => selectIterations(list, "s9")).toThrow("s9");
  });

  it("作った順と閉じた順が違えば、閉じた順で選ぶ（後に作って先に閉じた回を入れ、先に作って後に閉じた回は入れない）", () => {
    const shuffled = [
      { id: "s1", status: "closed", closed_at: "2026-01-01T00:00:00Z" },
      // 再開して、s4 より後に閉じ直した
      { id: "s2", status: "closed", closed_at: "2026-06-01T00:00:00Z" },
      { id: "s3", status: "closed", closed_at: "2026-02-01T00:00:00Z" },
      { id: "s4", status: "closed", closed_at: "2026-04-01T00:00:00Z" },
      // s4 より後に作り、s4 より先に閉じた
      { id: "s5", status: "closed", closed_at: "2026-03-01T00:00:00Z" },
    ];
    expect(selectIterations(shuffled, "s4")).toEqual({
      ids: ["s1", "s3", "s5", "s4"],
      prev: { s1: null, s3: "s1", s5: "s3", s4: "s5" },
    });
    expect(selectIterations(shuffled, "s2")).toEqual({
      ids: ["s3", "s5", "s4", "s2"],
      prev: { s3: "s1", s5: "s3", s4: "s5", s2: "s4" },
    });
  });
});

describe("gh を使えるかの判定", () => {
  it("review.mode が local なら、gh auth status が通っても使わない", () => {
    expect(ghUsability("local", "ok")).toEqual({
      usable: false,
      reason: "review.mode is local, so there is no PR mergedAt to read",
    });
  });

  it("gh がなければ使わず、理由を出す", () => {
    expect(ghUsability("pr", "missing")).toEqual({ usable: false, reason: "gh is not installed" });
  });

  it("gh にログインしていなければ使わず、理由を出す", () => {
    expect(ghUsability("pr", "failed")).toEqual({
      usable: false,
      reason: "gh is not logged in (gh auth status failed)",
    });
  });

  it("review.mode が local でなく gh auth status が通れば使う", () => {
    expect(ghUsability(undefined, "ok")).toEqual({ usable: true, reason: "" });
  });
});

describe("スクリプト対象外の判定", () => {
  it("計算を持つ指標は、推薦の指標とそろう（推薦の指標をすべて計算し、推薦にない指標の計算を持たない）", () => {
    expect([...CALCULATED_METRICS].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it("想定の定義の文は、推薦の指標の ID ごとの定義の文", () => {
    expect(EXPECTED["lead-time"]).toBe(RECOMMENDED_RETRO_METRICS.scale?.["lead-time"]?.definition);
    expect(Object.keys(EXPECTED)).toHaveLength(
      Object.values(RECOMMENDED_RETRO_METRICS).reduce((n, m) => n + Object.keys(m).length, 0),
    );
  });

  it("知らない指標 ID と、定義の文が想定と違う指標は対象外にし、想定どおりなら対象にする", () => {
    expect(outOfScopeReason("done-rate", "x", EXPECTED)).toContain("Out of scope");
    expect(outOfScopeReason("lead-time", `${def("lead-time")}.`, EXPECTED)).toContain(
      "Out of scope",
    );
    expect(outOfScopeReason("lead-time", undefined, EXPECTED)).toContain("Out of scope");
    // 想定の文はビルド済みの core から読むので、古いビルドで違うと出たときの直し方を添える
    expect(outOfScopeReason("lead-time", `${def("lead-time")}.`, EXPECTED)).toContain(
      "rebuild with mise run setup",
    );
    expect(outOfScopeReason("lead-time", def("lead-time"), EXPECTED)).toBeNull();
    // 推薦から外れた指標は、計算を持っていても知らない指標として扱う
    expect(outOfScopeReason("lead-time", def("lead-time"), {})).toContain(
      "does not know the metric ID",
    );
  });

  it("チームの定義の指標は、文が TEAM_METRICS と同じなら対象にし、1 字でも違えば対象外にして文の直し場所を添える（t1539）", () => {
    for (const id of ["added-after-start-rate", "ticket-cause-findings-per-reviewed"]) {
      expect(outOfScopeReason(id, teamDef(id), EXPECTED)).toBeNull();
      for (const changed of [`${teamDef(id)}.`, undefined]) {
        const reason = outOfScopeReason(id, changed, EXPECTED);
        expect(reason).toMatch(/^Out of scope: the definition differs/);
        expect(reason).toContain("TEAM_METRICS of scripts/lib/retro-metrics.mjs");
      }
    }
    // 推薦の文のままの added-after-start-rate も、今までどおり対象
    expect(
      outOfScopeReason("added-after-start-rate", def("added-after-start-rate"), EXPECTED),
    ).toBeNull();
  });

  it("対象外の指標には値を出さず、理由だけを出す", () => {
    const result = computeRetroMetrics(
      input("lead-time", facts(), {
        perspectives: {
          a: {
            metrics: {
              "new-metric": { definition: "x" },
              "lead-time": { definition: "変えた定義" },
            },
          },
        },
      }),
    );
    expect(result.metrics).toEqual([
      {
        perspective: "a",
        id: "new-metric",
        status: "out_of_scope",
        reason: expect.stringContaining("does not know the metric ID"),
      },
      {
        perspective: "a",
        id: "lead-time",
        status: "out_of_scope",
        reason: expect.stringContaining("the definition differs"),
      },
    ]);
  });
});

describe("評価（grade）", () => {
  const lower = { better: "lower", a: 0.2, b: 0.5 } as const;
  const higher = { better: "higher", a: 0.7, b: 0.4 } as const;

  it("lower は a 以下で A、b 以下で B、それより上で C（境目を含む）", () => {
    expect([0.1, 0.2, 0.3, 0.5, 0.51].map((v) => gradeLetter(lower, v))).toEqual([
      "A",
      "A",
      "B",
      "B",
      "C",
    ]);
  });

  it("higher は a 以上で A、b 以上で B、それより下で C（境目を含む）", () => {
    expect([0.9, 0.7, 0.5, 0.4, 0.39].map((v) => gradeLetter(higher, v))).toEqual([
      "A",
      "A",
      "B",
      "B",
      "C",
    ]);
  });

  it("基準がない・値が数でない（未計測）ときは —", () => {
    expect(gradeLetter(undefined, 0.1)).toBe("—");
    expect(gradeLetter(null, 0.1)).toBe("—");
    expect(gradeLetter(lower, null)).toBe("—");
  });

  const byTicket = [group("t1", { recorded: 1, heavy: 0 }), group("t2", { recorded: 1, heavy: 1 })];

  it("各回の値に config の基準で評価を付け、基準を指標に添える", () => {
    const result = computeRetroMetrics(
      input("heavy-per-reviewed", facts({ byTicket }), {
        perspectives: only("heavy-per-reviewed", lower),
      }),
    );
    expect(result.metrics[0]).toMatchObject({
      status: "computed",
      grade_criterion: lower,
      values: { s2: { value: 0.5, grade: "B" } },
    });
  });

  it("基準のない指標と未計測の値は —", () => {
    expect(value("heavy-per-reviewed", facts({ byTicket }))).toMatchObject({ grade: "—" });
    expect(
      value("heavy-per-reviewed", facts(), { perspectives: only("heavy-per-reviewed", lower) }),
    ).toMatchObject({ value: null, grade: "—" });
  });

  it("tokens-per-line は output で評価する", () => {
    const total = {
      lines: { additions: 10, deletions: 0, per_line: { output: 150, input_cache: 9000 } },
    };
    expect(
      value("tokens-per-line", facts({ total }), {
        perspectives: only("tokens-per-line", { better: "lower", a: 120, b: 180 }),
      }),
    ).toMatchObject({ value: { output: 150 }, grade: "B" });
  });
});

describe("参考（分母の小さい値・暫定の値）と観点の評価", () => {
  const lower = { better: "lower", a: 0.2, b: 0.5 } as const;

  it("分母が 5 未満の値は cannot_judge、5 ちょうどは印なし、分母のない値は印なし", () => {
    expect(valueMarks("heavy-per-reviewed", { value: 1, denominator: 4 }, false)).toEqual([
      "cannot_judge",
    ]);
    expect(valueMarks("heavy-per-reviewed", { value: 1, denominator: 5 }, false)).toEqual([]);
    expect(valueMarks("lead-time", { value: { median: 3 } }, true)).toEqual([]);
  });

  it("後の回に増える指標は、対象の回の値だけが provisional（前の回の値と未計測の値には付けない）", () => {
    const result = { value: 0.2, denominator: 10 };
    expect(valueMarks("escaped-defect-rate", result, true)).toEqual(["provisional"]);
    expect(valueMarks("escaped-defect-rate", result, false)).toEqual([]);
    expect(valueMarks("escaped-defect-rate", { value: null, unmeasured: "x" }, true)).toEqual([]);
    expect(valueMarks("escaped-spec-cause-rate", result, true)).toEqual([]);
    expect(valueMarks("escaped-defect-rate", { value: 0.5, denominator: 2 }, true)).toEqual([
      "cannot_judge",
      "provisional",
    ]);
  });

  it("分母が 5 未満の値は評価を残して reference にし、観点の評価に入れない", () => {
    const four = ["t1", "t2", "t3", "t4"].map((k) => group(k, { recorded: 1, heavy: 1 }));
    const five = ["t1", "t2", "t3", "t4", "t5"].map((k) => group(k, { recorded: 1, heavy: 0 }));
    const result = computeRetroMetrics({
      target: "s2",
      perspectives: only("heavy-per-reviewed", lower),
      expected: EXPECTED,
      iterations: [
        facts({ id: "s1", iteration: { id: "s1", status: "closed" }, byTicket: five }),
        facts({ byTicket: four }),
      ],
      allSources: null,
      order: ["s1", "s2"],
      gh: { usable: true, reason: "" },
    });
    expect(result.metrics[0]?.values).toMatchObject({
      s1: { value: 0, grade: "A", marks: [], reference: false },
      s2: { value: 1, grade: "C", marks: ["cannot_judge"], reference: true },
    });
    expect(result.perspectives).toEqual([
      { perspective: "p", grade: "—", worst_metric: null, value: null, out_of_scope: [] },
    ]);
  });

  it("観点の評価は、参考でない評価のうち最も悪いもの。暫定と分母の小さい値の C は数えない", () => {
    const metrics = [
      {
        perspective: "quality",
        id: "heavy-per-reviewed",
        status: "computed",
        values: { s2: { value: 0.3, grade: "B", marks: [], reference: false } },
      },
      {
        perspective: "quality",
        id: "escaped-defect-rate",
        status: "computed",
        values: { s2: { value: 0.9, grade: "C", marks: ["provisional"], reference: true } },
      },
      {
        perspective: "quality",
        id: "oversized-ticket-rate",
        status: "computed",
        // 前の回の C は数えない
        values: {
          s1: { value: 0.9, grade: "C", marks: [], reference: false },
          s2: { value: 0.1, grade: "A", marks: [], reference: false },
        },
      },
      { perspective: "quality", id: "new-metric", status: "out_of_scope", reason: "x" },
      {
        perspective: "scale",
        id: "tokens-total",
        status: "computed",
        values: { s2: { value: { output: 1 }, grade: "—", marks: [], reference: false } },
      },
    ] as const;
    expect(perspectiveGrades(metrics as any, "s2")).toEqual([
      {
        perspective: "quality",
        grade: "B",
        worst_metric: "heavy-per-reviewed",
        value: 0.3,
        out_of_scope: ["new-metric"],
      },
      { perspective: "scale", grade: "—", worst_metric: null, value: null, out_of_scope: [] },
    ]);
  });
});

describe("規模（scale）の指標", () => {
  it("tokens-total：output と input_cache を分けて出し、Run の数・数のない Run・見積もりの Run を添える", () => {
    const total = {
      runs: 4,
      output: 100,
      input: 10,
      cache_read: 200,
      cache_write: 30,
      missing: { input: 0, output: 1, cache_read: 0, cache_write: 0 },
      estimated_runs: 1,
    };
    expect(value("tokens-total", facts({ total }))).toEqual({
      value: { output: 100, input_cache: 240 },
      runs: 4,
      missing: { input: 0, output: 1, cache_read: 0, cache_write: 0 },
      estimated_runs: 1,
      grade: "—",
      marks: [],
      reference: false,
    });
  });

  it("tokens-total：null の値は 0 にせず null のまま出し、すべて null なら未計測", () => {
    const partial = { runs: 1, output: 5, input: null, cache_read: 1, cache_write: 1, missing: {} };
    expect(value("tokens-total", facts({ total: partial }))).toMatchObject({
      value: { output: 5, input_cache: null },
    });
    const none = { runs: 1, output: null, input: null, cache_read: null, cache_write: null };
    expect(value("tokens-total", facts({ total: none }))).toMatchObject({ value: null });
  });

  it("tickets-and-lines：終わり方ごとの数と、lines のあるチケットの変更行。lines のない done の数を添える", () => {
    const show = { carried_over: 2, progress: { by_status: { done: 3, abandoned: 1 } } };
    const tickets = [
      { id: "t1", status: "done", lines: { additions: 10, deletions: 5 } },
      { id: "t2", status: "done", lines: { additions: 1, deletions: 0 } },
      { id: "t3", status: "done" },
      { id: "t4", status: "abandoned" },
    ];
    expect(value("tickets-and-lines", facts({ show, tickets }))).toMatchObject({
      value: { done: 3, abandoned: 1, carried_over: 2, additions: 11, deletions: 5, lines: 16 },
      done_no_lines: 1,
      excluded_promote: 0,
    });
  });

  it("tickets-and-lines：promote チケットの行数は、あってもなくても和に入れず lines のない done にも数えず、外した数を添える（MT-6）", () => {
    const show = { carried_over: 0, progress: { by_status: { done: 3, abandoned: 0 } } };
    const tickets = [
      { id: "t1", status: "done", lines: { additions: 10, deletions: 5 } },
      // t2 は t1 を入れたブランチを main に統合する promote チケットで、その PR は t1 の変更をもう一度運ぶ
      {
        id: "t2",
        status: "done",
        promote: { from: "feature/x", to: "main" },
        lines: { additions: 10, deletions: 5 },
      },
      // 行数のない promote チケットも、lines のない done ではなく外した数に入る
      { id: "t3", status: "done", promote: { from: "develop", to: "main" } },
    ];
    expect(value("tickets-and-lines", facts({ show, tickets }))).toMatchObject({
      value: { done: 3, additions: 10, deletions: 5, lines: 15 },
      done_no_lines: 0,
      excluded_promote: 2,
    });
  });

  it("lead-time：branch_at からマージまでの時間の中央値と最大。PR のないチケットは merged.at を使い、除いた数を添える", () => {
    const tickets = [
      { id: "t1", status: "done", branch_at: "2026-01-01T00:00:00Z", pr: 1 },
      { id: "t2", status: "done", branch_at: "2026-01-01T00:00:00Z", pr: 2 },
      // PR がなく、dg merge が手元でマージした記録がある
      {
        id: "t3",
        status: "done",
        branch_at: "2026-01-01T00:00:00Z",
        merged: { at: "2026-01-01T06:00:00Z" },
      },
      { id: "t4", status: "done", branch_at: null, pr: 4 },
      { id: "t5", status: "abandoned", branch_at: "2026-01-01T00:00:00Z", pr: 5 },
    ];
    const mergedAt = {
      1: "2026-01-01T01:00:00Z",
      2: "2026-01-01T03:00:00Z",
      4: "2026-01-01T01:00:00Z",
      5: "2026-01-02T00:00:00Z",
    };
    expect(value("lead-time", facts({ tickets, mergedAt }))).toMatchObject({
      value: { median_hours: 3, max_hours: 6 },
      max_ticket: "t3",
      tickets: 3,
      left_out: 1,
    });
  });

  it("lead-time：どの done のチケットもマージの時刻がわからなければ未計測にし、gh が使えないときはその理由を添える", () => {
    const tickets = [{ id: "t1", status: "done", branch_at: "2026-01-01T00:00:00Z", pr: 1 }];
    expect(
      value("lead-time", facts({ tickets }), {
        gh: { usable: false, reason: "gh is not installed" },
      }),
    ).toMatchObject({
      value: null,
      unmeasured: expect.stringContaining("merge time (gh is not installed)"),
      left_out: 1,
    });
  });

  it("label-breakdown：軸ごとに、ラベルのチケットの数・トークン・変更行を出し、軸のラベルがないチケットを 1 行にする", () => {
    const labels = {
      state: "on",
      axes: [{ name: "area", labels: [{ name: "core" }, { name: "UI" }] }],
    };
    const tickets = [
      { id: "t1", labels: ["Core", "ui"], lines: { additions: 10, deletions: 0 } },
      { id: "t2", labels: ["core"] },
      { id: "t3", labels: ["bug"], lines: { additions: 1, deletions: 1 } },
    ];
    const byTicket = [
      group("t1", {}, undefined, { output: 5, input: 1, cache_read: 2, cache_write: 3 }),
      group("t3", {}, undefined, { output: 7, input: 0, cache_read: 0, cache_write: 1 }),
    ];
    expect(value("label-breakdown", facts({ tickets, byTicket }), { labels })).toEqual({
      value: {
        axes: [
          {
            axis: "area",
            rows: [
              { label: "core", tickets: 2, output: 5, input_cache: 6, lines: 10 },
              { label: "ui", tickets: 1, output: 5, input_cache: 6, lines: 10 },
              { label: "(none)", tickets: 1, output: 7, input_cache: 1, lines: 2 },
            ],
          },
        ],
      },
      no_run: 1,
      no_lines: 1,
      excluded_promote: 0,
      grade: "—",
      marks: [],
      reference: false,
    });
  });

  it("label-breakdown：promote チケットは変更行の和から外し、チケットの数とトークンには入れたまま、外した数を添える（MT-6）", () => {
    const labels = { state: "on", axes: [{ name: "area", labels: [{ name: "core" }] }] };
    const tickets = [
      { id: "t1", labels: ["core"], lines: { additions: 10, deletions: 0 } },
      // promote チケットの PR は t1 の変更をもう一度運ぶ。行数のない promote チケットも no_lines に数えない
      {
        id: "t2",
        labels: ["core"],
        promote: { from: "feature/x", to: "main" },
        lines: { additions: 10, deletions: 0 },
      },
      { id: "t3", labels: [], promote: { from: "develop", to: "main" } },
    ];
    const byTicket = [
      group("t1", {}, undefined, { output: 5, input: 1, cache_read: 0, cache_write: 0 }),
      group("t2", {}, undefined, { output: 3, input: 1, cache_read: 0, cache_write: 0 }),
      group("t3", {}, undefined, { output: 2, input: 0, cache_read: 0, cache_write: 1 }),
    ];
    expect(value("label-breakdown", facts({ tickets, byTicket }), { labels })).toMatchObject({
      value: {
        axes: [
          {
            axis: "area",
            rows: [
              { label: "core", tickets: 2, output: 8, input_cache: 2, lines: 10 },
              { label: "(none)", tickets: 1, output: 2, input_cache: 1, lines: 0 },
            ],
          },
        ],
      },
      no_run: 0,
      no_lines: 0,
      excluded_promote: 2,
    });
  });

  it("label-breakdown：軸がないボードは、チケットのラベルごとの内訳を 1 つ出す", () => {
    const tickets = [
      { id: "t1", labels: ["b", "a"] },
      { id: "t2", labels: [] },
    ];
    const v = value("label-breakdown", facts({ tickets, byTicket: [] }), {
      labels: { state: "undecided", axes: [] },
    });
    expect(v.value.axes).toEqual([
      {
        axis: null,
        rows: [
          { label: "a", tickets: 1, output: 0, input_cache: 0, lines: 0 },
          { label: "b", tickets: 1, output: 0, input_cache: 0, lines: 0 },
          { label: "(none)", tickets: 1, output: 0, input_cache: 0, lines: 0 },
        ],
      },
    ]);
  });
});

describe("評価する指標の計算", () => {
  const byTicket = [
    group(
      "t1",
      { recorded: 1, passed: 1, heavy: 0 },
      { additions: 10, deletions: 0 },
      { retries: 0 },
    ),
    group(
      "t2",
      { recorded: 3, passed: 1, heavy: 4 },
      { additions: 500, deletions: 10 },
      { retries: 3 },
    ),
    group(
      "t3",
      { recorded: 2, passed: 1, heavy: 2 },
      { additions: 400, deletions: 100 },
      { retries: 1 },
    ),
    group("t4", { recorded: 0 }, { additions: 0, deletions: 0 }, { retries: 2 }),
  ];

  it("added-after-start-rate：最初に入れた時刻が started_at より後のチケットの割合（チケットごとに最初の 1 回）", () => {
    const show = { started_at: "2026-01-02T00:00:00Z" };
    const history = {
      shallow: false,
      incomplete: [],
      events: [
        {
          kind: "ticket",
          id: "t1",
          at: "2026-01-01T00:00:00Z",
          changes: [{ field: "iteration", to: "s2" }],
        },
        // 一度外して入れ直しても、最初に入れた時刻で数える
        {
          kind: "ticket",
          id: "t1",
          at: "2026-01-03T00:00:00Z",
          changes: [{ field: "iteration", to: "s2" }],
        },
        {
          kind: "ticket",
          id: "t2",
          at: "2026-01-03T00:00:00Z",
          changes: [{ field: "iteration", to: "s2" }],
        },
        // 別の回に入れたものと、ほかの項目の変更は数えない
        {
          kind: "ticket",
          id: "t3",
          at: "2026-01-03T00:00:00Z",
          changes: [{ field: "iteration", to: "s3" }],
        },
        {
          kind: "ticket",
          id: "t4",
          at: "2026-01-03T00:00:00Z",
          changes: [{ field: "status", to: "s2" }],
        },
        {
          kind: "iteration",
          id: "s2",
          at: "2026-01-03T00:00:00Z",
          changes: [{ field: "iteration", to: "s2" }],
        },
      ],
    };
    expect(value("added-after-start-rate", facts({ show, history }))).toMatchObject({
      value: 0.5,
      numerator: 1,
      denominator: 2,
      tickets: ["t2"],
    });
  });

  it("added-after-start-rate：started_at がない回と、履歴が shallow か incomplete の回は未計測", () => {
    const history = { shallow: false, incomplete: [], events: [] };
    expect(value("added-after-start-rate", facts({ show: {}, history }))).toMatchObject({
      unmeasured: expect.stringContaining("started_at"),
    });
    const show = { started_at: "2026-01-02T00:00:00Z" };
    for (const h of [
      { ...history, shallow: true },
      { ...history, incomplete: ["t1"] },
    ]) {
      expect(value("added-after-start-rate", facts({ show, history: h }))).toMatchObject({
        value: null,
        unmeasured: expect.stringContaining("shallow or incomplete"),
      });
    }
  });

  it("heavy-per-reviewed：見直しの記録があるチケットの重い指摘の合計 ÷ その数", () => {
    expect(value("heavy-per-reviewed", facts({ byTicket }))).toMatchObject({
      value: 2,
      numerator: 6,
      denominator: 3,
    });
  });

  const allSources = [
    { id: "t1", iteration: "s2", origin: [] },
    { id: "t9", iteration: "s3", origin: ["t2", "t3"], origin_cause: "plan" },
    { id: "t10", iteration: "s3", origin: ["t2"], origin_cause: "tests" },
    // 見直しの記録がない t4 と、自分自身は数えない
    { id: "t11", iteration: "s3", origin: ["t4", "t11"], origin_cause: "implementation" },
    { id: "t8", iteration: "s2", origin: ["t1"], origin_cause: "ticket" },
    { id: "t12", iteration: "s3", origin: ["t1"] },
  ];

  it("escaped-defect-rate：見直しのあったチケットのうち、別のチケットの origin にあるものの割合。組と origin_cause を添える", () => {
    const v = value("escaped-defect-rate", facts({ byTicket }), { allSources });
    expect(v).toMatchObject({ value: 1, numerator: 3, denominator: 3 });
    expect(v.pairs).toEqual([
      { ticket: "t2", fixed_by: "t9", origin_cause: "plan" },
      { ticket: "t3", fixed_by: "t9", origin_cause: "plan" },
      { ticket: "t2", fixed_by: "t10", origin_cause: "tests" },
      { ticket: "t1", fixed_by: "t8", origin_cause: "ticket" },
      { ticket: "t1", fixed_by: "t12", origin_cause: null },
    ]);
    // 2 件を直した t9 は 1 回だけ数える
    expect(v.origin_causes).toEqual({ plan: 1, tests: 1, ticket: 1, null: 1 });
  });

  it("escaped-defect-rate：origin を記録した最初のチケット（番号の最も小さいもの）の回より前の回は 0 でなく未計測", () => {
    const sources = [
      { id: "t20", iteration: "s2", origin: ["t1"], origin_cause: "tests" },
      { id: "t15", iteration: "s3", origin: ["t1"], origin_cause: "tests" },
    ];
    const s1 = facts({ id: "s1", iteration: { id: "s1", status: "closed" }, byTicket });
    expect(value("escaped-defect-rate", s1, { allSources: sources })).toMatchObject({
      value: null,
      unmeasured: expect.stringContaining("t15"),
    });
    expect(
      value("escaped-defect-rate", facts({ byTicket }), { allSources: sources }),
    ).toMatchObject({ value: null, unmeasured: expect.stringContaining("s3") });
  });

  it("escaped-spec-cause-rate：漏れた不具合を直したチケットのうち、origin_cause が ticket か plan の割合（origin_cause のないものも分母）", () => {
    // 直したチケットは t9（plan）・t10（tests）・t8（ticket）・t12（なし）の 4 件
    expect(value("escaped-spec-cause-rate", facts({ byTicket }), { allSources })).toMatchObject({
      value: 0.5,
      numerator: 2,
      denominator: 4,
      tickets: ["t9", "t8"],
      origin_causes: { plan: 1, tests: 1, ticket: 1, null: 1 },
    });
  });

  it("escaped-spec-cause-rate：漏れた不具合がない回と、origin を記録する前の回は 0 でなく未計測", () => {
    const none = [{ id: "t9", iteration: "s2", origin: ["t99"], origin_cause: "plan" }];
    expect(
      value("escaped-spec-cause-rate", facts({ byTicket }), { allSources: none }),
    ).toMatchObject({ value: null, unmeasured: expect.stringContaining("No escaped defect") });
    const later = [{ id: "t9", iteration: "s3", origin: ["t1"], origin_cause: "plan" }];
    expect(
      value("escaped-spec-cause-rate", facts({ byTicket }), { allSources: later }),
    ).toMatchObject({
      value: null,
      unmeasured: expect.stringContaining("earlier than the Iteration"),
    });
  });

  it("oversized-ticket-rate：変更行が 1 行以上あるチケットのうち、500 行を超えるものの割合（500 ちょうどは含まない）", () => {
    expect(value("oversized-ticket-rate", facts({ byTicket }))).toMatchObject({
      value: 0.333,
      numerator: 1,
      denominator: 3,
      tickets: [{ ticket: "t2", lines: 510 }],
      excluded_promote: 0,
    });
  });

  it("oversized-ticket-rate：metrics show が行数を数えない promote チケットの組は分子にも分母にも入れず、その数を添える", () => {
    const withPromote = [
      ...byTicket,
      // promote チケットは additions・deletions が null で、excluded_promote が 1
      group("t5", { recorded: 0 }, { additions: null, deletions: null, excluded_promote: 1 }),
    ];
    expect(value("oversized-ticket-rate", facts({ byTicket: withPromote }))).toMatchObject({
      value: 0.333,
      numerator: 1,
      denominator: 3,
      excluded_promote: 1,
    });
  });

  it("concurrent-overlap-rate：ファイルと作業の期間が重なる別のチケットを持つものの割合。files が null の数と組を添える", () => {
    const sources = [
      { id: "t1", files: ["a.ts", "b.ts"] },
      { id: "t2", files: ["b.ts", "a.ts", "c.ts"] },
      // t3 は t1 とファイルが重なるが期間が重ならない
      { id: "t3", files: ["a.ts"] },
      { id: "t4", files: null },
    ];
    const tickets = [
      { id: "t1", branch_at: "2026-01-01T00:00:00Z", pr: 1 },
      { id: "t2", branch_at: "2026-01-01T01:00:00Z", pr: 2 },
      { id: "t3", branch_at: "2026-01-02T00:00:00Z", pr: 3 },
      { id: "t4", branch_at: "2026-01-01T00:00:00Z", pr: 4 },
    ];
    const mergedAt = {
      1: "2026-01-01T02:00:00Z",
      2: "2026-01-01T03:00:00Z",
      3: "2026-01-02T01:00:00Z",
    };
    expect(value("concurrent-overlap-rate", facts({ sources, tickets, mergedAt }))).toEqual({
      value: 0.667,
      numerator: 2,
      denominator: 3,
      files_null: 1,
      no_period: 0,
      pairs: [{ tickets: ["t1", "t2"], files: 2 }],
      grade: "—",
      // 分母が 3 なので cannot_judge。基準がないので reference ではない
      marks: ["cannot_judge"],
      reference: false,
    });
  });

  it("concurrent-overlap-rate：PR がなく手元でマージした記録があるチケットは、merged.at で作業の期間を閉じる。gh が使えなくても測る", () => {
    const sources = [
      { id: "t1", files: ["a.ts"] },
      { id: "t2", files: ["a.ts"] },
      // branch_at がないチケットは期間がわからないので外し、数を添える
      { id: "t3", files: ["a.ts"] },
    ];
    const tickets = [
      { id: "t1", branch_at: "2026-01-01T00:00:00Z", merged: { at: "2026-01-01T02:00:00Z" } },
      { id: "t2", branch_at: "2026-01-01T01:00:00Z", merged: { at: "2026-01-01T03:00:00Z" } },
      { id: "t3", branch_at: null, merged: { at: "2026-01-01T03:00:00Z" } },
    ];
    expect(
      value("concurrent-overlap-rate", facts({ sources, tickets }), {
        gh: { usable: false, reason: "review.mode is local, so there is no PR mergedAt to read" },
      }),
    ).toMatchObject({
      value: 1,
      numerator: 2,
      denominator: 2,
      no_period: 1,
      pairs: [{ tickets: ["t1", "t2"], files: 1 }],
    });
  });

  it("retries-per-ticket：total.retries ÷ Run のあるチケットの数。やり直しの多い 3 件を添える", () => {
    const total = { retries: 6 };
    expect(value("retries-per-ticket", facts({ total, byTicket }))).toMatchObject({
      value: 1.5,
      numerator: 6,
      denominator: 4,
      top: [
        { ticket: "t2", retries: 3 },
        { ticket: "t4", retries: 2 },
        { ticket: "t3", retries: 1 },
      ],
    });
  });

  it("tool-errors-per-ticket：total.tools.errors ÷ Run のあるチケットの数。数のない Run を添え、errors が null なら未計測", () => {
    const total = { tools: { errors: 10 }, missing: { tool_errors: 1 } };
    expect(value("tool-errors-per-ticket", facts({ total, byTicket }))).toMatchObject({
      value: 2.5,
      numerator: 10,
      denominator: 4,
      missing_tool_errors: 1,
    });
    const none = { tools: { errors: null }, missing: { tool_errors: 4 } };
    expect(value("tool-errors-per-ticket", facts({ total: none, byTicket }))).toMatchObject({
      value: null,
      missing_tool_errors: 4,
    });
  });

  it("tokens-per-line：output と input_cache を分けて出し、lines.missing・数えなかった promote チケットの数・変更行あたりの作業秒・check_ratio を添える", () => {
    const total = {
      active_seconds: 300,
      check_ratio: 0.1,
      missing: { active_seconds: 1 },
      lines: {
        additions: 90,
        deletions: 10,
        missing: 2,
        excluded_promote: 1,
        per_line: { output: 12.5, input_cache: 900 },
      },
    };
    expect(value("tokens-per-line", facts({ total }))).toMatchObject({
      value: { output: 12.5, input_cache: 900 },
      lines: 100,
      lines_missing: 2,
      lines_excluded_promote: 1,
      active_seconds_per_line: 3,
      missing_active_seconds: 1,
      check_ratio: 0.1,
    });
  });

  describe("チームの定義の指標（t1539）", () => {
    const team = (id: string, grade?: RetroGrade) => ({
      perspectives: {
        p: { metrics: { [id]: { definition: teamDef(id), ...(grade ? { grade } : {}) } } },
      },
    });
    const started = "2026-01-02T00:00:00Z";
    const entry = (id: string, at: string, to = "s2") => ({
      kind: "ticket",
      id,
      at,
      changes: [{ field: "iteration", to }],
    });
    const before = "2026-01-01T00:00:00Z";
    const later = "2026-01-03T00:00:00Z";
    const causes = (heavy: [number, number], light: [number, number]) => ({
      // implementation の指摘は数えない
      heavy: { ticket: heavy[0], plan: heavy[1], implementation: 9 },
      light: { ticket: light[0], plan: light[1], implementation: 9 },
    });

    it("added-after-start-rate：audit-<S>・release-<S> のラベルのチケットを分子からも分母からも外し、外した数を添える", () => {
      const history = {
        shallow: false,
        incomplete: [],
        events: [
          entry("t1", before),
          entry("t2", later),
          entry("t3", later),
          entry("t4", later),
          // 別の回の audit のラベルでは外さない
          entry("t5", later),
          // 後で別の回へ移したチケットは一覧になく、ラベルがわからない
          entry("t6", before),
        ],
      };
      const tickets = [
        { id: "t1", labels: [] },
        { id: "t2", labels: ["docs"] },
        { id: "t3", labels: ["docs", "audit-s2"] },
        { id: "t4", labels: ["release-s2"] },
        { id: "t5", labels: ["audit-s1", "audit"] },
      ];
      const it2 = facts({ show: { started_at: started }, history, tickets });
      expect(value("added-after-start-rate", it2, team("added-after-start-rate"))).toMatchObject({
        value: 0.5,
        numerator: 2,
        denominator: 4,
        tickets: ["t2", "t5"],
        left_out_by_label: 2,
        labels_unknown: ["t6"],
      });
      // 推薦の文なら、ラベルで外さない今までの計算
      const recommended = value("added-after-start-rate", it2);
      expect(recommended).toMatchObject({ numerator: 4, denominator: 6 });
      expect(recommended).not.toHaveProperty("left_out_by_label");
    });

    it("added-after-start-rate：started_at がない・履歴が欠けた・一覧が読めない・外すと 1 件も残らない回は未計測", () => {
      const id = "added-after-start-rate";
      const show = { started_at: started };
      const history = { shallow: false, incomplete: [], events: [entry("t1", later)] };
      const tickets = [{ id: "t1", labels: ["audit-s2"] }];
      for (const [over, reason] of [
        [{ show: {}, history, tickets }, "started_at"],
        [{ show, history: { ...history, shallow: true }, tickets }, "shallow or incomplete"],
        [{ show, history }, "dg ticket list"],
        [{ show, history, tickets }, "denominator is 0"],
      ] as const) {
        expect(value(id, facts(over as Partial<IterationFacts>), team(id))).toMatchObject({
          value: null,
          unmeasured: expect.stringContaining(reason),
        });
      }
    });

    it("ticket-cause-findings-per-reviewed：原因が ticket か plan の重い・軽い指摘の合計 ÷ 見直しの記録があるチケットの数。4 つの内訳を添える", () => {
      const id = "ticket-cause-findings-per-reviewed";
      const reviewedGroups = [
        group("t1", { recorded: 2, causes: causes([1, 0], [2, 1]) }),
        group("t2", { recorded: 1, causes: causes([0, 1], [0, 0]) }),
        group("t3", { recorded: 0 }),
      ];
      const total = { missing: { review_causes: 0 } };
      expect(value(id, facts({ total, byTicket: reviewedGroups }), team(id))).toMatchObject({
        value: 2.5,
        numerator: 5,
        denominator: 2,
        causes: { heavy: { ticket: 1, plan: 1 }, light: { ticket: 2, plan: 1 } },
        missing_review_causes: 0,
      });
      // 原因の数のない見直しの Run が 1 つでもあれば未計測にし、その数を添える
      expect(
        value(
          id,
          facts({ total: { missing: { review_causes: 1 } }, byTicket: reviewedGroups }),
          team(id),
        ),
      ).toMatchObject({
        value: null,
        unmeasured: expect.stringContaining("no cause counts"),
        missing_review_causes: 1,
      });
      // 数そのものがない出力・見直しのない回・読めない出力も 0 にしない
      expect(value(id, facts({ total: {}, byTicket: reviewedGroups }), team(id)).value).toBeNull();
      expect(value(id, facts({ total, byTicket: [] }), team(id))).toMatchObject({
        value: null,
        unmeasured: expect.stringContaining("denominator is 0"),
      });
      expect(value(id, facts(), team(id)).value).toBeNull();
    });

    // s54〜s57 の実際の件数（始める前に入れた数・後に入れた数・ラベルで外した数、原因ごとの指摘の数・見直したチケットの数）
    it.each([
      ["s54", [10, 21, 21], 0.677, "B", [2, 0, 23, 1, 51], 26, 0.51, "C"],
      ["s55", [4, 3, 10], 0.429, "A", [0, 0, 9, 0, 16], 9, 0.563, "C"],
      ["s56", [4, 0, 11], 0, "A", [0, 0, 6, 0, 14], 6, 0.429, "B"],
      ["s57", [18, 0, 2], 0, "A", [0, 0, 8, 0, 19], 8, 0.421, "B"],
    ] as const)(
      "%s の件数から、2 つの指標の値・分子と分母・評価を出す",
      (id, added, addedValue, addedGrade, found, findings, foundValue, foundGrade) => {
        const [early, late, procedure] = added;
        const [heavyTicket, heavyPlan, lightTicket, lightPlan, reviewedCount] = found;
        const ids = Array.from({ length: early + late + procedure }, (_, i) => `t${i + 1}`);
        const it2 = facts({
          id,
          show: { started_at: started },
          history: {
            shallow: false,
            incomplete: [],
            events: ids.map((t, i) => entry(t, i < early ? before : later, id)),
          },
          tickets: ids.map((t, i) => ({
            id: t,
            labels: i < early + late ? [] : [i % 2 === 0 ? `audit-${id}` : `release-${id}`],
          })),
          total: { missing: { review_causes: 0 } },
          byTicket: Array.from({ length: reviewedCount }, (_, i) =>
            group(`t${i + 1}`, {
              recorded: 1,
              causes:
                i === 0
                  ? causes([heavyTicket, heavyPlan], [lightTicket, lightPlan])
                  : causes([0, 0], [0, 0]),
            }),
          ),
        });
        expect(
          value(
            "added-after-start-rate",
            it2,
            team("added-after-start-rate", { better: "lower", a: 0.5, b: 0.7 }),
          ),
        ).toMatchObject({
          value: addedValue,
          numerator: late,
          denominator: early + late,
          grade: addedGrade,
          left_out_by_label: procedure,
        });
        expect(
          value(
            "ticket-cause-findings-per-reviewed",
            it2,
            team("ticket-cause-findings-per-reviewed", { better: "lower", a: 0.2, b: 0.5 }),
          ),
        ).toMatchObject({
          value: foundValue,
          numerator: findings,
          denominator: reviewedCount,
          grade: foundGrade,
        });
      },
    );

    it("prev-try-moved-rate：ticket-cause-findings-per-reviewed を狙う Try の動きを値から判定する", () => {
      const id = "ticket-cause-findings-per-reviewed";
      const total = { missing: { review_causes: 0 } };
      const at = (light: number) => [
        group("t1", { recorded: 1, causes: causes([0, 0], [light, 0]) }),
      ];
      const run = (definition: string, after: number) =>
        computeRetroMetrics({
          target: "s2",
          perspectives: {
            improvement: {
              metrics: { "prev-try-moved-rate": { definition: def("prev-try-moved-rate") } },
            },
            spec: { metrics: { [id]: { definition } } },
          },
          expected: EXPECTED,
          iterations: [
            facts({
              total,
              byTicket: at(after),
              prevTry: [{ id: "t5", status: "done", body: `Target metric: spec ${id}, lower` }],
            }),
          ],
          previous: [facts({ id: "s1", prevId: null, total, byTicket: at(2) })],
          allSources: null,
          order: ["s1", "s2"],
          gh: { usable: true, reason: "" },
        }).metrics[0]?.values?.s2;
      expect(run(teamDef(id), 1)).toMatchObject({
        value: 1,
        tickets: [{ before: 2, after: 1, moved: true }],
      });
      expect(run(teamDef(id), 3)).toMatchObject({
        value: 0,
        tickets: [{ before: 2, after: 3, moved: false }],
      });
      // 定義の文が変われば値がないので、動いたと数えない
      expect(run("変えた定義", 1)).toMatchObject({
        value: 0,
        tickets: [{ before: null, after: null, moved: false }],
      });
    });
  });

  describe("prev-try-moved-rate", () => {
    const perspectives = {
      improvement: {
        metrics: { "prev-try-moved-rate": { definition: def("prev-try-moved-rate") } },
      },
      review: { metrics: { "heavy-per-reviewed": { definition: def("heavy-per-reviewed") } } },
      stability: { metrics: { "retries-per-ticket": { definition: def("retries-per-ticket") } } },
    };
    // 前の回 s1：heavy-per-reviewed は 1、retries-per-ticket は 0.5
    const s1 = facts({
      id: "s1",
      prevId: null,
      total: { retries: 1 },
      byTicket: [group("t1", { recorded: 1, heavy: 1 }), group("t2", { recorded: 0 })],
    });
    // 対象の回 s2：heavy-per-reviewed は 0、retries-per-ticket は 1
    const prevTry = [
      {
        id: "t5",
        status: "done",
        body: "## Summary\n\nTarget metric: review heavy-per-reviewed, lower\n",
      },
      { id: "t6", status: "todo", body: "Target metric: stability retries-per-ticket, lower" },
      // config にない指標は動きを比べられず、動いていないとする
      { id: "t7", status: "done", body: "Target metric: cost tokens-per-line, lower" },
      { id: "t8", status: "done", body: "ねらう指標を書いていない" },
    ];
    const s2 = facts({
      total: { retries: 2 },
      byTicket: [group("t3", { recorded: 1, heavy: 0 }), group("t4", { recorded: 0 })],
      prevTry,
    });

    it("ねらう指標を書いたチケットのうち、前の回からねらった向きに動いたものの割合。値の組・done でない数・書いていない数を添える", () => {
      const result = computeRetroMetrics({
        target: "s2",
        perspectives,
        expected: EXPECTED,
        iterations: [s2],
        previous: [s1],
        allSources: null,
        order: ["s1", "s2"],
        gh: { usable: true, reason: "" },
      });
      const v = result.metrics[0]?.values?.s2 as Record<string, any>;
      expect(v).toMatchObject({
        value: 0.333,
        numerator: 1,
        denominator: 3,
        label: "retro-s1",
        not_done: 1,
        no_target: 1,
      });
      expect(v.tickets).toEqual([
        {
          ticket: "t5",
          status: "done",
          metric: "review heavy-per-reviewed",
          direction: "lower",
          before: 1,
          after: 0,
          moved: true,
        },
        {
          ticket: "t6",
          status: "todo",
          metric: "stability retries-per-ticket",
          direction: "lower",
          before: 0.5,
          after: 1,
          moved: false,
        },
        {
          ticket: "t7",
          status: "done",
          metric: "cost tokens-per-line",
          direction: "lower",
          before: null,
          after: null,
          moved: false,
        },
      ]);
    });

    it("どのチケットもねらう指標を書いていない回と、前の回のラベルのチケットがない回は未計測", () => {
      const noTarget = facts({ prevTry: [{ id: "t8", status: "done", body: "x" }] });
      expect(value("prev-try-moved-rate", noTarget)).toMatchObject({
        value: null,
        unmeasured: expect.stringContaining("names a target metric"),
        no_target: 1,
      });
      expect(value("prev-try-moved-rate", facts({ prevTry: [] }))).toMatchObject({
        value: null,
        unmeasured: expect.stringContaining("retro-s1"),
      });
      expect(value("prev-try-moved-rate", facts({ prevId: null }))).toMatchObject({
        unmeasured: "There is no previous closed Iteration",
      });
    });
  });
});

describe("未計測の扱い", () => {
  it("gh が使えないときと review.mode が local のときは、gh を読む指標で PR の時刻が要るチケットだけを外し、測れなければ理由を添えて未計測にし、ほかは計算する", () => {
    const byTicket = [group("t1", { recorded: 1, heavy: 1 })];
    const sources = [{ id: "t1", files: ["a.ts"] }];
    const tickets = [{ id: "t1", branch_at: "2026-01-01T00:00:00Z", pr: 1 }];
    for (const reason of [
      "gh is not installed",
      "review.mode is local, so there is no PR mergedAt to read",
    ]) {
      const result = computeRetroMetrics(
        input("heavy-per-reviewed", facts({ byTicket, sources, tickets }), {
          perspectives: {
            a: {
              metrics: {
                "heavy-per-reviewed": { definition: def("heavy-per-reviewed") },
                "concurrent-overlap-rate": { definition: def("concurrent-overlap-rate") },
              },
            },
          },
          gh: { usable: false, reason },
        }),
      );
      expect(result.metrics[0]?.values?.s2).toMatchObject({ value: 1 });
      expect(result.metrics[1]?.values?.s2).toMatchObject({
        value: null,
        unmeasured: expect.stringContaining(reason),
        no_period: 1,
        grade: "—",
      });
    }
  });

  it("dg の出力が読めない（null）ときは、どの指標も未計測にする", () => {
    for (const id of Object.keys(EXPECTED)) {
      expect(value(id, facts({ iteration: null }))).toMatchObject({
        value: null,
        unmeasured: expect.any(String),
      });
    }
  });

  it("per_line が null なら tokens-per-line を未計測にし、lines.missing は添える", () => {
    const total = { lines: { additions: 0, deletions: 0, missing: 4, per_line: null } };
    expect(value("tokens-per-line", facts({ total }))).toMatchObject({
      value: null,
      unmeasured: expect.stringContaining("per_line"),
      lines_missing: 4,
    });
  });

  it("分母が 0 のとき（Run のあるチケット・見直し・変更行・done のチケットがない）は 0 でなく未計測にする", () => {
    const empty = facts({
      total: { retries: 0, tools: { errors: 0 }, missing: {} },
      byTicket: [],
      tickets: [],
    });
    for (const id of [
      "heavy-per-reviewed",
      "oversized-ticket-rate",
      "retries-per-ticket",
      "tool-errors-per-ticket",
      "lead-time",
    ]) {
      expect(value(id, empty)).toMatchObject({ value: null, unmeasured: expect.any(String) });
    }
  });
});
